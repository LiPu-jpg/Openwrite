"""Zero-LLM long-form story craft intelligence: scene social subgraph, voice anchors,
anti-repetition rhythm guard, and multi-chapter Story Pulse diagnostics.

All functions are strictly read-only, O(1) bounded to a recent sliding window,
and fail-soft so they work identically on 1-chapter drafts and 2,000-chapter epics.
"""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any

import yaml

from tools.character_state_index import strip_character_state_annotations
from tools.frontmatter import parse_toml_front_matter
from tools.novel_workspace import count_writing_units
from tools.shared_documents import shared_document_lookup_keys

_CHAPTER_ID_RE = re.compile(r"^ch_(\d+)$")
_DIALOGUE_QUOTE_RE = re.compile(r"[“「『]([^”」』\n]{2,300})[”」』]")
_SENTENCE_SPLIT_RE = re.compile(r"[。！？!?]+")
_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]{4,}")
_OPENING_CLICHE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("天气/天色起手", re.compile(r"^(?:夜色|清晨|次日|翌日|天色|暮色|残阳|风雪|细雨|秋风|寒风|大雪|晨雾)")),
    ("时间流水账起手", re.compile(r"^(?:转眼|倏忽|不知不觉|翌日清晨|第二天|数日后|半月后)")),
    ("睁眼/醒来起手", re.compile(r"^(?:睁开眼|醒来|一觉醒来|从梦中惊醒)")),
)
# Common structural/function phrases that should never be flagged as repetition clichés
_STOP_PHRASES = frozenset(
    {
        "这个时候",
        "不是什么",
        "没有什么",
        "也就是说",
        "换句话说",
        "无论如何",
        "与此同时",
        "不得不说",
        "可想而知",
        "如此一来",
        "不仅如此",
        "除此之外",
        "总而言之",
        "怎么可能",
        "什么意思",
        "不知道为什么",
    }
)
# Leading/trailing function particles that produce broken grammatical fragments (e.g. "的周成部")
_EDGE_PARTICLES = frozenset("的了着地得和与在是有这那个也就都而但把被让给向对从于之其")
# Author-note / web-fiction meta noise that should never pollute craft repetition alerts
_META_NOISE_SUBSTRINGS = ("分割线", "求月票", "求推荐", "求订阅", "作者有话说", "未完待续", "感谢书友", "本章完")


def _clean_candidate_phrase(phrase: str) -> str:
    clean = str(phrase or "").strip()
    while clean and clean[0] in _EDGE_PARTICLES:
        clean = clean[1:]
    while clean and clean[-1] in _EDGE_PARTICLES:
        clean = clean[:-1]
    if len(clean) < 4:
        return ""
    if clean in _STOP_PHRASES:
        return ""
    if any(noise in clean for noise in _META_NOISE_SUBSTRINGS):
        return ""
    return clean


def _chapter_num(chapter_id: str) -> int:
    match = re.search(r"(\d+)", str(chapter_id or ""))
    return int(match.group(1)) if match else 0


def _sorted_manuscript_files(novel_root: Path) -> list[tuple[int, str, Path]]:
    manuscript_root = novel_root / "data" / "manuscript"
    if not manuscript_root.is_dir():
        return []
    by_num: dict[int, tuple[int, str, Path]] = {}
    for path in manuscript_root.rglob("ch_*.md"):
        if not path.is_file():
            continue
        rel = path.relative_to(manuscript_root).parts
        if any(part.startswith(".") for part in rel):
            continue
        match = _CHAPTER_ID_RE.fullmatch(path.stem)
        if not match:
            continue
        num = int(match.group(1))
        if num not in by_num or str(path) < str(by_num[num][2]):
            by_num[num] = (num, path.stem, path)
    return [by_num[num] for num in sorted(by_num)]


def _extract_title(text: str, fallback: str) -> str:
    for line in text.splitlines():
        m = re.match(r"^\s*#{1,6}\s+(.+?)\s*$", line)
        if m:
            return m.group(1).strip()
    return fallback


def _prose_body(raw_text: str) -> str:
    cleaned = strip_character_state_annotations(raw_text or "")
    lines = [
        line.strip()
        for line in cleaned.splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    return "\n".join(lines)


def _dialogue_ratio(prose: str) -> float:
    if not prose:
        return 0.0
    total = max(1, count_writing_units(prose))
    quoted = sum(count_writing_units(m.group(1)) for m in _DIALOGUE_QUOTE_RE.finditer(prose))
    return round(min(1.0, quoted / total), 3)


def _avg_sentence_len(prose: str) -> float:
    sentences = [s.strip() for s in _SENTENCE_SPLIT_RE.split(prose) if len(s.strip()) >= 2]
    if not sentences:
        return 0.0
    return round(sum(len(s) for s in sentences) / len(sentences), 1)


def _collect_protected_proper_nouns(novel_root: Path) -> set[str]:
    """Collect character names, aliases, and world entity titles so proper nouns are never flagged."""
    nouns: set[str] = set()
    for folder in (novel_root / "src" / "characters", novel_root / "src" / "world" / "entities"):
        if not folder.is_dir():
            continue
        for path in folder.rglob("*.md"):
            try:
                text = path.read_text(encoding="utf-8")
            except OSError:
                continue
            for key in shared_document_lookup_keys(path, content=text):
                clean = str(key or "").strip()
                if len(clean) >= 2:
                    nouns.add(clean)
    term_path = novel_root / "src" / "world" / "terminology.md"
    if term_path.is_file():
        try:
            for line in term_path.read_text(encoding="utf-8").splitlines():
                m = re.match(r"^\s*[-*]\s*([^：:（(\s]{2,12})", line)
                if m:
                    nouns.add(m.group(1).strip())
        except OSError:
            pass
    return nouns


def build_scene_relationship_graph(
    project_root: Path,
    novel_id: str,
    active_characters: Iterable[str],
    *,
    max_edges: int = 14,
    max_chars: int = 950,
) -> str:
    """Build a focused pairwise relationship subgraph for the chapter's active cast.

    Merges live `RuntimeState.relationships` (with tension/status), character asset
    `related` front matter, and inline `//**A~>B:关系**` annotations. Pairwise ties
    between characters both appearing in this chapter rank first.
    """
    novel_root = Path(project_root).resolve() / "data" / "novels" / novel_id
    cast_raw = [str(name or "").strip() for name in active_characters if str(name or "").strip()]
    if not cast_raw:
        return ""

    # Map every character id, display name, and alias to canonical display name
    alias_to_name: dict[str, str] = {}
    id_to_name: dict[str, str] = {}
    asset_edges: list[tuple[str, str, str, str, str]] = []  # (src, tgt, status, tension, source)

    char_dir = novel_root / "src" / "characters"
    if char_dir.is_dir():
        for path in sorted(char_dir.glob("*.md")):
            try:
                text = path.read_text(encoding="utf-8")
            except OSError:
                continue
            meta, body = parse_toml_front_matter(text)
            heading = _extract_title(body, path.stem)
            display = str(meta.get("name") or heading or path.stem).strip()
            cid = str(meta.get("id") or path.stem).strip()
            id_to_name[cid.casefold()] = display
            id_to_name[path.stem.casefold()] = display
            for key in shared_document_lookup_keys(path, content=text):
                if key:
                    alias_to_name[key.casefold()] = display
            related = meta.get("related")
            if isinstance(related, list):
                for item in related:
                    if not isinstance(item, Mapping):
                        continue
                    target = str(item.get("target") or "").strip()
                    note = str(item.get("note") or item.get("description") or item.get("kind") or "").strip()
                    if target and note:
                        asset_edges.append((display, target, note, "", "设定档案"))

    def _canon(name: str) -> str:
        clean = str(name or "").strip()
        low = clean.casefold()
        return alias_to_name.get(low) or id_to_name.get(low) or clean

    cast_set = {_canon(name) for name in cast_raw}

    # Gather live structured RuntimeState.relationships (highest authority)
    edges_by_pair: dict[tuple[str, str], tuple[int, str]] = {}

    def _record(src: str, tgt: str, status: str, tension: str, source_tag: str, authority: int) -> None:
        s_name = _canon(src)
        t_name = _canon(tgt)
        if not s_name or not t_name or s_name == t_name:
            return
        both_in = s_name in cast_set and t_name in cast_set
        either_in = s_name in cast_set or t_name in cast_set
        if not either_in:
            return
        # Priority: both_in (0) > one_in (1), live runtime (0) > inline (1) > asset (2), has tension (0) > no (1)
        rank = (0 if both_in else 1) * 10 + authority * 2 + (0 if tension else 1)
        detail = status
        if tension and tension not in detail:
            detail = f"{detail}｜张力：{tension}" if detail else f"张力：{tension}"
        suffix = f"（{source_tag}）" if source_tag else ""
        line = f"- {s_name} → {t_name}：{detail}{suffix}"
        pair = (s_name, t_name)
        existing = edges_by_pair.get(pair)
        if existing is None or rank < existing[0]:
            edges_by_pair[pair] = (rank, line)

    try:
        from tools.truth_manager import TruthFilesManager

        rt_path = novel_root / "data" / "world" / "runtime_state.json"
        if rt_path.is_file():
            rt = TruthFilesManager(Path(project_root), novel_id).load_runtime_state()
            for rel in (getattr(rt, "relationships", None) or {}).values():
                _record(
                    str(getattr(rel, "source", "") or ""),
                    str(getattr(rel, "target", "") or ""),
                    str(getattr(rel, "status", "") or "").strip(),
                    str(getattr(rel, "tension", "") or "").strip(),
                    str(getattr(rel, "source_chapter", "") or "运行态"),
                    authority=0,
                )
    except Exception:
        pass

    # Inline //**A~>B:关系** annotations from cached character_state index (if present)
    try:
        idx_path = novel_root / "data" / "indexes" / "character_states.json"
        if idx_path.is_file():
            import json

            cached = json.loads(idx_path.read_text(encoding="utf-8"))
            for item in cached.get("relations") or []:
                if isinstance(item, Mapping):
                    _record(
                        str(item.get("source") or ""),
                        str(item.get("target") or ""),
                        str(item.get("description") or "").strip(),
                        "",
                        "行内批注",
                        authority=1,
                    )
    except Exception:
        pass

    for src, tgt, status, tension, source_tag in asset_edges:
        _record(src, tgt, status, tension, source_tag, authority=2)

    if not edges_by_pair:
        return ""

    ordered = sorted(edges_by_pair.values(), key=lambda item: (item[0], item[1]))
    lines: list[str] = []
    used = 0
    for _rank, line in ordered[:max_edges]:
        if lines and used + len(line) + 1 > max_chars:
            break
        lines.append(line)
        used += len(line) + 1
    return "\n".join(lines)


def extract_cast_voice_anchors(
    project_root: Path,
    novel_id: str,
    chapter_id: str,
    active_characters: Iterable[str],
    *,
    lookback: int = 10,
    max_chars: int = 520,
) -> str:
    """Extract concise recent dialogue voice anchors for the chapter's active cast."""
    cast = [str(name or "").strip() for name in active_characters if str(name or "").strip()]
    if not cast:
        return ""
    novel_root = Path(project_root).resolve() / "data" / "novels" / novel_id
    target_num = _chapter_num(chapter_id)
    files = _sorted_manuscript_files(novel_root)
    prior = [p for num, _cid, p in files if (target_num == 0 or num < target_num)]
    if not prior:
        return ""

    recent_texts: list[str] = []
    for path in prior[-lookback:]:
        try:
            recent_texts.append(strip_character_state_annotations(path.read_text(encoding="utf-8")))
        except OSError:
            continue
    if not recent_texts:
        return ""

    from tools.dialogue_fingerprint import DialogueFingerprintExtractor

    extractor = DialogueFingerprintExtractor(min_chapters=1)
    fingerprints = extractor.extract(recent_texts, cast[:8])
    if not fingerprints:
        return ""

    lines: list[str] = []
    used = 0
    for fp in fingerprints:
        line = f"- {fp.to_prompt_text()}"
        if lines and used + len(line) + 1 > max_chars:
            break
        lines.append(line)
        used += len(line) + 1
    return "\n".join(lines)


def analyze_anti_repetition(
    project_root: Path,
    novel_id: str,
    chapter_id: str = "",
    *,
    lookback: int = 5,
    max_guard_chars: int = 420,
) -> dict[str, Any]:
    """Detect phrase fatigue, repetitive chapter openings, and flat dialogue rhythm."""
    novel_root = Path(project_root).resolve() / "data" / "novels" / novel_id
    target_num = _chapter_num(chapter_id)
    files = _sorted_manuscript_files(novel_root)
    prior = [
        (num, cid, path)
        for num, cid, path in files
        if (target_num == 0 or num < target_num)
    ][-lookback:]
    if len(prior) < 2:
        return {"repeated_phrases": [], "opening_warnings": [], "rhythm_warnings": [], "writer_guard": ""}

    protected_nouns = _collect_protected_proper_nouns(novel_root)
    phrase_chapters: dict[str, list[str]] = {}
    chapter_clean_runs: list[tuple[str, list[str]]] = []
    opening_cliches: dict[str, list[str]] = {}
    opening_prefixes: dict[str, list[str]] = {}
    dialogue_ratios: list[float] = []

    # Sort longer proper nouns first so masking removes full names/terms cleanly
    sorted_nouns = sorted((n for n in protected_nouns if len(n) >= 2), key=len, reverse=True)

    for _num, cid, path in prior:
        try:
            raw = path.read_text(encoding="utf-8")
        except OSError:
            continue
        prose = _prose_body(raw)
        if not prose:
            continue
        dialogue_ratios.append(_dialogue_ratio(prose))

        first_para = prose.splitlines()[0].strip() if prose.splitlines() else ""
        if first_para:
            prefix = first_para[:6]
            if len(prefix) >= 4:
                opening_prefixes.setdefault(prefix, []).append(cid)
            for label, pattern in _OPENING_CLICHE_PATTERNS:
                if pattern.search(first_para):
                    opening_cliches.setdefault(label, []).append(cid)

        # Mask proper nouns/terminology with separators before n-gram extraction so they are never flagged
        masked = prose
        for noun in sorted_nouns:
            if noun in masked:
                masked = masked.replace(noun, "｜")
        runs = _CJK_RUN_RE.findall(masked)
        chapter_clean_runs.append((cid, runs))

        # Count 4-character CJK phrases per chapter (document frequency across recent chapters)
        chapter_grams: set[str] = set()
        for run in runs:
            for idx in range(0, len(run) - 3):
                gram = run[idx : idx + 4]
                if gram in _STOP_PHRASES:
                    continue
                chapter_grams.add(gram)
        for gram in chapter_grams:
            phrase_chapters.setdefault(gram, []).append(cid)

    min_doc_freq = 3 if len(prior) >= 3 else 2
    frequent_grams = {
        gram: cids for gram, cids in phrase_chapters.items() if len(cids) >= min_doc_freq
    }

    # Merge contiguous frequent 4-grams into maximal repeated phrases (4..12 chars)
    # so "不禁深吸一口气" is reported as one coherent phrase rather than 4 fragmented 4-grams.
    merged_chapters: dict[str, set[str]] = {}
    for cid, runs in chapter_clean_runs:
        for run in runs:
            n = len(run)
            i = 0
            while i <= n - 4:
                if run[i : i + 4] not in frequent_grams:
                    i += 1
                    continue
                end = i + 4
                while end < n and (end - i) < 12 and run[end - 3 : end + 1] in frequent_grams:
                    end += 1
                span = run[i:end]
                # Keep maximal repeated span if it spans multiple chapters; otherwise record its 4-grams
                merged_chapters.setdefault(span, set()).add(cid)
                i = end

    repeated_candidates: list[tuple[str, list[str]]] = []
    covered_by_merged: set[str] = set()
    for span, cid_set in merged_chapters.items():
        clean_span = _clean_candidate_phrase(span)
        if clean_span and len(cid_set) >= min_doc_freq:
            ordered_cids = [cid for _n, cid, _p in prior if cid in cid_set]
            repeated_candidates.append((clean_span, ordered_cids))
            covered_by_merged.add(clean_span)

    # Also keep any frequent 4-gram not already contained inside a longer maximal phrase
    for gram, cids in frequent_grams.items():
        clean_gram = _clean_candidate_phrase(gram)
        if not clean_gram:
            continue
        if any(clean_gram in merged for merged in covered_by_merged):
            continue
        repeated_candidates.append((clean_gram, cids))

    # Rank by (doc frequency desc, phrase length desc, lexicographical)
    repeated_candidates.sort(key=lambda item: (-len(item[1]), -len(item[0]), item[0]))

    # Deduplicate overlapping phrases
    selected_phrases: list[dict[str, Any]] = []
    chosen_texts: list[str] = []
    for phrase, cids in repeated_candidates:
        if any(
            phrase in prev
            or prev in phrase
            or phrase[:3] in prev
            or phrase[-3:] in prev
            for prev in chosen_texts
        ):
            continue
        chosen_texts.append(phrase)
        selected_phrases.append({"phrase": phrase, "chapters": cids, "count": len(cids)})
        if len(selected_phrases) >= 8:
            break

    opening_warnings: list[str] = []
    for label, cids in opening_cliches.items():
        if len(cids) >= min_doc_freq:
            opening_warnings.append(f"近 {len(cids)} 章连续使用「{label}」（{', '.join(cids[-3:])}），本章请换用动作/对白/冲突切入")
    for prefix, cids in opening_prefixes.items():
        if len(cids) >= 2:
            opening_warnings.append(f"开篇句式「{prefix}…」在 {', '.join(cids)} 重复出现，请避免雷同")

    rhythm_warnings: list[str] = []
    if len(dialogue_ratios) >= 4:
        if all(r < 0.08 for r in dialogue_ratios[-4:]):
            rhythm_warnings.append("连续 4 章对白占比偏低（<8%），本章可适当增加人物交锋对白调节节奏")
        elif all(r > 0.62 for r in dialogue_ratios[-4:]):
            rhythm_warnings.append("连续 4 章对白占比过高（>62%），本章可适当补充动作、场景与心理描写")

    guard_lines: list[str] = []
    if selected_phrases:
        phrase_str = "、".join(f"「{item['phrase']}」" for item in selected_phrases[:6])
        guard_lines.append(f"- 高频意象/短语去重（近 {len(prior)} 章反复出现，本章请换表达）：{phrase_str}")
    for warn in opening_warnings[:2]:
        guard_lines.append(f"- 开篇多样化：{warn}")
    for warn in rhythm_warnings[:1]:
        guard_lines.append(f"- 节奏调节：{warn}")

    writer_guard = "\n".join(guard_lines)[:max_guard_chars]
    return {
        "window_chapters": [cid for _n, cid, _p in prior],
        "repeated_phrases": selected_phrases,
        "opening_warnings": opening_warnings,
        "rhythm_warnings": rhythm_warnings,
        "writer_guard": writer_guard,
    }


class StoryPulseService:
    """Fast, read-only, O(1)-windowed craft & continuity health pulse for long novels."""

    def __init__(self, project_root: Path, novel_id: str) -> None:
        self.project_root = Path(project_root).resolve()
        self.novel_id = str(novel_id)
        self.novel_root = self.project_root / "data" / "novels" / self.novel_id

    def inspect(self, *, target_chapter: str = "") -> dict[str, Any]:
        files = _sorted_manuscript_files(self.novel_root)
        latest_num = files[-1][0] if files else 0
        latest_cid = files[-1][1] if files else ""
        effective_target = target_chapter or (f"ch_{latest_num + 1:03d}" if latest_num else "ch_001")

        # 1. Recent 10-chapter rhythm telemetry
        recent_rhythm_chapters: list[dict[str, Any]] = []
        for _num, cid, path in files[-10:]:
            try:
                raw = path.read_text(encoding="utf-8")
            except OSError:
                continue
            prose = _prose_body(raw)
            recent_rhythm_chapters.append(
                {
                    "chapter_id": cid,
                    "title": _extract_title(raw, cid),
                    "writing_units": count_writing_units(prose),
                    "dialogue_ratio": _dialogue_ratio(prose),
                    "avg_sentence_len": _avg_sentence_len(prose),
                    "opening_excerpt": (prose.splitlines()[0][:32] if prose.splitlines() else ""),
                }
            )
        avg_words = (
            round(sum(c["writing_units"] for c in recent_rhythm_chapters) / len(recent_rhythm_chapters))
            if recent_rhythm_chapters
            else 0
        )
        avg_dialogue = (
            round(
                sum(c["dialogue_ratio"] for c in recent_rhythm_chapters) / len(recent_rhythm_chapters),
                3,
            )
            if recent_rhythm_chapters
            else 0.0
        )

        # 2. Anti-repetition & opening fatigue guard
        anti_rep = analyze_anti_repetition(
            self.project_root, self.novel_id, chapter_id=effective_target, lookback=5
        )

        # 3. Active vs dormant cast radar (scan last 30 chapters max -> O(1))
        cast_radar = self._cast_radar(files[-30:], latest_num=latest_num)

        # 4. 5-state foreshadowing health
        foreshadowing_health = self._foreshadowing_health(effective_target)

        # 5. Compression & adaptive context window health
        compression_health = self._compression_health(effective_target, files)

        return {
            "schema_version": "openwrite.story-pulse.v1",
            "novel_id": self.novel_id,
            "latest_chapter": latest_cid,
            "next_chapter": effective_target,
            "total_chapters": len(files),
            "recent_rhythm": {
                "chapters": recent_rhythm_chapters,
                "avg_words": avg_words,
                "avg_dialogue_ratio": avg_dialogue,
            },
            "anti_repetition": anti_rep,
            "cast_radar": cast_radar,
            "foreshadowing_health": foreshadowing_health,
            "compression_health": compression_health,
        }

    def _cast_radar(
        self,
        recent_files: list[tuple[int, str, Path]],
        *,
        latest_num: int,
    ) -> dict[str, Any]:
        char_dir = self.novel_root / "src" / "characters"
        if not char_dir.is_dir():
            return {"total_characters": 0, "active_recent": [], "dormant_core": []}

        chars: list[tuple[str, str, list[str]]] = []
        for path in sorted(char_dir.glob("*.md")):
            try:
                raw = path.read_text(encoding="utf-8")
            except OSError:
                continue
            meta, body = parse_toml_front_matter(raw)
            name = str(meta.get("name") or _extract_title(body, path.stem)).strip()
            tier = str(meta.get("tier") or "supporting").strip()
            keys = [k for k in shared_document_lookup_keys(path, content=raw) if len(k) >= 2]
            if name:
                chars.append((name, tier, keys or [name]))

        if not chars or not recent_files:
            return {"total_characters": len(chars), "active_recent": [], "dormant_core": []}

        # Read recent 30 chapters once
        chapter_texts: list[tuple[int, str, str]] = []
        for num, cid, path in recent_files:
            try:
                chapter_texts.append((num, cid, path.read_text(encoding="utf-8")))
            except OSError:
                continue

        recent5_nums = {num for num, _cid, _t in chapter_texts[-5:]}
        core_tiers = {"protagonist", "core", "主角", "核心配角", "重要配角", "主要角色"}

        active_recent: list[dict[str, Any]] = []
        dormant_core: list[dict[str, Any]] = []
        for name, tier, keys in chars:
            last_seen_num = 0
            last_seen_cid = ""
            recent5_hits = 0
            window_hits = 0
            for num, cid, text in chapter_texts:
                if any(k in text for k in keys):
                    window_hits += 1
                    last_seen_num = num
                    last_seen_cid = cid
                    if num in recent5_nums:
                        recent5_hits += 1
            if recent5_hits > 0:
                active_recent.append(
                    {
                        "name": name,
                        "tier": tier,
                        "recent_5_hits": recent5_hits,
                        "window_hits": window_hits,
                        "last_chapter": last_seen_cid,
                    }
                )
            elif tier.casefold() in {t.casefold() for t in core_tiers} and latest_num >= 15:
                absent = (latest_num - last_seen_num) if last_seen_num > 0 else len(chapter_texts)
                if absent >= 15:
                    dormant_core.append(
                        {
                            "name": name,
                            "tier": tier,
                            "last_chapter": last_seen_cid or "未在近30章出场",
                            "chapters_absent": absent,
                        }
                    )

        active_recent.sort(key=lambda item: (-item["recent_5_hits"], -item["window_hits"], item["name"]))
        dormant_core.sort(key=lambda item: (-item["chapters_absent"], item["name"]))
        return {
            "total_characters": len(chars),
            "active_recent": active_recent[:12],
            "dormant_core": dormant_core[:10],
        }

    def _foreshadowing_health(self, target_chapter: str) -> dict[str, Any]:
        from tools.chapter_work_brief import ChapterWorkBriefService

        brief_svc = ChapterWorkBriefService(self.project_root, self.novel_id)
        try:
            fs = brief_svc._foreshadowing(target_chapter)
        except Exception:
            fs = {}
        counts = fs.get("counts") if isinstance(fs.get("counts"), dict) else {}
        dag_path = self.novel_root / "data" / "foreshadowing" / "dag.yaml"
        resolved_count = 0
        if dag_path.is_file():
            try:
                raw = yaml.safe_load(dag_path.read_text(encoding="utf-8")) or {}
                statuses = raw.get("status") if isinstance(raw.get("status"), Mapping) else {}
                nodes = raw.get("nodes")
                items = nodes.items() if isinstance(nodes, Mapping) else [
                    (str(n.get("id") or i), n) for i, n in enumerate(nodes or []) if isinstance(n, Mapping)
                ]
                for key, node in items:
                    st = str(statuses.get(key) or node.get("status") or "").strip().casefold()
                    if st in {"已收", "resolved", "closed", "paid-off"}:
                        resolved_count += 1
            except Exception:
                pass
        urgent = [
            {"id": item["id"], "category": cat, "target": (item.get("reveal_anchor") or {}).get("chapter_id", ""), "weight": item.get("weight", 5)}
            for cat in ("must_resolve", "to_plant", "overdue", "prohibited_early")
            for item in (fs.get(cat) or [])[:4]
        ]
        return {
            "must_resolve": int(counts.get("must_resolve", 0)),
            "to_plant": int(counts.get("to_plant", 0)),
            "overdue": int(counts.get("overdue", 0)),
            "prohibited_early": int(counts.get("prohibited_early", 0)),
            "upcoming": int(counts.get("upcoming", 0)),
            "resolved": resolved_count,
            "urgent_items": urgent[:10],
        }

    def _compression_health(
        self,
        target_chapter: str,
        files: list[tuple[int, str, Path]],
    ) -> dict[str, Any]:
        from tools.progressive_compressor import ProgressiveCompressor
        from tools.truth_manager import (
            TruthFilesManager,
            resolve_active_context_window,
            truth_context_budget_for_window,
        )

        window = resolve_active_context_window()
        recent_win, max_chars = truth_context_budget_for_window(window)
        tier = "32K" if window <= 36_000 else ("64K" if window <= 96_000 else "128K+")

        tm = TruthFilesManager(self.project_root, self.novel_id)
        full = tm.load_truth_files()
        projected = tm.load_context_truth_files(target_chapter, context_window_tokens=window)
        disk_chars = len(full.current_state) + len(full.ledger) + len(full.relationships)
        proj_chars = len(projected.current_state) + len(projected.ledger) + len(projected.relationships)

        comp = ProgressiveCompressor(self.project_root, self.novel_id, create_dirs=False)
        hierarchy = comp._load_outline_hierarchy()
        manuscript_ids = {cid for _num, cid, _p in files}
        completed_sections = 0
        completed_arcs = 0
        if hierarchy:
            completed_sec_ids: set[str] = set()
            for sec in hierarchy.sections:
                if sec.children_ids and all(cid in manuscript_ids for cid in sec.children_ids):
                    completed_sections += 1
                    completed_sec_ids.add(sec.node_id)
            for arc in hierarchy.arcs:
                sec_ids = [sid for sid in arc.children_ids if any(s.node_id == sid for s in hierarchy.sections)]
                if sec_ids and all(sid in completed_sec_ids for sid in sec_ids):
                    completed_arcs += 1
        sec_dir = comp.compression_dir / "sections"
        arc_dir = comp.compression_dir / "arcs"
        compressed_sections = len(list(sec_dir.glob("*.yaml"))) if sec_dir.is_dir() else 0
        compressed_arcs = len(list(arc_dir.glob("*.yaml"))) if arc_dir.is_dir() else 0

        return {
            "context_window_tokens": window,
            "window_tier": tier,
            "truth_recent_window": recent_win,
            "truth_max_chars_per_doc": max_chars,
            "disk_truth_chars": disk_chars,
            "projected_truth_chars": proj_chars,
            "completed_sections": completed_sections,
            "compressed_sections": compressed_sections,
            "completed_arcs": completed_arcs,
            "compressed_arcs": compressed_arcs,
        }
