"""Tests for OpenWrite Core 5.8.38 craft intelligence & continuity upgrades:

1. 5-state foreshadowing guardrails ([本章待收]/[本章必埋]/[逾期待收]/[严禁提前揭露]/[近期回收]).
2. Real Chinese prose dialogue fingerprint attribution + cast voice anchors in WriterAgent prompt.
3. Focused pairwise scene character relationship subgraph (live RuntimeState + assets + inline).
4. Anti-repetition & opening fatigue guard excluding proper nouns / terminology.
5. Full StoryPulseService telemetry + continuity/HTTP exposure.
6. Paragraph/sentence-boundary smart clipping in ChapterAssemblerV2.
"""

from __future__ import annotations

from pathlib import Path

import yaml

from models.context_package import ForeshadowingState
from models.runtime_state import RelationshipRuntimeState, RuntimeState
from tools.chapter_assembler import ChapterAssemblerV2
from tools.context_builder import ContextBuilder
from tools.dialogue_fingerprint import DialogueFingerprintExtractor
from tools.novel_service import NovelApplicationService
from tools.runtime_state import RuntimeStateManager
from tools.story_pulse import (
    StoryPulseService,
    analyze_anti_repetition,
    build_scene_relationship_graph,
    extract_cast_voice_anchors,
)
from tools.studio_application import StudioApplication


def _init_epic(tmp_path: Path, novel_id: str = "craft_epic") -> tuple[Path, Path]:
    novel_root = tmp_path / "data" / "novels" / novel_id
    for rel in (
        "src/characters",
        "src/world/entities",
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
                "title": "长篇工艺测试",
                "current_arc": "arc_001",
                "current_chapter": "ch_006",
            },
            allow_unicode=True,
            sort_keys=False,
        ),
        encoding="utf-8",
    )
    return tmp_path, novel_root


def test_five_state_foreshadowing_guardrails_include_to_plant_and_prohibited_early(tmp_path: Path):
    project_root, novel_root = _init_epic(tmp_path)
    dag = {
        "nodes": {
            "fs_due": {
                "id": "fs_due",
                "content": "本章必须揭晓的军粮密账",
                "status": "待收",
                "layer": "主线",
                "created_at": "ch_001",
                "target_chapter": "ch_006",
                "weight": 9,
            },
            "fs_plant": {
                "id": "fs_plant",
                "content": "本章首次埋下北府铁符缺口线索",
                "status": "planned",
                "planned": True,
                "layer": "主线",
                "plant_anchor": {"chapter_id": "ch_006"},
                "reveal_anchor": {"chapter_id": "ch_040"},
                "weight": 8,
            },
            "fs_overdue": {
                "id": "fs_overdue",
                "content": "原定第4章回应的旧书信",
                "status": "待收",
                "layer": "支线",
                "created_at": "ch_001",
                "target_chapter": "ch_004",
                "weight": 7,
            },
            "fs_secret": {
                "id": "fs_secret",
                "content": "终局大反转：幕后主使真实身份绝不能提前暴露",
                "status": "埋伏",
                "layer": "主线",
                "created_at": "ch_001",
                "target_chapter": "ch_120",
                "earliest_reveal": "ch_100",
                "weight": 10,
            },
        },
        "edges": [],
        "status": {},
    }
    (novel_root / "data" / "foreshadowing" / "dag.yaml").write_text(
        yaml.safe_dump(dag, allow_unicode=True, sort_keys=False), encoding="utf-8"
    )

    builder = ContextBuilder(project_root, "craft_epic")
    state = builder._get_foreshadowing_state("ch_006")
    summary = builder._format_foreshadowing_summary(state, "ch_006", None)
    lines = summary.splitlines()

    assert any("[fs_due][本章待收]" in ln for ln in lines[:2])
    assert any("[fs_plant][本章必埋]" in ln for ln in lines[:2])
    assert any("[fs_overdue][逾期待收(原定ch_004)]" in ln for ln in lines)
    assert any("[fs_secret][严禁提前揭露(最早ch_100)]" in ln for ln in lines)
    # Urgent due/plant rank ahead of overdue, which ranks ahead of prohibited_early
    idx_due = next(i for i, ln in enumerate(lines) if "fs_due" in ln)
    idx_over = next(i for i, ln in enumerate(lines) if "fs_overdue" in ln)
    idx_proh = next(i for i, ln in enumerate(lines) if "fs_secret" in ln)
    assert idx_due < idx_over < idx_proh


def test_chinese_prose_dialogue_fingerprint_and_cast_voice_anchors(tmp_path: Path):
    project_root, novel_root = _init_epic(tmp_path)
    ch_text = (
        "# 第1章 夜谈\n\n"
        "谢安搁下紫毫，抬眼笑道：“江淮粮道岂可轻忽？北府诸军全系于此。”\n\n"
        "“既如此，便依公言。”刘乘沉声道。\n\n"
        "“若无粮草，”谢安叹道，“纵有甲士三万，亦难渡淮水啊！”\n\n"
        "刘乘摇头问道：“北固山水寨今夜防务可曾稳妥？速查巡哨。”\n"
    )
    extractor = DialogueFingerprintExtractor(min_chapters=1)
    fps = extractor.extract([ch_text], ["谢安", "刘乘"])
    by_name = {fp.character_name: fp for fp in fps}
    assert "谢安" in by_name
    assert "刘乘" in by_name
    assert by_name["谢安"].avg_sentence_length > 5
    assert by_name["谢安"].question_ratio > 0

    (novel_root / "data" / "manuscript" / "arc_001" / "ch_001.md").write_text(
        ch_text, encoding="utf-8"
    )
    anchors = extract_cast_voice_anchors(project_root, "craft_epic", "ch_002", ["谢安", "刘乘"])
    assert "谢安" in anchors and "平均句长" in anchors
    assert "刘乘" in anchors


def test_scene_relationship_subgraph_merges_live_runtime_and_assets(tmp_path: Path):
    project_root, novel_root = _init_epic(tmp_path)
    (novel_root / "src" / "characters" / "liucheng.md").write_text(
        '+++\nid = "liucheng"\nname = "刘乘"\ntier = "protagonist"\n'
        '[[related]]\ntarget = "xiean"\nnote = "京口论政旧识"\n'
        '[[related]]\ntarget = "xichao"\nnote = "共议江淮防务"\n'
        '[[related]]\ntarget = "huanwen"\nnote = "远方权臣忌惮"\n+++\n# 刘乘\n主角。\n',
        encoding="utf-8",
    )
    (novel_root / "src" / "characters" / "xiean.md").write_text(
        '+++\nid = "xiean"\nname = "谢安"\ntier = "core"\n+++\n# 谢安\n名士。\n',
        encoding="utf-8",
    )
    (novel_root / "src" / "characters" / "xichao.md").write_text(
        '+++\nid = "xichao"\nname = "郗超"\ntier = "core"\n+++\n# 郗超\n谋主。\n',
        encoding="utf-8",
    )
    (novel_root / "src" / "characters" / "huanwen.md").write_text(
        '+++\nid = "huanwen"\nname = "桓温"\ntier = "core"\n+++\n# 桓温\n权臣。\n',
        encoding="utf-8",
    )
    RuntimeStateManager(project_root, "craft_epic").save_with_projections(
        RuntimeState(
            novel_id="craft_epic",
            source_chapter="ch_005",
            relationships={
                "r1": RelationshipRuntimeState(
                    source="刘乘",
                    target="谢安",
                    status="政治同盟",
                    tension="暗中试探北伐兵权归属",
                    source_chapter="ch_005",
                )
            },
        )
    )

    graph = build_scene_relationship_graph(project_root, "craft_epic", ["刘乘", "谢安", "郗超"])
    lines = graph.splitlines()
    # Pairwise live runtime edge with tension ranks #1!
    assert "刘乘 → 谢安" in lines[0]
    assert "政治同盟" in lines[0] and "暗中试探北伐兵权归属" in lines[0]
    # Pairwise asset edge (刘乘 -> 郗超) ranks ahead of external 1-hop (刘乘 -> 桓温)
    idx_xichao = next(i for i, ln in enumerate(lines) if "郗超" in ln)
    idx_huanwen = next(i for i, ln in enumerate(lines) if "桓温" in ln)
    assert idx_xichao < idx_huanwen


def test_anti_repetition_flags_cliches_without_flagging_proper_nouns(tmp_path: Path):
    project_root, novel_root = _init_epic(tmp_path)
    (novel_root / "src" / "characters" / "liucheng.md").write_text(
        '+++\nid = "liucheng"\nname = "刘乘"\naliases = ["刘阿乘"]\n+++\n# 刘乘\n主角。\n',
        encoding="utf-8",
    )
    (novel_root / "src" / "world" / "terminology.md").write_text(
        "- 北固山营：主力水军大营\n", encoding="utf-8"
    )
    for idx in range(1, 5):
        (novel_root / "data" / "manuscript" / "arc_001" / f"ch_{idx:03d}.md").write_text(
            f"# 第{idx}章 风波\n\n"
            "夜色深沉，刘乘立于北固山营前，不禁深吸一口气，心中暗自思忖眼前局势。\n"
            "随后刘乘快步巡视北固山营，目光锐利扫过营门火把。\n"
            "这是可爱的分割线。\n",
            encoding="utf-8",
        )

    rep = analyze_anti_repetition(project_root, "craft_epic", "ch_005", lookback=5)
    phrases = [item["phrase"] for item in rep["repeated_phrases"]]
    # Cliché phrases flagged; proper noun 北固山营, meta 分割线, and leading particle 的 MUST NOT be flagged!
    assert any("深吸一口" in p or "暗自思忖" in p for p in phrases)
    assert not any("北固山营" in p for p in phrases)
    assert not any("分割线" in p for p in phrases)
    assert not any(p.startswith("的") or p.endswith("的") for p in phrases)
    assert rep["opening_warnings"]
    assert "天气/天色起手" in rep["opening_warnings"][0]
    assert "高频意象/短语去重" in rep["writer_guard"]


def test_story_pulse_and_writer_prompt_end_to_end_integration(tmp_path: Path):
    project_root, novel_root = _init_epic(tmp_path)
    (novel_root / "src" / "characters" / "liucheng.md").write_text(
        '+++\nid = "liucheng"\nname = "刘乘"\ntier = "protagonist"\n'
        '[[related]]\ntarget = "xiean"\nnote = "北伐同盟"\n+++\n# 刘乘\n主角。\n',
        encoding="utf-8",
    )
    (novel_root / "src" / "characters" / "xiean.md").write_text(
        '+++\nid = "xiean"\nname = "谢安"\ntier = "core"\n+++\n# 谢安\n名士。\n',
        encoding="utf-8",
    )
    (novel_root / "src" / "characters" / "dormant_hero.md").write_text(
        '+++\nid = "dormant_hero"\nname = "沈孤舟"\ntier = "core"\n+++\n# 沈孤舟\n失联多章的核心配角。\n',
        encoding="utf-8",
    )
    (novel_root / "src" / "outline.md").write_text(
        "# 脉搏测试\n\n## 第1篇：起势\n\n### 第1节：初局\n\n"
        + "\n".join(
            f"#### 第{i}章：演进{i}\n\n推进第{i}章。\n\n> 预估字数: 3000\n"
            for i in range(1, 21)
        )
        + "\n#### 第21章：决断\n\n刘乘与谢安再议北伐大计。\n\n> 预估字数: 3000\n> 出场角色: 刘乘, 谢安\n",
        encoding="utf-8",
    )
    for idx in range(1, 21):
        (novel_root / "data" / "manuscript" / "arc_001" / f"ch_{idx:03d}.md").write_text(
            f"# 第{idx}章 演进{idx}\n\n"
            "夜色浓重，刘乘不禁暗自思忖军情，抬眼望向江岸。\n"
            "谢安笑道：“此战关乎江左百年气运，岂可轻动？”\n"
            "刘乘沉声道：“大局已定，三日后便发兵渡江！”\n",
            encoding="utf-8",
        )

    pulse = StoryPulseService(project_root, "craft_epic").inspect(target_chapter="ch_021")
    assert pulse["total_chapters"] == 20
    assert len(pulse["recent_rhythm"]["chapters"]) == 10
    assert pulse["recent_rhythm"]["avg_dialogue_ratio"] > 0.2
    assert any(c["name"] == "刘乘" for c in pulse["cast_radar"]["active_recent"])
    assert any(c["name"] == "沈孤舟" for c in pulse["cast_radar"]["dormant_core"])
    assert pulse["compression_health"]["window_tier"] in {"32K", "64K", "128K+"}

    # Exposed via continuity(), StudioApplication.story_pulse(), and live GET /api/story-pulse HTTP route
    cont = NovelApplicationService(project_root).continuity()
    assert cont["story_pulse"]["total_chapters"] == 20
    assert StudioApplication(project_root).story_pulse("ch_021")["next_chapter"] == "ch_021"

    import json
    import threading
    from urllib.request import urlopen
    from tools.studio_http import OpenWriteStudioServer, StudioRequestHandler

    server = OpenWriteStudioServer(("127.0.0.1", 0), StudioRequestHandler)
    server.app = StudioApplication(project_root)
    server.workspace_manager = None
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        port = server.server_address[1]
        with urlopen(f"http://127.0.0.1:{port}/api/story-pulse?chapter=ch_021", timeout=5) as resp:
            assert resp.status == 200
            http_pulse = json.loads(resp.read().decode("utf-8"))
            assert http_pulse["next_chapter"] == "ch_021"
            assert http_pulse["total_chapters"] == 20
    finally:
        server.shutdown()
        server.server_close()

    # Writer prompt automatically receives scene_relationships, voice anchors, and anti_repetition_guard!
    preview = NovelApplicationService(project_root).context_preview(
        "ch_021", include_agent_payload=True
    )
    user_prompt = preview["writer_messages"][1]["content"]
    assert "## 本章出场人物关系网（聚焦当前场景）" in user_prompt
    assert "刘乘 → 谢安" in user_prompt
    assert "## 角色近期说话口吻锚点（保持对白辨识度）" in user_prompt
    assert "谢安：平均句长" in user_prompt
    assert "## 近期行文去重与节奏提醒" in user_prompt


def test_sentence_and_paragraph_boundary_smart_clipping():
    prose = (
        "第一段叙述江淮局势渐稳。\n\n"
        "第二段描写刘乘在北固山军帐审阅粮草名录，核对蒙冲战船数目。\n\n"
        "第三段结尾忽闻上游鼓声震天，北伐先登已经发兵渡江！"
    )
    # Tail clipping snaps to paragraph/sentence start instead of slicing mid-word
    tail = ChapterAssemblerV2._clip_at_boundary(prose, 42, prefer_tail=True)
    assert len(tail) <= 42
    assert tail.startswith("第三段结尾")

    # Head clipping snaps to sentence/paragraph end instead of slicing mid-word
    head = ChapterAssemblerV2._clip_at_boundary(prose, 54, prefer_tail=False)
    assert len(head) <= 54
    assert head.endswith("。")
