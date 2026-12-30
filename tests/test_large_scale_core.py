"""Regression and scale tests for OpenWrite Core 5.8.36 large-novel optimizations.

Covers:
1. Rolling-window truth projection (`compact_truth_for_context` / `load_context_truth_files`)
   keeping 500-chapter continuity docs bounded under a 32K window while disk stays lossless.
2. `ChapterAssemblerV2` consuming `ProgressiveCompressor` cached Arc/Section compressions
   and non-prefix-chopping rule compression across 120-chapter arcs without mkdir on read.
3. Urgency-ranked foreshadowing (`_format_foreshadowing_summary`) prioritizing due & overdue
   hooks and preserving up to 160 chars of description.
4. Structured `RuntimeState.characters` merge + empty-only previous-chapter character fallback
   without leaking unmentioned characters on explicitly scoped chapters.
5. `SettleBackfill` using rolling-window context truth (recent chapters) vs ch_001 prefix.
6. Non-quadratic O(N) I/O in `ChapterMemoryStore`, `ChapterWorkBriefService.list()`,
   `StudioApplication.workspace()`, and `ManuscriptImportService`.
7. Raised Core scale ceilings (8 MB docs, 64 MB imports/assets, 20M words, 200 search hits).
"""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import patch

import yaml

from models.context_package import ForeshadowingState
from models.outline import OutlineHierarchy, OutlineNode, OutlineNodeType
from models.runtime_state import CharacterRuntimeState, RuntimeState
from tools import (
    asset_package,
    character_state_index,
    manuscript_import,
    project_search,
    structured_change_plan,
    studio_contracts,
)
from tools.chapter_assembler import ChapterAssemblerV2
from tools.chapter_memory import ChapterMemoryStore
from tools.chapter_work_brief import ChapterWorkBriefService
from tools.context_builder import ContextBuilder
from tools.manuscript_acceptance import ManuscriptAcceptanceService
from tools.progressive_compressor import (
    ArcCompression,
    ProgressiveCompressor,
    SectionCompression,
)
from tools.runtime_state import RuntimeStateManager
from tools.settle_backfill import run as run_settle_backfill
from tools.studio_application import StudioApplication
from tools.truth_manager import TruthFiles, TruthFilesManager, compact_truth_for_context
from tools.writing_targets import normalize_writing_targets


def _bootstrap_novel(tmp_path: Path, novel_id: str = "scale_epic") -> tuple[Path, Path]:
    novel_root = tmp_path / "data" / "novels" / novel_id
    for rel in (
        "src/characters",
        "src/world",
        "src/story",
        "data/manuscript/arc_001",
        "data/world",
        "data/foreshadowing",
        "data/style",
    ):
        (novel_root / rel).mkdir(parents=True, exist_ok=True)
    (tmp_path / "novel_config.yaml").write_text(
        yaml.safe_dump(
            {
                "novel_id": novel_id,
                "title": "百万字史诗测试",
                "current_arc": "arc_001",
                "current_chapter": "ch_001",
            },
            allow_unicode=True,
            sort_keys=False,
        ),
        encoding="utf-8",
    )
    return tmp_path, novel_root


def _build_500_chapter_truth_doc(title: str, total_chapters: int = 500) -> str:
    sections = [
        f"# {title}",
        "",
        "## 当前状态",
        "| 字段 | 值 |",
        "| --- | --- |",
        "| 当前时间 | 永和十五年冬 |",
        "| 当前地点 | 建康台城 |",
        "| 主角位置 | 建康台城 |",
        "| 主角状态 | 北伐都督·全军戒备 |",
        "",
        "## 章节演进记录",
        "",
    ]
    for idx in range(1, total_chapters + 1):
        milestone = f"关键转折点{idx}" if idx in (1, 150, 320, 480) else "推进江淮防线与军政筹备"
        sections.append(
            f"### ch_{idx:03d}\n"
            f"阶段(ch_{idx:03d})：第{idx}章记录——{milestone}，军粮、将领调度与人物立场均已完成结算登记。\n"
        )
    return "\n".join(sections)


class TestRollingTruthProjection:
    def test_short_truth_doc_is_verbatim(self):
        short = "# 当前状态\n\n### ch_001\n主角初入青河镇。\n\n### ch_002\n主角结识掌柜。"
        assert compact_truth_for_context(short, target_chapter="ch_003") == short

    def test_500_chapter_truth_stays_lossless_on_disk_and_bounded_in_context(self, tmp_path: Path):
        project_root, _novel_root = _bootstrap_novel(tmp_path)
        manager = TruthFilesManager(project_root, "scale_epic")
        raw_state = _build_500_chapter_truth_doc("当前状态", 500)
        raw_ledger = _build_500_chapter_truth_doc("资源账本", 500)
        raw_rel = _build_500_chapter_truth_doc("人物关系", 500)
        manager.save_truth_files(
            TruthFiles(
                current_state=raw_state,
                ledger=raw_ledger,
                relationships=raw_rel,
            )
        )

        # Full disk files remain 100% lossless
        full = manager.load_truth_files()
        assert "### ch_001" in full.current_state
        assert "### ch_250" in full.current_state
        assert "### ch_500" in full.current_state
        assert len(full.current_state) > 20_000

        # Rolling context projection keeps canonical header + latest 12 chapters + archive digest
        projected = manager.load_context_truth_files(
            target_chapter="ch_501",
            recent_window=12,
            max_chars_per_doc=3600,
        )
        for doc in (projected.current_state, projected.ledger, projected.relationships):
            assert len(doc) <= 3900
            assert "建康台城" in doc
            assert "历史阶段归档摘要" in doc
            assert "### ch_500" in doc
            assert "### ch_489" in doc
            assert "### ch_250" not in doc

    def test_500_chapter_novel_fits_32k_budget_without_starving_optional_sections(
        self, tmp_path: Path, monkeypatch
    ):
        monkeypatch.setenv("OPENWRITE_CONTEXT_TOKENS", "32768")
        monkeypatch.setenv("LLM_MAX_TOKENS", "4096")
        project_root, novel_root = _bootstrap_novel(tmp_path)
        manager = TruthFilesManager(project_root, "scale_epic")
        manager.save_truth_files(
            TruthFiles(
                current_state=_build_500_chapter_truth_doc("当前状态", 500),
                ledger=_build_500_chapter_truth_doc("资源账本", 500),
                relationships=_build_500_chapter_truth_doc("人物关系", 500),
            )
        )
        (novel_root / "src" / "characters" / "liucheng.md").write_text(
            '+++\nid = "liucheng"\nname = "刘乘"\ntier = "主角"\n+++\n# 刘乘\n淮北流民领袖，沉稳果决。\n',
            encoding="utf-8",
        )
        (novel_root / "src" / "world" / "rules.md").write_text(
            "# 世界规则\n江淮水军调度需持虎符与大都督印信。\n",
            encoding="utf-8",
        )
        (novel_root / "data" / "style" / "composed.md").write_text(
            "# 风格约束\n古雅克制，白描见风骨。\n",
            encoding="utf-8",
        )
        (novel_root / "data" / "manuscript" / "arc_001" / "ch_500.md").write_text(
            "# 第500章 渡江前夜\n\n北固山灯火彻夜未熄，刘乘按剑立于江岸，等待拂晓号角。\n" * 15,
            encoding="utf-8",
        )
        hierarchy = OutlineHierarchy(novel_id="scale_epic")
        hierarchy.arcs.append(
            OutlineNode(
                node_id="arc_001",
                node_type=OutlineNodeType.ARC,
                title="第一篇 北伐定策",
                summary="江淮立足并筹备北伐。",
                children_ids=["sec_001"],
            )
        )
        hierarchy.sections.append(
            OutlineNode(
                node_id="sec_001",
                node_type=OutlineNodeType.SECTION,
                title="终章筹备",
                parent_id="arc_001",
                summary="集结江防大军。",
                children_ids=["ch_500", "ch_501"],
            )
        )
        hierarchy.chapters.extend(
            [
                OutlineNode(
                    node_id="ch_500",
                    node_type=OutlineNodeType.CHAPTER,
                    title="渡江前夜",
                    parent_id="sec_001",
                    summary="北固山夜议军情。",
                    involved_characters=["刘乘"],
                ),
                OutlineNode(
                    node_id="ch_501",
                    node_type=OutlineNodeType.CHAPTER,
                    title="拂晓誓师",
                    parent_id="sec_001",
                    summary="刘乘挥师北渡，展开决战。",
                    involved_characters=["刘乘"],
                ),
            ]
        )
        from tools.outline_cache import serialize_outline_hierarchy

        (novel_root / "data" / "hierarchy.yaml").write_text(
            yaml.safe_dump(
                serialize_outline_hierarchy(hierarchy),
                allow_unicode=True,
                sort_keys=False,
            ),
            encoding="utf-8",
        )

        assembler = ChapterAssemblerV2(
            project_root=project_root,
            novel_id="scale_epic",
        )
        pkg = assembler.assemble(chapter_id="ch_501")
        compression = pkg.compression

        # Read-only assemble must NOT create data/compressed on disk
        assert not (novel_root / "data" / "compressed").exists()

        # Protected tokens (continuity + requirements + prompts) must stay tightly bounded
        # even at 500 chapters so a 32K model budget fits cleanly without starving optional docs
        assert compression["within_budget"] is True
        assert compression["protected_estimated_tokens"] < 8_000
        assert compression["final_estimated_tokens"] < compression["budget_tokens"]
        assert "刘乘" in pkg.character_documents
        assert "world.rules" in pkg.setting_documents
        assert "work.composed" in pkg.style_documents
        assert "渡江前夜" in pkg.previous_chapter_content


class TestProgressiveCompressorWiring:
    def test_assembler_uses_cached_arc_and_section_compressions(self, tmp_path: Path):
        project_root, novel_root = _bootstrap_novel(tmp_path)
        compressor = ProgressiveCompressor(project_root, "scale_epic")

        # Save persisted ArcCompression for completed arc_001 and SectionCompression for sec_002a
        arc_comp = ArcCompression(
            arc_id="arc_001",
            merged_summary="【缓存篇摘要】刘乘在第一篇完成淮北南渡、京口立营与谢安石结盟。",
        )
        compressor._save_arc_compression(arc_comp)
        sec_comp = SectionCompression(
            section_id="sec_002a",
            arc_id="arc_002",
            compressed_text="【缓存节摘要】第二篇首节平定江南水寨叛乱并收编蒙冲战船。",
        )
        compressor._save_section_compression(sec_comp)

        hierarchy = OutlineHierarchy(novel_id="scale_epic")
        hierarchy.arcs.extend(
            [
                OutlineNode(
                    node_id="arc_001",
                    node_type=OutlineNodeType.ARC,
                    title="第一篇 南渡",
                    summary="南渡京口",
                    children_ids=["sec_001"],
                ),
                OutlineNode(
                    node_id="arc_002",
                    node_type=OutlineNodeType.ARC,
                    title="第二篇 北伐",
                    summary="江淮备战",
                    children_ids=["sec_002a", "sec_002b"],
                ),
            ]
        )
        hierarchy.sections.extend(
            [
                OutlineNode(
                    node_id="sec_001",
                    node_type=OutlineNodeType.SECTION,
                    title="初入京口",
                    parent_id="arc_001",
                    children_ids=["ch_001"],
                ),
                OutlineNode(
                    node_id="sec_002a",
                    node_type=OutlineNodeType.SECTION,
                    title="整军水寨",
                    parent_id="arc_002",
                    children_ids=["ch_002", "ch_003"],
                ),
                OutlineNode(
                    node_id="sec_002b",
                    node_type=OutlineNodeType.SECTION,
                    title="北伐誓师",
                    parent_id="arc_002",
                    children_ids=["ch_004"],
                ),
            ]
        )
        for cid, parent in (("ch_001", "sec_001"), ("ch_002", "sec_002a"), ("ch_003", "sec_002a"), ("ch_004", "sec_002b")):
            hierarchy.chapters.append(
                OutlineNode(
                    node_id=cid,
                    node_type=OutlineNodeType.CHAPTER,
                    title=f"章节{cid}",
                    parent_id=parent,
                    summary=f"{cid}概要",
                )
            )

        assembler = ChapterAssemblerV2(project_root=project_root, novel_id="scale_epic")
        arc_summaries = assembler._build_historical_arc_summaries(hierarchy, "arc_002")
        assert arc_summaries[0].arc_id == "arc_001"
        assert "【缓存篇摘要】" in arc_summaries[0].summary

        sec_summaries = assembler._build_current_arc_section_summaries(hierarchy, "ch_004")
        sec_by_id = {s.section_id: s.summary for s in sec_summaries}
        assert "【缓存节摘要】" in sec_by_id["sec_002a"]

    def test_uncached_120_chapter_arc_preserves_climax_chapter_instead_of_prefix_chopping(self, tmp_path: Path):
        project_root, _novel_root = _bootstrap_novel(tmp_path)
        hierarchy = OutlineHierarchy(novel_id="scale_epic")
        ch_ids = [f"ch_{i:03d}" for i in range(1, 121)]
        hierarchy.arcs.extend(
            [
                OutlineNode(
                    node_id="arc_001",
                    node_type=OutlineNodeType.ARC,
                    title="第一篇 百章长卷",
                    summary="从流民起家到北伐决战。",
                    children_ids=["sec_001"],
                ),
                OutlineNode(
                    node_id="arc_002",
                    node_type=OutlineNodeType.ARC,
                    title="第二篇 新局",
                    summary="中原重建。",
                    children_ids=["sec_002"],
                ),
            ]
        )
        hierarchy.sections.extend(
            [
                OutlineNode(
                    node_id="sec_001",
                    node_type=OutlineNodeType.SECTION,
                    title="百章主线",
                    parent_id="arc_001",
                    children_ids=ch_ids,
                ),
                OutlineNode(
                    node_id="sec_002",
                    node_type=OutlineNodeType.SECTION,
                    title="新篇开端",
                    parent_id="arc_002",
                    children_ids=["ch_121"],
                ),
            ]
        )
        for i, cid in enumerate(ch_ids, start=1):
            if i == 120:
                focus = "最终决战突破敌军防线，斩杀敌帅，一举光复洛阳！"
            elif i == 77:
                focus = "突然发现粮草密信，主角决定夜袭敌营引发重大转折。"
            else:
                focus = f"第{i}章日常屯田练兵与地方民政调解，按部就班推进。"
            hierarchy.chapters.append(
                OutlineNode(
                    node_id=cid,
                    node_type=OutlineNodeType.CHAPTER,
                    title=f"第{i}章",
                    parent_id="sec_001",
                    content_focus=focus,
                )
            )
        hierarchy.chapters.append(
            OutlineNode(
                node_id="ch_121",
                node_type=OutlineNodeType.CHAPTER,
                title="新局初开",
                parent_id="sec_002",
                content_focus="洛阳整顿。",
            )
        )

        assembler = ChapterAssemblerV2(project_root=project_root, novel_id="scale_epic")
        arc_summaries = assembler._build_historical_arc_summaries(hierarchy, "arc_002")
        arc1_text = arc_summaries[0].summary
        assert len(arc1_text) <= 2100
        # Final climax chapter ch_120 & turning-point ch_077 MUST survive compression!
        assert "ch_120" in arc1_text and "光复洛阳" in arc1_text
        assert "ch_077" in arc1_text

    def test_rule_compress_skips_oversized_paragraph_instead_of_stopping_early(self, tmp_path: Path):
        project_root, _ = _bootstrap_novel(tmp_path)
        compressor = ProgressiveCompressor(project_root, "scale_epic", create_dirs=False)
        text = "\n".join(
            [
                "首段摘要：北伐开启。",
                "突然出现一段极长冗余旁白：" + ("细节描述" * 220),
                "最终决定：全军于三更渡河突破！",
            ]
        )
        result = compressor._rule_compress_text(text, target_chars=120)
        assert "首段摘要" in result
        assert "最终决定" in result


class TestForeshadowingAndCharacterContinuity:
    def test_foreshadowing_summary_ranks_due_and_overdue_first_with_160_char_detail(self, tmp_path: Path):
        project_root, _ = _bootstrap_novel(tmp_path)
        builder = ContextBuilder(project_root, "scale_epic")

        long_detail = "谢安石在京口记下刘乘的淮北军势条陈，并暗中写下密函交给心腹，约定在永和九年北伐粮道密约签押之时亲自出面作保并交出虎符半印。"
        assert len(long_detail) > 60

        low_priority = [
            {
                "id": f"fs_far_{i:02d}",
                "content": f"远期伏笔第{i}号，计划在很久之后回收。",
                "target_chapter": f"ch_{300 + i}",
                "weight": 2,
            }
            for i in range(25)
        ]
        due_now = {
            "id": "fs_due_228",
            "content": long_detail,
            "target_chapter": "ch_228",
            "weight": 9,
        }
        overdue = {
            "id": "fs_overdue_220",
            "content": "此前答应郗超的铁甲图纸尚未交付，已逾期八章必须回应。",
            "target_chapter": "ch_220",
            "weight": 8,
        }
        state = ForeshadowingState(
            pending=[*low_priority, due_now],
            planted=[overdue, due_now],  # intentional duplicate of due_now
        )

        summary = builder._format_foreshadowing_summary(state, "ch_228", None)
        lines = [line for line in summary.splitlines() if line.strip()]
        # Due-this-chapter ranks #1, overdue ranks #2, and due_now is deduplicated
        assert "[本章待收]" in lines[0] and "fs_due_228" in lines[0]
        assert long_detail in lines[0]  # NOT chopped at 50 chars
        assert "逾期待收" in lines[1] and "fs_overdue_220" in lines[1]
        assert sum(1 for line in lines if "fs_due_228" in line) == 1
        assert len(lines) <= 20

    def test_character_state_merge_reads_structured_runtime_state_and_empty_only_fallback(self, tmp_path: Path):
        project_root, novel_root = _bootstrap_novel(tmp_path)
        (novel_root / "src" / "characters" / "liucheng.md").write_text(
            '+++\nid = "liucheng"\nname = "刘乘"\ntier = "主角"\n+++\n# 刘乘\n淮北将领。\n',
            encoding="utf-8",
        )
        (novel_root / "src" / "characters" / "xiean.md").write_text(
            '+++\nid = "xiean"\nname = "谢安石"\ntier = "重要配角"\n+++\n# 谢安石\n江左名士。\n',
            encoding="utf-8",
        )
        (novel_root / "data" / "manuscript" / "arc_001" / "ch_001.md").write_text(
            "# 第1章 夜宴\n\n夜色沉沉，刘乘与谢安石在北固山饮茶论兵，相约明日议事。\n",
            encoding="utf-8",
        )

        # Persist structured RuntimeState with live character location/state
        rt_mgr = RuntimeStateManager(project_root, "scale_epic")
        rt_mgr.save_with_projections(
            RuntimeState(
                novel_id="scale_epic",
                source_chapter="ch_001",
                characters={
                    "liucheng": CharacterRuntimeState(
                        name="刘乘",
                        location="北固山军帐",
                        state="整军待发",
                    )
                },
            )
        )

        hierarchy = OutlineHierarchy(novel_id="scale_epic")
        hierarchy.chapters.extend(
            [
                # ch_002 has NO explicit or mentioned characters -> should fall back to ch_001 tail
                OutlineNode(
                    node_id="ch_002",
                    node_type=OutlineNodeType.CHAPTER,
                    title="晨雾",
                    summary="清晨江岸号角响起，帐中继续前夜未竟之谈。",
                ),
                # ch_003 explicitly names 刘乘 -> must NOT leak 谢安石 from ch_001
                OutlineNode(
                    node_id="ch_003",
                    node_type=OutlineNodeType.CHAPTER,
                    title="独行",
                    summary="刘乘独自巡视江防营寨。",
                    involved_characters=["刘乘"],
                ),
            ]
        )

        assembler = ChapterAssemblerV2(project_root=project_root, novel_id="scale_epic")
        # Empty-only fallback recovers both characters from ch_001 tail
        ch2_chars = assembler._collect_relevant_characters(hierarchy, "ch_002")
        assert "刘乘" in ch2_chars and "谢安石" in ch2_chars

        # Scoped chapter does NOT pull unmentioned characters
        ch3_chars = assembler._collect_relevant_characters(hierarchy, "ch_003")
        assert ch3_chars == ["刘乘"]

        # ContextBuilder merges structured RuntimeState.characters into active profiles
        builder = ContextBuilder(project_root, "scale_epic")
        profiles = builder._get_active_characters("ch_003", hierarchy)
        assert len(profiles) == 1
        assert profiles[0].current_location == "北固山军帐"
        assert profiles[0].current_status == "整军待发"


class TestSettleBackfillRollingPrompt:
    def test_settle_backfill_feeds_recent_chapters_not_ch_001_prefix(self, tmp_path: Path):
        project_root, novel_root = _bootstrap_novel(tmp_path)
        manager = TruthFilesManager(project_root, "scale_epic")
        manager.save_truth_files(
            TruthFiles(
                current_state=_build_500_chapter_truth_doc("当前状态", 250),
                ledger=_build_500_chapter_truth_doc("资源账本", 250),
                relationships=_build_500_chapter_truth_doc("人物关系", 250),
            )
        )
        (novel_root / "data" / "manuscript" / "arc_001" / "ch_251.md").write_text(
            "# 第251章 新战局\n\n刘乘率部进驻京口新垒。\n",
            encoding="utf-8",
        )

        captured_contexts: list[str] = []

        async def _fake_settle_one(_client, _chapter_id, _title, _content, truth_context, **_kw):
            captured_contexts.append(truth_context)
            return {
                "observations": "- 刘乘进驻京口新垒",
                "current_state": "阶段(ch_251)：进驻京口新垒。",
                "ledger": "阶段(ch_251)：粮草齐备。",
                "relationships": "阶段(ch_251)：刘乘与谢安石互信。",
                "chapter_summary": "第251章进驻京口新垒。",
            }

        with (
            patch("tools.settle_backfill._settle_one", side_effect=_fake_settle_one),
            patch("tools.llm.LLMConfig.from_env", return_value=object()),
            patch("tools.llm.LLMClient", return_value=object()),
        ):
            result = run_settle_backfill(
                project_root,
                "scale_epic",
                only_missing=False,
                chapter_ids=["ch_251"],
            )

        assert [item["chapter_id"] for item in result["applied"]] == ["ch_251"]
        assert captured_contexts
        truth_ctx = captured_contexts[0]
        # Recent chapter ch_250 MUST be visible in settlement context (not truncated at ch_005!)
        assert "ch_250" in truth_ctx
        assert "### ch_002" not in truth_ctx


class TestLinearScaleIOAndCeilings:
    def test_chapter_memory_render_context_early_stops_on_250_chapters(self, tmp_path: Path):
        project_root, novel_root = _bootstrap_novel(tmp_path)
        mem_dir = novel_root / "data" / "memory" / "chapters"
        mem_dir.mkdir(parents=True, exist_ok=True)
        acceptance = ManuscriptAcceptanceService(project_root, "scale_epic")
        acceptance_heads: dict[str, dict[str, str]] = {}
        for idx in range(1, 251):
            cid = f"ch_{idx:03d}"
            prose = f"# 第{idx}章\n\n第{idx}章正文内容。\n"
            (novel_root / "data" / "manuscript" / "arc_001" / f"{cid}.md").write_text(
                prose, encoding="utf-8"
            )
            rev = acceptance.fingerprint(prose)
            acceptance_heads[cid] = {
                "status": "current",
                "accepted_revision": rev,
                "facts_revision": rev,
            }
            (mem_dir / f"{cid}.yaml").write_text(
                yaml.safe_dump(
                    {
                        "chapter_id": cid,
                        "title": f"第{idx}章",
                        "summary": f"第{idx}章摘要：" + ("军政推进与江淮水师调度记录。" * 10),
                        "source_revision": rev,
                    },
                    allow_unicode=True,
                ),
                encoding="utf-8",
            )
        acceptance.state_path.parent.mkdir(parents=True, exist_ok=True)
        acceptance.state_path.write_text(
            json.dumps(
                {
                    "schema_version": "openwrite.manuscript-acceptance.v1",
                    "novel_id": "scale_epic",
                    "revision": 1,
                    "chapters": acceptance_heads,
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )

        store = ChapterMemoryStore(project_root, "scale_epic")
        read_count = 0
        orig_read_bytes = Path.read_bytes

        def _counting_read_bytes(self: Path, *args, **kwargs):
            nonlocal read_count
            if self.parent == mem_dir:
                read_count += 1
            return orig_read_bytes(self, *args, **kwargs)

        with patch.object(Path, "read_bytes", _counting_read_bytes):
            rendered = store.render_context("ch_251", max_chars=900)

        assert "ch_250" in rendered
        assert len(rendered) <= 950
        # Must stop early after a handful of newest files instead of reading all 250!
        assert read_count < 20

    def test_chapter_work_brief_list_and_workspace_avoid_redundant_acceptance_inspects(self, tmp_path: Path):
        project_root, novel_root = _bootstrap_novel(tmp_path)
        for idx in range(1, 31):
            (novel_root / "data" / "manuscript" / "arc_001" / f"ch_{idx:03d}.md").write_text(
                f"# 第{idx}章 标题{idx}\n\n这是第{idx}章的正文内容。\n",
                encoding="utf-8",
            )
        (novel_root / "src" / "outline.md").write_text(
            "# 全书大纲\n\n## 第一卷 卷一\n\n"
            + "\n".join(f"### 第{idx}章 标题{idx} (ch_{idx:03d})\n概要{idx}\n" for idx in range(1, 31)),
            encoding="utf-8",
        )

        # 1. ChapterWorkBriefService.list() must call ManuscriptAcceptanceService.inspect() ONCE (not 30x!)
        orig_inspect = ManuscriptAcceptanceService.inspect
        brief_inspect_calls = 0

        def _counting_inspect(self):
            nonlocal brief_inspect_calls
            brief_inspect_calls += 1
            return orig_inspect(self)

        with patch.object(ManuscriptAcceptanceService, "inspect", _counting_inspect):
            briefs = ChapterWorkBriefService(project_root, "scale_epic").list()
        assert len(briefs["chapters"]) == 30
        assert brief_inspect_calls == 1

        # 2. StudioApplication.workspace() must call ManuscriptAcceptanceService.inspect() ONCE (not 2x!)
        workspace_inspect_calls = 0

        def _counting_ws_inspect(self):
            nonlocal workspace_inspect_calls
            workspace_inspect_calls += 1
            return orig_inspect(self)

        app = StudioApplication(project_root)
        with patch.object(ManuscriptAcceptanceService, "inspect", _counting_ws_inspect):
            ws = app.workspace()
        assert ws["initialized"] is True
        assert len(ws["reading_order"]["documents"]) == 30
        assert workspace_inspect_calls == 1

    def test_raised_core_scale_ceilings(self):
        assert studio_contracts.MAX_DOCUMENT_BYTES == 8 * 1024 * 1024
        assert studio_contracts.MAX_ASSET_PACKAGE_REQUEST_BYTES == 64 * 1024 * 1024
        assert manuscript_import.MAX_SOURCE_BYTES == 64 * 1024 * 1024
        assert manuscript_import.MAX_CHAPTERS == 20_000
        assert project_search.MAX_INDEXED_BYTES == 8 * 1024 * 1024
        assert character_state_index.MAX_SOURCE_BYTES == 8 * 1024 * 1024
        assert character_state_index.MAX_LOOKBACK == 2000
        assert structured_change_plan.MAX_CONTENT_BYTES == 8 * 1024 * 1024
        assert asset_package.MAX_PACKAGE_FILES == 2000
        assert asset_package.MAX_UNCOMPRESSED_BYTES == 64 * 1024 * 1024

        targets = normalize_writing_targets({"book_words": 20_000_000, "chapter_words": 50_000})
        assert targets["book_words"] == 20_000_000
        assert targets["chapter_words"] == 50_000


class TestEndToEndPromptWiringAndAdaptiveBudgets:
    def test_adaptive_truth_and_memory_budgets_scale_by_context_window(self, tmp_path: Path):
        from tools.truth_manager import (
            chapter_memory_chars_for_window,
            truth_context_budget_for_window,
        )

        assert truth_context_budget_for_window(32_000) == (12, 3_600)
        assert truth_context_budget_for_window(64_000) == (20, 6_000)
        assert truth_context_budget_for_window(128_000) == (30, 10_000)
        assert chapter_memory_chars_for_window(32_000) == 4_000
        assert chapter_memory_chars_for_window(64_000) == 6_500
        assert chapter_memory_chars_for_window(128_000) == 10_000

        project_root, _ = _bootstrap_novel(tmp_path)
        manager = TruthFilesManager(project_root, "scale_epic")
        manager.save_truth_files(
            TruthFiles(
                current_state=_build_500_chapter_truth_doc("当前状态", 500),
                ledger=_build_500_chapter_truth_doc("资源账本", 500),
                relationships=_build_500_chapter_truth_doc("人物关系", 500),
            )
        )
        tight = manager.load_context_truth_files("ch_501", context_window_tokens=32_000)
        wide = manager.load_context_truth_files("ch_501", context_window_tokens=128_000)

        # 128K window keeps substantially richer recent history than 32K while staying bounded
        assert len(wide.current_state) > len(tight.current_state)
        assert "### ch_475" in wide.current_state
        assert "### ch_475" not in tight.current_state
        assert "### ch_500" in tight.current_state and "### ch_500" in wide.current_state
        assert len(wide.current_state) <= 11_000

    def test_writer_and_reviewer_prompts_receive_arcs_sections_progression_entities_and_prev_ch(
        self, tmp_path: Path
    ):
        from tools.agent.reviewer import ReviewerAgent
        from tools.chapter_pipeline import build_review_payload
        from tools.novel_service import NovelApplicationService

        project_root, novel_root = _bootstrap_novel(tmp_path)
        (novel_root / "src" / "progression").mkdir(parents=True, exist_ok=True)
        (novel_root / "src" / "world" / "entities").mkdir(parents=True, exist_ok=True)
        (novel_root / "data" / "manuscript" / "custom_vol").mkdir(parents=True, exist_ok=True)

        (novel_root / "src" / "progression" / "beifu_rank.yaml").write_text(
            "id: beifu_rank\nname: 北府军阶体系\nstages:\n  - 义勇队正\n  - 镇北司马\n  - 北伐大都督\n",
            encoding="utf-8",
        )
        (novel_root / "src" / "world" / "entities" / "jingkou_fort.md").write_text(
            '+++\nid = "jingkou_fort"\nname = "北固山铁链水寨"\n+++\n# 北固山铁链水寨\n大江咽喉铁索防线，可锁蒙冲百艘。\n',
            encoding="utf-8",
        )
        (novel_root / "src" / "characters" / "liucheng.md").write_text(
            '+++\nid = "liucheng"\nname = "刘乘"\ntier = "主角"\n+++\n# 刘乘\n淮北流民领袖。\n',
            encoding="utf-8",
        )
        # Put previous chapter in a non-`arc_*` directory to verify exact rglob matching!
        (novel_root / "data" / "manuscript" / "custom_vol" / "ch_002.md").write_text(
            "# 第2章 铁链夜警\n\n江雾弥漫，刘乘巡查北固山铁链水寨，忽闻上游号角。\n",
            encoding="utf-8",
        )
        (novel_root / "src" / "outline.md").write_text(
            "# 百万字史诗\n\n"
            "## 第1篇：淮水南渡\n\n淮北流民渡江立身。\n\n"
            "### 第1节：南渡风云\n\n"
            "#### 第1章：初渡\n\n渡过淮水。\n\n> 预估字数: 3000\n\n"
            "## 第2篇：北伐定策\n\n京口整军北伐。\n\n"
            "### 第2节：江防备战\n\n"
            "#### 第2章：铁链夜警\n\n巡查江防。\n\n> 预估字数: 3000\n\n"
            "#### 第3章：誓师北渡\n\n刘乘在北固山铁链水寨誓师，晋升北府军阶并挥师渡江。\n\n"
            "> 预估字数: 3200\n> 出场角色: 刘乘\n",
            encoding="utf-8",
        )

        preview = NovelApplicationService(project_root).context_preview(
            "ch_003", include_agent_payload=True
        )
        writer_user_prompt = preview["writer_messages"][1]["content"]

        # Historical arc + current arc section + progression + auto-inferred entity + prev chapter!
        assert "## 历史篇摘要（前情主线）" in writer_user_prompt
        assert "淮水南渡" in writer_user_prompt
        assert "## 当前篇各节脉络" in writer_user_prompt
        assert "江防备战" in writer_user_prompt
        assert "进阶体系（beifu_rank）" in writer_user_prompt
        assert "北府军阶体系" in writer_user_prompt
        assert "相关设定实体（jingkou_fort）" in writer_user_prompt
        assert "大江咽喉铁索防线" in writer_user_prompt
        assert "巡查北固山铁链水寨" in writer_user_prompt

        inv = {row["document"]: row["fully_in_writer_messages"] for row in preview["document_inventory"]}
        assert inv.get("progression.beifu_rank") is True
        assert inv.get("entity.jingkou_fort") is True

        # Reviewer payload & audit prompt ALSO receive arcs, sections, progression, and entities!
        review_payload = build_review_payload(preview["packet"])
        assert "北府军阶体系" in review_payload["setting_rules"]
        assert "大江咽喉铁索防线" in review_payload["setting_rules"]
        assert "淮水南渡" in review_payload["historical_arc_summaries"]
        reviewer = ReviewerAgent.__new__(ReviewerAgent)
        audit_prompt, _report = reviewer._build_audit_user_prompt(
            "正文测试",
            review_payload,
            [2, 3, 4, 5],
            system_prompt="sys",
            output_budget=1024,
        )
        assert "世界规则与进阶体系" in audit_prompt
        assert "北府军阶体系" in audit_prompt
        assert "历史篇摘要" in audit_prompt

    def test_progressive_compressor_auto_sync_persists_idempotently_and_refreshes_on_edit(
        self, tmp_path: Path
    ):
        project_root, novel_root = _bootstrap_novel(tmp_path)
        (novel_root / "src" / "outline.md").write_text(
            "# 渐进压缩测试\n\n"
            "## 第1篇：初起\n\n主角起家。\n\n"
            "### 第1节：立营\n\n"
            "#### 第1章：开局\n\n建立营寨。\n\n"
            "#### 第2章：首胜\n\n击退来犯之敌。\n\n"
            "### 第2节：结盟\n\n"
            "#### 第3章：盟约\n\n与名士结盟。\n\n"
            "## 第2篇：争锋\n\n全面北伐。\n\n"
            "### 第3节：出师\n\n"
            "#### 第4章：渡江\n\n率军渡江。\n\n"
            "#### 第5章：未写\n\n待写章节。\n",
            encoding="utf-8",
        )
        mem = ChapterMemoryStore(project_root, "scale_epic")
        for idx, summary in (
            (1, "第1章建立江岸流民营寨，确立军纪。"),
            (2, "第2章夜袭敌营大获全胜，声望大震。"),
            (3, "第3章与谢安石立下北伐粮道密约。"),
            (4, "第4章率北府先登强渡长江。"),
        ):
            cid = f"ch_{idx:03d}"
            (novel_root / "data" / "manuscript" / "arc_001" / f"{cid}.md").write_text(
                f"# 第{idx}章\n\n{summary}\n", encoding="utf-8"
            )
            mem.save(chapter_id=cid, title=f"第{idx}章", summary=summary, word_count=3000)

        compressor = ProgressiveCompressor(project_root, "scale_epic")
        first = compressor.sync_completed_units()
        assert set(first["sections_updated"]) == {"sec_001", "sec_002"}
        assert first["arcs_updated"] == ["arc_001"]
        assert (novel_root / "data" / "compressed" / "sections" / "sec_001.yaml").is_file()
        assert (novel_root / "data" / "compressed" / "sections" / "sec_002.yaml").is_file()
        assert (novel_root / "data" / "compressed" / "arcs" / "arc_001.yaml").is_file()
        # Incomplete section sec_003 / arc_002 (ch_005 missing) must NOT be compressed yet
        assert not (novel_root / "data" / "compressed" / "sections" / "sec_003.yaml").exists()
        assert not (novel_root / "data" / "compressed" / "arcs" / "arc_002.yaml").exists()

        # Second call is a zero-write idempotent no-op
        second = compressor.sync_completed_units()
        assert second == {"sections_updated": [], "arcs_updated": []}

        # Updating ch_002 refreshes sec_001 AND cascades to arc_001
        (novel_root / "data" / "manuscript" / "arc_001" / "ch_002.md").write_text(
            "# 第2章\n\n改写后的重大转折：截获敌军虎符并收降降卒。\n", encoding="utf-8"
        )
        mem.save(
            chapter_id="ch_002",
            title="第2章",
            summary="改写后的重大转折：截获敌军虎符并收降降卒。",
            word_count=3200,
        )
        third = compressor.sync_completed_units()
        assert third["sections_updated"] == ["sec_001"]
        assert third["arcs_updated"] == ["arc_001"]
        refreshed_arc = compressor._load_arc_compression("arc_001")
        assert refreshed_arc is not None and "虎符" in refreshed_arc.merged_summary

    def test_narrative_forecast_250_chapters_centers_on_anchor_and_ranks_foreshadowing(
        self, tmp_path: Path
    ):
        from tools.narrative_forecast import NarrativeForecastService

        project_root, novel_root = _bootstrap_novel(tmp_path)
        outline_lines = ["# 250章超长推演测试", ""]
        for arc_idx in range(1, 3):
            outline_lines.append(f"## 第{arc_idx}篇：大篇{arc_idx}\n\n大篇{arc_idx}核心梗概。\n")
            start_ch = 1 if arc_idx == 1 else 126
            end_ch = 125 if arc_idx == 1 else 250
            outline_lines.append(f"### 第{arc_idx}节：章节群{start_ch}-{end_ch}\n")
            for cid_num in range(start_ch, end_ch + 1):
                outline_lines.append(
                    f"#### 第{cid_num}章：局势演进{cid_num}\n\n"
                    + f"第{cid_num}章详细纲要：围绕江淮军防、粮草调度与门阀博弈展开推进。" * 2
                    + "\n\n> 预估字数: 3500\n"
                )
        raw_outline = "\n".join(outline_lines)
        assert len(raw_outline) > 20_000
        (novel_root / "src" / "outline.md").write_text(raw_outline, encoding="utf-8")

        # Write truth files & 35 foreshadowing nodes (33 far low-priority + 1 overdue + 1 anchor-due)
        TruthFilesManager(project_root, "scale_epic").save_truth_files(
            TruthFiles(
                current_state=_build_500_chapter_truth_doc("当前状态", 244),
                ledger=_build_500_chapter_truth_doc("资源账本", 244),
                relationships=_build_500_chapter_truth_doc("人物关系", 244),
            )
        )
        nodes = {
            f"fs_far_{i:02d}": {
                "id": f"fs_far_{i:02d}",
                "content": f"远期支线伏笔{i}",
                "status": "埋伏",
                "layer": "支线",
                "created_at": "ch_010",
                "weight": 2,
                "target_chapter": f"ch_{400 + i}",
            }
            for i in range(33)
        }
        nodes["fs_overdue_240"] = {
            "id": "fs_overdue_240",
            "content": "第240章已逾期的密信暗线",
            "status": "待收",
            "layer": "主线",
            "created_at": "ch_180",
            "weight": 9,
            "target_chapter": "ch_240",
        }
        nodes["fs_window_246"] = {
            "id": "fs_window_246",
            "content": "第246章推演窗口内必收的北伐虎符伏笔",
            "status": "待收",
            "layer": "主线",
            "created_at": "ch_200",
            "weight": 8,
            "target_chapter": "ch_246",
        }
        (novel_root / "data" / "foreshadowing" / "dag.yaml").write_text(
            yaml.safe_dump({"nodes": nodes, "edges": [], "status": {}}, allow_unicode=True),
            encoding="utf-8",
        )

        # Write 20 drafted chapters right before anchor ch_245
        for num in range(225, 245):
            (novel_root / "data" / "manuscript" / "arc_001" / f"ch_{num:03d}.md").write_text(
                f"# 第{num}章\n\n正文{num}。\n", encoding="utf-8"
            )

        orig_inspect = ManuscriptAcceptanceService.inspect
        inspect_calls = 0

        def _counting_inspect(self):
            nonlocal inspect_calls
            inspect_calls += 1
            return orig_inspect(self)

        with patch.object(ManuscriptAcceptanceService, "inspect", _counting_inspect):
            candidate = NarrativeForecastService(project_root, "scale_epic").create(
                divergence="刘乘在ch_245选择奇袭徐州还是稳守京口？",
                anchor_chapter_id="ch_245",
                branch_count=2,
                horizon=3,
            )

        # Single inspect call even with 16 drafted memories loaded
        assert inspect_calls <= 1
        brief = candidate.context_brief
        # Anchor-centered outline digest includes ch_245 & surrounding chapters (NOT chopped at ch_050!)
        assert "锚点周边大纲窗口" in brief
        assert "ch_245" in brief and "局势演进245" in brief
        # Rolling truth state included and bounded
        assert "世界当前状态（滚动摘要）" in brief
        assert "ch_244" in brief
        # Overdue & window-due foreshadowing beat the 33 low-priority far nodes!
        assert "fs_overdue_240" in brief
        assert "fs_window_246" in brief
        assert brief.index("fs_overdue_240") < brief.index("fs_window_246")

    def test_revision_service_injects_canon_style_truth_character_and_terminology(
        self, tmp_path: Path
    ):
        from tools.revision_service import RevisionService

        project_root, novel_root = _bootstrap_novel(tmp_path)
        (novel_root / "data" / "style" / "composed.md").write_text(
            "古雅白描，禁用现代网络热词。", encoding="utf-8"
        )
        (novel_root / "src" / "characters" / "liucheng.md").write_text(
            '+++\nid = "liucheng"\nname = "刘乘"\n+++\n# 刘乘\n沉稳克制，极少疾言厉色。\n',
            encoding="utf-8",
        )
        (novel_root / "src" / "world" / "terminology.md").write_text(
            "专名规范：北府军（不可写成北府兵团）。", encoding="utf-8"
        )
        TruthFilesManager(project_root, "scale_epic").save_truth_files(
            TruthFiles(
                current_state="### ch_001\n刘乘驻守北固山军帐。",
                ledger="军粮三千斛。",
                relationships="刘乘 -> 谢安石：政治同盟。",
            )
        )
        prose = "# 第1章 夜议\n\n灯火摇曳，刘乘按剑沉思，望向江北。\n"
        (novel_root / "data" / "manuscript" / "arc_001" / "ch_001.md").write_text(
            prose, encoding="utf-8"
        )
        captured: list[dict] = []

        def _capture_gen(payload: dict) -> dict:
            captured.append(payload)
            return {"replacement_text": "刘乘扶剑默立", "rationale": "贴合人设", "risk_flags": []}

        service = RevisionService(
            project_root, "scale_epic", generator=_capture_gen, validator=lambda *_: []
        )
        start = prose.index("刘乘按剑沉思")
        end = start + len("刘乘按剑沉思")
        service.create_selection(
            chapter_id="ch_001",
            start=start,
            end=end,
            original_text="刘乘按剑沉思",
            expected_document_revision=service.fingerprint(prose),
            action="rewrite",
        )
        assert captured
        canon_ctx = captured[0]["canon_context"]
        assert "古雅白描" in canon_ctx
        assert "北固山军帐" in canon_ctx
        assert "沉稳克制" in canon_ctx
        assert "北府军" in canon_ctx

    def test_agent_context_inspector_uses_bounded_truth_and_snapshot_on_500_chapters(
        self, tmp_path: Path, monkeypatch
    ):
        from tools.agent_context_inspector import AgentContextInspector

        monkeypatch.setenv("OPENWRITE_CONTEXT_TOKENS", "32768")
        monkeypatch.setenv("LLM_MAX_TOKENS", "4096")
        project_root, novel_root = _bootstrap_novel(tmp_path)
        manager = TruthFilesManager(project_root, "scale_epic")
        huge = TruthFiles(
            current_state=_build_500_chapter_truth_doc("当前状态", 500),
            ledger=_build_500_chapter_truth_doc("资源账本", 500),
            relationships=_build_500_chapter_truth_doc("人物关系", 500),
        )
        manager.save_truth_files(huge)
        manager.create_snapshot(499)
        (novel_root / "data" / "manuscript" / "arc_001" / "ch_500.md").write_text(
            "# 第500章 终战前夜\n\n北固山灯火通明。\n", encoding="utf-8"
        )
        (novel_root / "src" / "outline.md").write_text(
            "# 500章检查\n\n## 第1篇：终局\n\n### 第1节：终战\n\n"
            "#### 第500章：终战前夜\n\n决战前夜。\n\n> 预估字数: 3000\n\n"
            "#### 第501章：决战黎明\n\n拂晓渡江。\n\n> 预估字数: 3000\n",
            encoding="utf-8",
        )
        inspector = AgentContextInspector(project_root)
        writer_res = inspector.inspect("ch_501", agent="writer")
        assert len(writer_res["agent_payload"]["current_state"]) < 4_200
        assert "### ch_500" in writer_res["agent_payload"]["current_state"]

        reviewer_res = inspector.inspect("ch_500", agent="reviewer")
        assert len(reviewer_res["agent_payload"]["current_state"]) < 4_200
        assert "### ch_499" in reviewer_res["agent_payload"]["current_state"]

