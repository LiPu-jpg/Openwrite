"""真相文件管理器

管理 3 个运行时状态文件：
1. world/current_state.md - 世界当前状态
2. world/ledger.md - 资源账本
3. world/relationships.md - 角色关系矩阵

注意：
- 章节摘要 → outline/hierarchy.yaml + compressed/
- 伏笔列表 → foreshadowing/dag.yaml
- 大纲梗概 → outline hierarchy 的 summary
- 支线进度 → outline hierarchy

支持状态快照和回滚。

这里维护的是“运行态真相文件”，不是故事设定真源：
- `src/` 里的背景、角色、世界文档偏长期资产
- `data/world/*.md` 里的 truth files 偏当前章节推进后的状态投影
写作、审查、workflow 读取的都是这一层运行态。
"""

from __future__ import annotations

import logging
import json
import os
import re
from pathlib import Path
import tempfile
from typing import Optional, Dict, Any, List
from dataclasses import dataclass, field
from datetime import datetime

from .frontmatter import compose_toml_document, parse_toml_front_matter, strip_front_matter_padding

logger = logging.getLogger(__name__)


@dataclass
class TruthFiles:
    """真相文件集合（精简版）。

    同时兼容当前 canonical 名称和历史别名，避免旧调用点在迁移期间全部失效。
    """

    current_state: str = ""
    ledger: str = ""
    relationships: str = ""
    metadata: Dict[str, Dict[str, Any]] = field(default_factory=dict)

    _ALIASES = {
        "particle_ledger": "ledger",
        "character_matrix": "relationships",
    }

    def __getattr__(self, name: str) -> str:
        alias = self._ALIASES.get(name)
        if alias:
            return getattr(self, alias)
        raise AttributeError(name)

    def __setattr__(self, name: str, value: str) -> None:
        alias = self._ALIASES.get(name)
        if alias:
            super().__setattr__(alias, value)
            return
        super().__setattr__(name, value)

    def __dir__(self) -> List[str]:
        return [item for item in super().__dir__() if item != "metadata"]


@dataclass
class StateSnapshot:
    """状态快照"""

    id: str
    chapter_number: int
    created_at: str
    files: TruthFiles


DEFAULT_CONTEXT_TRUTH_RECENT_CHAPTERS = 12
DEFAULT_CONTEXT_TRUTH_MAX_CHARS = 3600


def resolve_active_context_window(default: int = 64_000) -> int:
    """Resolve the active model's context window tokens (profile -> env -> default)."""
    import os

    try:
        from tools.model_profiles import active_model_profile

        profile = active_model_profile() or {}
        raw = profile.get("context_tokens") or os.getenv("OPENWRITE_CONTEXT_TOKENS")
        if raw:
            value = int(raw)
            if value > 0:
                return value
    except Exception:
        pass
    try:
        env_raw = os.getenv("OPENWRITE_CONTEXT_TOKENS")
        if env_raw:
            value = int(env_raw)
            if value > 0:
                return value
    except Exception:
        pass
    return default


def truth_context_budget_for_window(
    context_window_tokens: int | None = None,
) -> tuple[int, int]:
    """Return `(recent_window_chapters, max_chars_per_doc)` scaled to model window.

    Keeps 32K tight windows safe from protected-context starvation while giving
    64K and 128K+ models rich multi-dozen-chapter continuity without waste.
    """
    window = (
        int(context_window_tokens)
        if context_window_tokens and int(context_window_tokens) > 0
        else resolve_active_context_window()
    )
    if window <= 36_000:
        return (12, 3_600)
    if window <= 96_000:
        return (20, 6_000)
    return (30, 10_000)


def chapter_memory_chars_for_window(
    context_window_tokens: int | None = None,
) -> int:
    """Return the chapter-memory context character budget scaled to model window."""
    window = (
        int(context_window_tokens)
        if context_window_tokens and int(context_window_tokens) > 0
        else resolve_active_context_window()
    )
    if window <= 36_000:
        return 4_000
    if window <= 96_000:
        return 6_500
    return 10_000


def _truth_chapter_index(chapter_id: str) -> int:
    match = re.search(r"(\d+)", str(chapter_id or ""))
    return int(match.group(1)) if match else 0


def _normalize_digest_text(text: str) -> str:
    cleaned = re.sub(r"阶段\([^)]*\)[：:]\s*", "", text)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def _compact_chapter_note_block(
    body: str,
    *,
    target_chapter: str = "",
    recent_window: int = DEFAULT_CONTEXT_TRUTH_RECENT_CHAPTERS,
    budget_chars: int = DEFAULT_CONTEXT_TRUTH_MAX_CHARS,
) -> str:
    """Fold older `### ch_XXX` notes into a deduplicated historical digest while
    keeping the most recent `recent_window` chapters verbatim."""
    parts = re.split(r"(?m)(?=^###\s+)", body.strip())
    lead = ""
    blocks: list[tuple[int, str, str]] = []
    for part in parts:
        chunk = part.strip()
        if not chunk:
            continue
        heading_match = re.match(r"^###\s+([^\n]+)\n?(.*)$", chunk, re.S)
        if not heading_match:
            lead = f"{lead}\n\n{chunk}".strip() if lead else chunk
            continue
        heading = heading_match.group(1).strip()
        note_body = heading_match.group(2).strip()
        blocks.append((_truth_chapter_index(heading), heading, note_body))

    if not blocks:
        if len(body) <= budget_chars:
            return body
        return body[-budget_chars:]

    target_idx = _truth_chapter_index(target_chapter)
    if target_idx > 0:
        eligible = [b for b in blocks if b[0] == 0 or b[0] <= target_idx]
        if eligible:
            blocks = eligible

    if len(blocks) <= recent_window and len(body) <= budget_chars:
        return body

    recent_blocks = blocks[-recent_window:] if recent_window > 0 else []
    older_blocks = blocks[:-recent_window] if recent_window > 0 else blocks

    # Build deduplicated historical milestone digest from older chapters
    digest_block = ""
    if older_blocks:
        first_ch = older_blocks[0][1]
        last_ch = older_blocks[-1][1]
        digest_budget = min(2_400, max(220, budget_chars // 4))
        max_milestones = max(3, min(24, digest_budget // 85))
        seen_norms: set[str] = set()
        milestones: list[str] = []
        # Walk older blocks and keep distinct milestone transitions (bias toward
        # earliest baseline, evenly-spaced mid-book turning points, and latest
        # distinct summaries right before the verbatim recent window).
        distinct: list[tuple[str, str]] = []
        for _idx, heading, note_body in older_blocks:
            one_line = re.sub(r"\s+", " ", note_body).strip()
            if not one_line:
                continue
            norm = _normalize_digest_text(one_line)
            if norm in seen_norms:
                continue
            seen_norms.add(norm)
            distinct.append((heading, one_line))
        if distinct:
            if len(distinct) > max_milestones:
                tail_count = max(5, max_milestones // 2)
                mid_slots = max(0, max_milestones - 1 - tail_count)
                middle_pool = distinct[1:-tail_count]
                mid_selected: list[tuple[str, str]] = []
                if mid_slots > 0 and middle_pool:
                    step = max(1, len(middle_pool) / mid_slots)
                    for slot in range(mid_slots):
                        pos = min(len(middle_pool) - 1, int(slot * step))
                        candidate = middle_pool[pos]
                        if not mid_selected or mid_selected[-1] != candidate:
                            mid_selected.append(candidate)
                ordered = [distinct[0], *mid_selected, *distinct[-tail_count:]]
            else:
                ordered = distinct
            used = 0
            line_cap = 140 if budget_chars >= 6_000 else 110
            for heading, one_line in ordered:
                clipped = one_line[:line_cap] + ("…" if len(one_line) > line_cap else "")
                line = f"- {heading}：{clipped}"
                if milestones and used + len(line) + 1 > digest_budget:
                    break
                milestones.append(line)
                used += len(line) + 1
        header = f"### 历史阶段归档摘要（{first_ch}–{last_ch}，共 {len(older_blocks)} 章已滚动合并）"
        digest_block = header + ("\n" + "\n".join(milestones) if milestones else "")

    # Fit recent window verbatim within remaining budget (newest chapters prioritized)
    reserved = len(lead) + len(digest_block) + 12
    recent_budget = max(250, budget_chars - reserved)
    selected_recent: list[str] = []
    used_recent = 0
    for _idx, heading, note_body in reversed(recent_blocks):
        rendered = f"### {heading}\n\n{note_body}" if note_body else f"### {heading}"
        if selected_recent and used_recent + len(rendered) + 2 > recent_budget:
            break
        if not selected_recent and len(rendered) > recent_budget:
            rendered = rendered[:recent_budget]
        selected_recent.append(rendered)
        used_recent += len(rendered) + 2
    selected_recent.reverse()

    out_parts = [p for p in (lead, digest_block, *selected_recent) if p]
    return "\n\n".join(out_parts)


def compact_truth_for_context(
    text: str,
    *,
    target_chapter: str = "",
    recent_window: int = DEFAULT_CONTEXT_TRUTH_RECENT_CHAPTERS,
    max_chars: int = DEFAULT_CONTEXT_TRUTH_MAX_CHARS,
) -> str:
    """Return a bounded context-ready view of a truth document without modifying disk.

    Short documents (`<= max_chars`) are returned verbatim. Long multi-hundred-chapter
    documents preserve all structured canonical sections (characters, resources,
    structured relationships, open threads) and the most recent `recent_window`
    chapters verbatim, while rolling older `### ch_XXX` notes into a compact
    deduplicated historical digest so even 500–2,000 chapter novels stay O(1).
    """
    raw = str(text or "").strip()
    if not raw or len(raw) <= max_chars:
        return raw

    sections = re.split(r"(?m)(?=^##\s+)", raw)
    incremental_markers = ("后续章节状态增量", "后续章节账本增量", "后续章节关系增量")
    static_parts: list[tuple[int, str]] = []
    incremental_parts: list[tuple[int, str, str]] = []

    for pos, sec in enumerate(sections):
        chunk = sec.strip()
        if not chunk:
            continue
        first_line = chunk.splitlines()[0].strip()
        is_incremental = (
            any(marker in first_line for marker in incremental_markers)
            or bool(re.search(r"(?m)^###\s+ch_\d+", chunk))
        )
        if is_incremental and re.search(r"(?m)^###\s+", chunk):
            heading_line = first_line if first_line.startswith("## ") else ""
            body = chunk[len(heading_line) :].strip() if heading_line else chunk
            incremental_parts.append((pos, heading_line, body))
        else:
            static_parts.append((pos, chunk))

    if not incremental_parts:
        # Unstructured giant truth file: keep baseline head + most recent tail
        head_budget = min(1000, max_chars // 3)
        tail_budget = max(400, max_chars - head_budget - 40)
        return (
            f"{raw[:head_budget].rstrip()}\n\n"
            f"…（中间历史记录已折叠，完整档案保留于运行态文件）…\n\n"
            f"{raw[-tail_budget:].lstrip()}"
        )

    static_chars = sum(len(chunk) for _, chunk in static_parts)
    # Keep canonical structured sections intact while guaranteeing incremental
    # recent chapters stay strictly inside `max_chars` even for tight budgets.
    remaining = max(320, max_chars - min(static_chars, max_chars // 2))
    per_inc_budget = max(320, remaining // len(incremental_parts))

    rebuilt: list[tuple[int, str]] = list(static_parts)
    for pos, heading_line, body in incremental_parts:
        compacted_body = _compact_chapter_note_block(
            body,
            target_chapter=target_chapter,
            recent_window=recent_window,
            budget_chars=per_inc_budget,
        )
        section_text = f"{heading_line}\n\n{compacted_body}".strip() if heading_line else compacted_body
        rebuilt.append((pos, section_text))

    rebuilt.sort(key=lambda item: item[0])
    return "\n\n".join(chunk for _, chunk in rebuilt if chunk.strip()).strip()


class TruthFilesManager:
    """真相文件管理器

    文件分布：
    - world/current_state.md - 世界当前状态
    - world/ledger.md - 资源账本
    - world/relationships.md - 角色关系矩阵

    用法:
        manager = TruthFilesManager(project_root, novel_id)

        # 加载当前真相文件
        truth = manager.load_truth_files()

        # 更新真相文件
        manager.update_truth_files(truth, {
            "current_state": "新状态...",
        })

        # 创建快照
        manager.create_snapshot(chapter_number=5)

        # 回滚到快照
        manager.restore_snapshot("snapshot_5")
    """

    TRUTH_FILES = {
        "current_state": "current_state.md",
        "ledger": "ledger.md",
        "relationships": "relationships.md",
    }

    def __init__(self, project_root: Path, novel_id: str):
        self.project_root = project_root.resolve()
        self.novel_id = novel_id
        self.novel_root = project_root / "data" / "novels" / novel_id
        self.runtime_root = self.novel_root / "data"
        self.world_dir = self.runtime_root / "world"
        self.snapshots_dir = self.runtime_root / "snapshots"

    def _get_file_path(self, attr_name: str) -> Path:
        """获取文件路径"""
        if attr_name == "current_state":
            return self.world_dir / "current_state.md"
        elif attr_name in ("ledger", "particle_ledger"):
            return self.world_dir / "ledger.md"
        elif attr_name in ("relationships", "character_matrix"):
            return self.world_dir / "relationships.md"
        raise ValueError(f"Unknown truth file: {attr_name}")

    def ensure_dirs(self):
        """确保目录存在"""
        self.world_dir.mkdir(parents=True, exist_ok=True)
        self.snapshots_dir.mkdir(parents=True, exist_ok=True)

    def load_truth_files(self) -> TruthFiles:
        """加载所有真相文件。

        读取时会优先解析 front matter，把“索引字段 + 正文说明”拆回运行态对象。
        """
        truth = TruthFiles()

        # 三个 truth file 是固定集合；缺失时补默认 metadata，而不是直接报错中断写作链。
        for attr_name in ["current_state", "ledger", "relationships"]:
            file_path = self._get_file_path(attr_name)
            if file_path.exists():
                try:
                    content = file_path.read_text(encoding="utf-8")
                    meta, body = parse_toml_front_matter(content)
                    clean_body = strip_front_matter_padding(body if meta else content)
                    truth.metadata[attr_name] = meta or self._default_metadata(attr_name, clean_body)
                    setattr(truth, attr_name, clean_body)
                except Exception as e:
                    logger.warning(f"Failed to load {attr_name}: {e}")
            else:
                truth.metadata[attr_name] = self._default_metadata(attr_name, "")

        return truth

    def load_context_truth_files(
        self,
        target_chapter: str = "",
        *,
        recent_window: int | None = None,
        max_chars_per_doc: int | None = None,
        context_window_tokens: int | None = None,
    ) -> TruthFiles:
        """Load truth files projected into a bounded rolling window for LLM context.

        Full canonical history remains intact on disk (`runtime_state.json` and
        `data/world/*.md`). When `recent_window` / `max_chars_per_doc` are omitted,
        limits scale adaptively with the active model context window (32K -> 12ch/3.6K,
        64K -> 20ch/6K, 128K+ -> 30ch/10K per truth doc).
        """
        default_window, default_chars = truth_context_budget_for_window(
            context_window_tokens
        )
        effective_window = default_window if recent_window is None else recent_window
        effective_chars = (
            default_chars if max_chars_per_doc is None else max_chars_per_doc
        )
        full = self.load_truth_files()
        return self._project_truth_files(
            full,
            target_chapter=target_chapter,
            recent_window=effective_window,
            max_chars_per_doc=effective_chars,
        )

    @staticmethod
    def _project_truth_files(
        full: TruthFiles,
        *,
        target_chapter: str = "",
        recent_window: int = DEFAULT_CONTEXT_TRUTH_RECENT_CHAPTERS,
        max_chars_per_doc: int = DEFAULT_CONTEXT_TRUTH_MAX_CHARS,
    ) -> TruthFiles:
        projected = TruthFiles(
            current_state=compact_truth_for_context(
                full.current_state,
                target_chapter=target_chapter,
                recent_window=recent_window,
                max_chars=max_chars_per_doc,
            ),
            ledger=compact_truth_for_context(
                full.ledger,
                target_chapter=target_chapter,
                recent_window=recent_window,
                max_chars=max_chars_per_doc,
            ),
            relationships=compact_truth_for_context(
                full.relationships,
                target_chapter=target_chapter,
                recent_window=recent_window,
                max_chars=max_chars_per_doc,
            ),
            metadata=dict(full.metadata),
        )
        return projected

    def load_context_snapshot_before(
        self,
        chapter_number: int,
        *,
        target_chapter: str = "",
        recent_window: int | None = None,
        max_chars_per_doc: int | None = None,
        context_window_tokens: int | None = None,
    ) -> TruthFiles | None:
        """Load the pre-write truth snapshot projected cleanly for reviewer context."""
        snapshot = self.load_snapshot_before(chapter_number)
        if snapshot is None:
            return None
        default_window, default_chars = truth_context_budget_for_window(
            context_window_tokens
        )
        effective_window = default_window if recent_window is None else recent_window
        effective_chars = (
            default_chars if max_chars_per_doc is None else max_chars_per_doc
        )
        return self._project_truth_files(
            snapshot,
            target_chapter=target_chapter or f"ch_{max(0, chapter_number - 1):03d}",
            recent_window=effective_window,
            max_chars_per_doc=effective_chars,
        )

    def save_truth_files(self, truth: TruthFiles):
        """保存所有真相文件。

        保存时统一写成 `TOML front matter + Markdown body`，保证人和 agent 读的是同一份文档。
        """
        self.ensure_dirs()

        rendered: Dict[str, str] = {}
        for attr_name in ["current_state", "ledger", "relationships"]:
            content = getattr(truth, attr_name, "")
            meta = truth.metadata.get(attr_name) or self._default_metadata(attr_name, content)
            truth.metadata[attr_name] = meta
            rendered[attr_name] = compose_toml_document(meta, content)

        temporary: Dict[str, Path] = {}
        try:
            for attr_name, document in rendered.items():
                file_path = self._get_file_path(attr_name)
                with tempfile.NamedTemporaryFile(
                    mode="w",
                    encoding="utf-8",
                    dir=file_path.parent,
                    prefix=f".{file_path.name}.",
                    suffix=".tmp",
                    delete=False,
                ) as handle:
                    handle.write(document)
                    handle.flush()
                    os.fsync(handle.fileno())
                    temporary[attr_name] = Path(handle.name)
            # Snapshot before replacing so a failure part-way through can restore
            # every already-committed file. Without it, current_state could land
            # while ledger/relationships kept the old content — mutually
            # inconsistent truth that the next chapter reads as a mixture.
            committed: Dict[str, bytes | None] = {}
            try:
                for attr_name in ["current_state", "ledger", "relationships"]:
                    target = self._get_file_path(attr_name)
                    committed[attr_name] = target.read_bytes() if target.is_file() else None
                    temporary[attr_name].replace(target)
            except Exception:
                for attr_name, original in committed.items():
                    target = self._get_file_path(attr_name)
                    try:
                        if original is None:
                            target.unlink(missing_ok=True)
                            continue
                        descriptor, name = tempfile.mkstemp(
                            prefix=f".{target.name}.", suffix=".restore", dir=str(target.parent)
                        )
                        with os.fdopen(descriptor, "wb") as handle:
                            handle.write(original)
                            handle.flush()
                            os.fsync(handle.fileno())
                        os.replace(name, target)
                    except OSError:
                        logger.warning("Failed to restore %s after a partial write", attr_name)
                raise
            # Keep a manually edited legacy document visible to the canonical state
            # on projects that have already migrated. Structured projections remain
            # additive and are never silently discarded here.
            state_path = self.world_dir / "runtime_state.json"
            if state_path.is_file():
                try:
                    from .runtime_state import RuntimeStateManager

                    manager = RuntimeStateManager(self.project_root, self.novel_id)
                    state = manager.load()
                    projection = manager.render(state)
                    changed = False
                    for attr_name in ("current_state", "ledger", "relationships"):
                        content = getattr(truth, attr_name, "")
                        if content == projection[attr_name]:
                            continue
                        changed = True
                        state.legacy_documents[attr_name] = content
                        if attr_name == "current_state":
                            state.current_state_notes = []
                            state.characters = {}
                            state.open_threads = {}
                        elif attr_name == "ledger":
                            state.ledger_notes = []
                            state.resources = {}
                        else:
                            state.relationship_notes = []
                            state.relationships = {}
                            state.proposed_entities = {}
                    if changed:
                        state.revision += 1
                        state.source_chapter = "manual"
                        manager._atomic_replace_many(  # noqa: SLF001
                            {
                                state_path: json.dumps(
                                    state.model_dump(mode="json"),
                                    ensure_ascii=False,
                                    indent=2,
                                )
                                + "\n"
                            }
                        )
                except Exception as exc:
                    logger.warning("Failed to sync runtime state legacy documents: %s", exc)
        except Exception:
            for path in temporary.values():
                path.unlink(missing_ok=True)
            raise

    def update_truth_files(self, truth: TruthFiles, updates: Dict[str, str]):
        """更新指定的真相文件。

        这里只做字段替换和统一保存，不负责推导状态差异。
        """
        for key, value in updates.items():
            if hasattr(truth, key):
                setattr(truth, key, value)

        self.save_truth_files(truth)

    def load_runtime_state(self) -> Any:
        """Load or migrate the canonical state without changing the Markdown API."""
        from .runtime_state import RuntimeStateManager

        truth = self.load_truth_files()
        manager = RuntimeStateManager(self.project_root, self.novel_id)
        state = manager.load(
            {
                "current_state": truth.current_state,
                "ledger": truth.ledger,
                "relationships": truth.relationships,
            }
        )
        if not manager.state_path.is_file():
            manager.save_with_projections(state)
        return state

    def apply_runtime_delta(
        self,
        delta: Any,
        *,
        known_entities: List[str] | None = None,
    ) -> Any:
        """Apply and persist a validated chapter delta atomically with projections."""
        from .runtime_state import RuntimeStateManager

        truth = self.load_truth_files()
        manager = RuntimeStateManager(self.project_root, self.novel_id)
        state = manager.load(
            {
                "current_state": truth.current_state,
                "ledger": truth.ledger,
                "relationships": truth.relationships,
            }
        )
        updated = manager.apply(
            state, delta, known_entities=known_entities or []
        )
        manager.save_with_projections(updated)
        return updated

    def create_snapshot(self, chapter_number: int) -> str:
        """创建状态快照

        Returns:
            快照 ID
        """
        import json

        self.ensure_dirs()

        # snapshot 记录的是一个时刻的完整运行态，用于 rewrite/rollback，而不是长期审阅文档。
        truth = self.load_truth_files()
        snapshot_id = f"snapshot_{chapter_number}_{datetime.now().strftime('%Y%m%d_%H%M%S')}"

        snapshot: Dict[str, Any] = {
            "id": snapshot_id,
            "chapter_number": chapter_number,
            "created_at": datetime.now().isoformat(),
            "files": {
                "current_state": truth.current_state,
                "ledger": truth.ledger,
                "relationships": truth.relationships,
            },
        }
        runtime_state_path = self.world_dir / "runtime_state.json"
        if runtime_state_path.is_file():
            snapshot["runtime_state"] = runtime_state_path.read_text(encoding="utf-8")

        # 快照故意落成 JSON，避免再引入一套 front matter/Markdown 解析成本。
        snapshot_path = self.snapshots_dir / f"{snapshot_id}.json"
        snapshot_path.write_text(
            json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8"
        )

        logger.info(f"Created snapshot: {snapshot_id}")
        return snapshot_id

    def restore_snapshot(self, snapshot_id: str) -> bool:
        """恢复到指定快照"""
        import json

        snapshot_path = self.snapshots_dir / f"{snapshot_id}.json"
        if not snapshot_path.exists():
            logger.error(f"Snapshot not found: {snapshot_id}")
            return False

        try:
            with snapshot_path.open("r", encoding="utf-8") as f:
                snapshot = json.load(f)

            # 回滚时同时兼容旧快照里的历史字段名，避免已存在的 snapshot 因命名迁移失效。
            truth = TruthFiles(
                current_state=snapshot["files"].get("current_state", ""),
                ledger=snapshot["files"].get("ledger", snapshot["files"].get("particle_ledger", "")),
                relationships=snapshot["files"].get(
                    "relationships", snapshot["files"].get("character_matrix", "")
                ),
            )

            runtime_state = snapshot.get("runtime_state")
            runtime_state_path = self.world_dir / "runtime_state.json"
            if isinstance(runtime_state, str):
                from .runtime_state import RuntimeState, RuntimeStateManager

                state = RuntimeState.model_validate_json(runtime_state)
                RuntimeStateManager(
                    self.project_root, self.novel_id
                ).save_with_projections(state)
            else:
                self.save_truth_files(truth)
                runtime_state_path.unlink(missing_ok=True)
            logger.info(f"Restored snapshot: {snapshot_id}")
            return True
        except Exception as e:
            logger.error(f"Failed to restore snapshot: {e}")
            return False

    def load_snapshot_before(self, chapter_number: int) -> TruthFiles | None:
        """Load the latest pre-write truth snapshot for a chapter without restoring it."""
        import json

        target = max(int(chapter_number) - 1, 0)
        candidates = sorted(self.snapshots_dir.glob(f"snapshot_{target}_*.json"))
        if not candidates:
            return None
        try:
            snapshot = json.loads(candidates[-1].read_text(encoding="utf-8"))
            files = snapshot.get("files", {})
            if not isinstance(files, dict):
                return None
            return TruthFiles(
                current_state=str(files.get("current_state") or ""),
                ledger=str(files.get("ledger") or files.get("particle_ledger") or ""),
                relationships=str(
                    files.get("relationships")
                    or files.get("character_matrix")
                    or ""
                ),
            )
        except (OSError, json.JSONDecodeError, TypeError, ValueError):
            return None

    def list_snapshots(self) -> List[Dict[str, Any]]:
        """列出所有快照。

        这里只返回用于选择和展示的轻量元信息，不把整份 snapshot 内容全部读回内存。
        """
        import json

        snapshots = []
        if not self.snapshots_dir.exists():
            return snapshots

        for path in sorted(self.snapshots_dir.glob("snapshot_*.json")):
            try:
                with path.open("r", encoding="utf-8") as f:
                    data = json.load(f)
                    snapshots.append(
                        {
                            "id": data.get("id", ""),
                            "chapter_number": data.get("chapter_number", 0),
                            "created_at": data.get("created_at", ""),
                        }
                    )
            except Exception as e:
                logger.warning(f"Failed to load snapshot {path}: {e}")

        return snapshots

    def filter_hooks_by_pov(
        self,
        hooks: str,
        pov_character: str,
        chapter_summaries: str,
    ) -> str:
        """POV 感知过滤伏笔

        只返回 POV 角色应该知道的伏笔。
        """
        if not hooks or not pov_character:
            return hooks

        lines = hooks.strip().split("\n")
        filtered = []

        for line in lines:
            # 这里还是启发式过滤：宁可少裁剪，也不要把 POV 明显知道的伏笔误删掉。
            if pov_character in line:
                filtered.append(line)
                continue

            # 检查章节摘要中 POV 角色是否在场
            if self._character_mentioned_in_summaries(pov_character, chapter_summaries):
                filtered.append(line)

        return "\n".join(filtered) if filtered else hooks

    def _default_metadata(self, attr_name: str, content: str) -> Dict[str, Any]:
        """为 truth file 补齐最小 front matter 索引。"""
        detail_map = {
            "current_state": ["scene", "actors", "open_threads"],
            "ledger": ["resources", "constraints", "balances"],
            "relationships": ["bonds", "status", "goals"],
        }
        return {
            "id": attr_name,
            "type": "runtime_truth",
            "summary": self._summarize_truth_content(content),
            "detail_refs": detail_map.get(attr_name, ["details"]),
        }

    def _summarize_truth_content(self, content: str) -> str:
        """从正文里抽一条可读摘要，给 agent 和 CLI 做轻量索引。"""
        for line in content.splitlines():
            stripped = line.strip()
            if not stripped:
                continue
            if stripped.startswith("#") or stripped.startswith("|"):
                continue
            stripped = re.sub(r"^[-*]\s*", "", stripped)
            stripped = re.sub(r"^[^：:]+[：:]\s*", "", stripped)
            if stripped:
                return stripped[:160]
        return content.strip()[:160]

    def _character_mentioned_in_summaries(self, character: str, summaries: str) -> bool:
        """检查角色是否在章节摘要中提及"""
        if not summaries:
            return False

        # 简单匹配
        pattern = rf"{re.escape(character)}"
        return bool(re.search(pattern, summaries))

    def extract_facts_from_chapter(
        self,
        content: str,
        chapter_number: int,
        pov_character: Optional[str] = None,
    ) -> Dict[str, str]:
        """从章节内容中提取事实（用于更新真相文件）"""
        facts: Dict[str, str] = {}

        # 这是一个低保真 fallback：没有结构化 extractor 时，先靠正则抓最明显的事实。
        # 它更适合兜底和测试，不是最终的事实抽取策略。

        # 提取物品获得/失去
        items_gained = re.findall(r"获得了?(.+?)[。，！]", content)
        items_lost = re.findall(r"失去了?(.+?)[。，！]", content)

        if items_gained:
            facts["items_gained"] = items_gained
        if items_lost:
            facts["items_lost"] = items_lost

        # 提取数值变化
        money_changes = re.findall(r"(\d+)\s*(?:金币|元|银两|晶石)", content)
        if money_changes:
            facts["money_changes"] = [int(m) for m in money_changes]

        # 提取新角色
        new_characters = re.findall(r"(?:新角色|登场)：(.+?)[。，]", content)
        if new_characters:
            facts["new_characters"] = new_characters

        # 提取关系变化
        relationship_changes = re.findall(
            r"(?:关系|情感|感觉).*?(?:对|给|与).*?[是变成成为了](.+?)[。，]", content
        )
        if relationship_changes:
            facts["relationship_changes"] = relationship_changes

        return facts
