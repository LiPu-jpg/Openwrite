"""Canonical long-form chapter writing and review pipeline."""

from __future__ import annotations

import asyncio
import json
import re
import os
import tempfile
from dataclasses import asdict, is_dataclass
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import yaml

from tools.context_schema import normalize_context_payload
from tools.llm.cancellation import ModelCancelledError
from tools.style_synthesizer import render_style_manifest_summary


def _host_route(model: str) -> tuple[str, str]:
    """Split a `provider/model` host route into its provider and model segments."""
    raw = str(model or "").strip()
    if "/" not in raw:
        return "", raw.lower()
    provider, _, rest = raw.rpartition("/")
    return provider.lower(), rest.lower()


def configure_writer_llm(config: Any) -> dict[str, Any]:
    """Apply operation-specific provider options and return a safe request summary."""
    provider = str(getattr(config, "provider", "") or "").lower()
    base_url = str(getattr(config, "base_url", "") or "").lower()
    model = str(getattr(config, "model", "") or "")
    requested_mode = os.getenv("OPENWRITE_WRITER_THINKING", "auto").strip().lower()
    if requested_mode not in {"auto", "enabled", "disabled"}:
        requested_mode = "auto"

    # A host-relay profile reaches the host's own model service over the loopback
    # relay: its endpoint is 127.0.0.1 and its model is a `provider/model` route.
    # Matching the endpoint on `api.deepseek.com` alone skipped every relay
    # profile — and with it the flash-reasoning policy those routes depend on.
    # A flash model that keeps reasoning burns the whole output budget on
    # reasoning and returns an empty "length" stop, which reads as a parse
    # failure downstream (see tools/settle_backfill.py).
    is_host_relay = str(getattr(config, "auth_source", "") or "").lower() == "host_relay"
    route_provider, route_model = _host_route(model)
    is_deepseek_chat = provider in {"openai", "custom"} and (
        "api.deepseek.com" in base_url
        or (is_host_relay and "deepseek" in route_provider)
    )
    is_flash = route_model == "deepseek-v4-flash" or route_model.endswith("-flash")
    extra = dict(getattr(config, "extra", {}) or {})
    extra_body = dict(extra.get("extra_body") or {})
    existing_thinking = extra_body.get("thinking")
    effective_mode = "provider_default"

    if isinstance(existing_thinking, dict) and existing_thinking.get("type"):
        effective_mode = str(existing_thinking["type"])
    elif is_deepseek_chat and (requested_mode != "auto" or is_flash):
        effective_mode = "disabled" if requested_mode == "auto" else requested_mode
        extra_body["thinking"] = {"type": effective_mode}
        extra["extra_body"] = extra_body
        config.extra = extra

    return {
        "provider": provider,
        "model": model,
        "max_output_tokens": int(getattr(config, "max_tokens", 0) or 0),
        "thinking": effective_mode,
    }


def apply_runtime_delta_with_fallback(
    truth_manager: Any,
    state_delta: Any,
    updates: dict[str, Any],
    *,
    chapter_id: str,
    known_entities: list[str],
) -> tuple[dict[str, Any], str]:
    """Apply a model delta, falling back only to validated additive legacy updates."""
    from tools.runtime_state import RuntimeStateError, legacy_updates_to_delta

    effective_delta = state_delta
    if not effective_delta and updates:
        effective_delta = legacy_updates_to_delta(updates, chapter_id=chapter_id).model_dump(
            mode="json"
        )
    if not effective_delta:
        return {}, ""

    try:
        truth_manager.apply_runtime_delta(effective_delta, known_entities=known_entities)
        return dict(effective_delta), ""
    except (RuntimeStateError, ValueError) as exc:
        fallback = legacy_updates_to_delta(updates, chapter_id=chapter_id)
        if not fallback.operations:
            raise
        truth_manager.apply_runtime_delta(fallback, known_entities=known_entities)
        return fallback.model_dump(mode="json"), str(exc)


def _apply_canon_gate(
    review_v2: dict[str, Any], *, strict: bool, context: dict[str, Any] | None = None
) -> dict[str, Any]:
    """Surface unverifiable canon as inconclusive in every review mode.

    The canon domain answers "does the draft contradict long-term canon?" with
    ``inconclusive`` when there are no chapter memory / runtime-truth facts to
    compare against (typical for imported manuscripts that never had a
    settlement pass).  Before this gate that signal was silently ignored.
    """
    domains = (
        review_v2.get("scope_domains")
        if review_v2.get("partial_review")
        else review_v2.get("domains")
    )
    canon = None
    if isinstance(domains, list):
        for domain in domains:
            if isinstance(domain, dict) and str(domain.get("id") or "") == "canon":
                canon = domain
                break
    if canon is None or str(canon.get("status") or "inconclusive") != "inconclusive":
        return {}
    info: dict[str, Any] = {
        "status": "inconclusive",
        "blocked": False,
        "reason": "canon_unverified",
        "missing": (
            [
                name
                for name in ("chapter_summaries", "current_state", "ledger", "relationships")
                if not str(context.get(name) or "").strip()
            ]
            if context is not None
            else []
        ),
        "checks": [
            item for item in canon.get("criteria", []) if item.get("status") == "inconclusive"
        ],
        "detail": (
            "评审缺少可核对的长期正典事实（章节记忆/运行态真相缺失或不足），"
            "无法确认本章是否与正典冲突。建议先对既有章节执行结算回填"
            "（settle backfill），让评审有正文事实可对。"
        ),
    }
    if info["missing"]:
        info["detail"] = (
            "审稿上下文中未提供："
            + ", ".join(info["missing"])
            + "。先核对这些资料是否适用于本章；需要历史事实时执行 settle backfill，"
            "再复核未定论的正典检查。"
        )
    else:
        info["detail"] = (
            "正典检查未给出结论，不能由此推断缺少结算或章节记忆。"
            "请查看 checks 的证据说明和 provenance.errors，"
            "修复具体数据或服务商错误后重审。"
        )
    review_v2["canon_gate"] = info
    if review_v2.get("delivery_status") == "pass":
        review_v2["delivery_status"] = "inconclusive"
        review_v2["delivery_reason"] = "canon_unverified"
    elif review_v2.get("delivery_status") == "inconclusive" and not review_v2.get("partial_review"):
        review_v2["delivery_reason"] = "canon_unverified"
    review_v2["quality_score"] = None
    from tools.review_diagnostics import add_review_diagnostics

    add_review_diagnostics(review_v2)
    return info


def _load_config(project_root: Path) -> dict[str, Any]:
    path = project_root / "novel_config.yaml"
    if not path.exists():
        return {}
    data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    return data if isinstance(data, dict) else {}


def _generation_temperature(args: dict[str, Any]) -> float:
    value = args.get("temperature")
    return float(0.7 if value is None or value == "" else value)


def _chapter_number(chapter_id: Any) -> int:
    text = str(chapter_id or "").strip()
    if not text:
        return 0
    try:
        return int(text.rsplit("_", 1)[-1])
    except ValueError:
        return 0


def _chapter_path(project_root: Path, novel_id: str, chapter_id: str) -> Path:
    config = _load_config(project_root)
    arc_id = str(config.get("current_arc") or "arc_001")
    return (
        project_root
        / "data"
        / "novels"
        / novel_id
        / "data"
        / "manuscript"
        / arc_id
        / f"{chapter_id}.md"
    )


def _load_chapter(project_root: Path, novel_id: str, chapter_id: str) -> str | None:
    expected = _chapter_path(project_root, novel_id, chapter_id)
    if expected.is_file():
        return expected.read_bytes().decode("utf-8")
    root = project_root / "data" / "novels" / novel_id / "data" / "manuscript"
    for pattern in (f"**/{chapter_id}.md", f"**/{chapter_id}_*.md"):
        matches = sorted(root.glob(pattern))
        if matches:
            return matches[0].read_bytes().decode("utf-8")
    return None


def _atomic_write(path: Path, content: bytes) -> None:
    """Write bytes atomically, cleaning up the temporary file on any failure.

    Kept separate from `file_ops.atomic_write` because chapter content is bytes
    (an exact manuscript round-trip), but it now has the same finally-block
    guarantee: a failed replace cannot leak a hidden temp file.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as handle:
            temporary = handle.name
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        Path(temporary).replace(path)
    finally:
        if temporary and os.path.exists(temporary):
            os.unlink(temporary)


def _save_chapter(
    project_root: Path,
    novel_id: str,
    chapter_id: str,
    title: str,
    content: str,
) -> Path:
    path = _chapter_path(project_root, novel_id, chapter_id)
    if not re.match(
        r"^(?:第\s*[\d零〇一二三四五六七八九十百千两]+\s*章|Chapter\s+\w+)", title, re.I
    ):
        title = f"第{_chapter_number(chapter_id)}章 {title}"
    _atomic_write(path, f"# {title}\n\n{content}".encode())
    from tools.writing_assets import WritingAssets

    assets = WritingAssets(project_root, novel_id)
    diagnostic = assets.inspect_chapter(chapter_id)
    _atomic_write(assets.root / "data" / "writing_diagnostics" / f"{chapter_id}.json",
                  json.dumps(diagnostic, ensure_ascii=False, indent=2).encode())
    return path


def load_chapter(
    project_root: Path,
    novel_id: str,
    chapter_id: str,
) -> str | None:
    """Load a committed chapter from the canonical manuscript layout."""
    return _load_chapter(Path(project_root).resolve(), novel_id, chapter_id)


def save_chapter(
    project_root: Path,
    novel_id: str,
    chapter_id: str,
    title: str,
    content: str,
) -> Path:
    """Atomically save and register a chapter for fact reconciliation."""
    root = Path(project_root).resolve()
    previous = _load_chapter(root, novel_id, chapter_id)
    path = _save_chapter(root, novel_id, chapter_id, title, content)
    from tools.manuscript_acceptance import ManuscriptAcceptanceService

    ManuscriptAcceptanceService(root, novel_id).start_acceptance(
        chapter_id,
        source="agent",
        expected_previous_revision=(
            ManuscriptAcceptanceService.fingerprint(previous) if previous is not None else ""
        ),
    )
    return path


def _restore(path: Path, previous: bytes | None) -> None:
    if previous is None:
        path.unlink(missing_ok=True)
    else:
        _atomic_write(path, previous)


def _style_profile(
    documents: Any,
    max_chars: int,
    *,
    include_fingerprint: bool = True,
) -> str:
    if not isinstance(documents, dict):
        return ""
    labels = (
        ("summary", "风格摘要", 600),
        ("prompt_section", "风格指南", 800),
        ("work.manifest", "风格合成清单", 1200),
        ("work.composed", "作品合成风格", 1200),
        ("work.scoped", "当前范围风格覆盖", 900),
        ("work.fingerprint", "作品风格指纹", 800),
        ("craft.dialogue_craft", "对话技法", 700),
        ("craft.scene_craft", "场景技法", 700),
        ("craft.rhythm_craft", "节奏技法", 700),
        ("craft.humanization", "去模板化约束", 700),
        ("craft.ai_patterns", "AI痕迹规避", 700),
        ("source.summary", "提取风格摘要", 700),
        ("source.voice", "提取叙述声音", 700),
        ("source.language", "提取语言习惯", 700),
        ("source.rhythm", "提取节奏", 700),
        ("source.dialogue", "提取对话", 700),
        ("source.consistency", "提取一致性", 700),
    )
    parts: list[str] = []
    used: set[str] = set()
    for key, label, limit in labels:
        if key == "work.fingerprint" and not include_fingerprint:
            used.add(key)
            continue
        raw = documents.get(key, "")
        value = render_style_manifest_summary(raw) if key == "work.manifest" else str(raw).strip()
        if value:
            used.add(key)
            parts.append(f"## {label}\n{value}")
    for key in sorted(documents):
        value = str(documents.get(key) or "").strip()
        if key not in used and value:
            parts.append(f"## {key}\n{value}")
    return "\n\n".join(parts)[:max_chars]


def _packet_payload(packet: Any) -> dict[str, Any]:
    if isinstance(packet, dict):
        payload = dict(packet)
    elif is_dataclass(packet):
        payload = asdict(cast(Any, packet))
    else:
        payload = {
            key: getattr(packet, key)
            for key in (
                "author_intent",
                "creative_focus",
                "core_documents",
                "story_background",
                "historical_arc_summaries",
                "current_arc_sections",
                "previous_chapter_content",
                "style_documents",
                "character_documents",
                "setting_documents",
                "concept_documents",
                "continuity_documents",
                "prompt_sections",
                "foundation",
                "target_words",
            )
            if getattr(packet, key, None) not in (None, "")
        }
    if hasattr(packet, "to_markdown"):
        payload["outline"] = str(packet.to_markdown())
    return payload


def _render_outline(sections: Any) -> str:
    if not isinstance(sections, dict):
        return ""
    parts = []
    for key in ("大纲窗口", "当前章节", "戏剧位置", "本章目标", "上文"):
        value = str(sections.get(key) or "").strip()
        if value:
            parts.append(f"## {key}\n{value}")
    return "\n\n".join(parts)


def _characters(documents: Any) -> list[dict[str, str]]:
    if isinstance(documents, dict):
        return [
            {"name": str(name), "description": str(content)}
            for name, content in documents.items()
            if str(content).strip()
        ]
    if not isinstance(documents, list):
        return []
    characters: list[dict[str, str]] = []
    for index, content in enumerate(documents, start=1):
        text = str(content or "").strip()
        if not text:
            continue
        heading = next(
            (
                line.lstrip("#").strip()
                for line in text.splitlines()
                if line.strip().startswith("#")
            ),
            f"角色{index}",
        )
        characters.append({"name": heading, "description": text})
    return characters


def _context_characters(context: Any) -> list[dict[str, str]]:
    characters: list[dict[str, str]] = []
    for index, item in enumerate(getattr(context, "active_characters", []) or [], start=1):
        name = str(
            getattr(item, "name", "") or getattr(item, "character_id", "") or f"角色{index}"
        ).strip()
        if hasattr(item, "to_context_text"):
            description = str(item.to_context_text()).strip()
        elif isinstance(item, dict):
            description = str(item.get("description") or item).strip()
            name = str(item.get("name") or name).strip()
        else:
            description = str(item or "").strip()
        if description:
            characters.append({"name": name, "description": description})
    return characters


def _render_current_chapter(context: Any) -> str:
    """Render the parser-backed current chapter instead of a whole agent packet."""
    chapter = getattr(context, "current_chapter", None)
    if chapter is None:
        return ""
    parts: list[str] = []
    title = str(getattr(chapter, "title", "") or "").strip()
    if title:
        parts.append(f"# {title}")
    for label, attribute in (
        ("戏剧位置", "dramatic_position"),
        ("内容焦点", "content_focus"),
        ("情感弧线", "emotional_arc"),
    ):
        value = str(getattr(chapter, attribute, "") or "").strip()
        if value:
            parts.append(f"{label}: {value}")
    for label, attribute in (
        ("本章目标", "goals"),
        ("章内节拍", "beats"),
        ("章末悬念", "hooks"),
    ):
        values = getattr(chapter, attribute, []) or []
        normalized = [str(item).strip() for item in values if str(item).strip()]
        if normalized:
            parts.append(f"{label}:\n" + "\n".join(f"- {item}" for item in normalized))
    summary = str(getattr(chapter, "summary", "") or "").strip()
    if summary:
        parts.append("章节摘要:\n" + summary)
    extras = getattr(chapter, "extra_metadata", {})
    if extras:
        parts.append(
            "章节扩展信息:\n" + "\n".join(f"{key}: {value}" for key, value in extras.items())
        )
    return "\n\n".join(parts)


def _render_arc_summaries(items: Any) -> str:
    """Render historical arc summaries from packet items (dataclasses or dicts)."""
    if not isinstance(items, list):
        return ""
    blocks: list[str] = []
    for item in items:
        if isinstance(item, dict):
            arc_id = str(item.get("arc_id") or "").strip()
            title = str(item.get("title") or arc_id).strip()
            summary = str(item.get("summary") or "").strip()
        else:
            arc_id = str(getattr(item, "arc_id", "") or "").strip()
            title = str(getattr(item, "title", "") or arc_id).strip()
            summary = str(getattr(item, "summary", "") or "").strip()
        if not summary:
            continue
        heading = f"### {title} ({arc_id})" if arc_id and arc_id not in title else f"### {title}"
        blocks.append(f"{heading}\n{summary}")
    return "\n\n".join(blocks)


def _render_section_summaries(items: Any) -> str:
    """Render current-arc section summaries from packet items (dataclasses or dicts)."""
    if not isinstance(items, list):
        return ""
    blocks: list[str] = []
    for item in items:
        if isinstance(item, dict):
            sec_id = str(item.get("section_id") or "").strip()
            title = str(item.get("title") or sec_id).strip()
            summary = str(item.get("summary") or "").strip()
        else:
            sec_id = str(getattr(item, "section_id", "") or "").strip()
            title = str(getattr(item, "title", "") or sec_id).strip()
            summary = str(getattr(item, "summary", "") or "").strip()
        if not summary:
            continue
        heading = f"### {title} ({sec_id})" if sec_id and sec_id not in title else f"### {title}"
        blocks.append(f"{heading}\n{summary}")
    return "\n\n".join(blocks)


def _render_extra_setting_sections(settings: Any) -> list[tuple[str, str]]:
    """Return labeled setting sections beyond rules/terminology/timeline (progression, entities, etc.)."""
    if not isinstance(settings, dict):
        return []
    handled = {"world.rules", "world_rules", "world.terminology", "world.timeline"}
    sections: list[tuple[str, str]] = []
    for key in sorted(settings):
        if key in handled:
            continue
        text = str(settings.get(key) or "").strip()
        if not text:
            continue
        if key.startswith("progression."):
            label = f"进阶体系（{key.removeprefix('progression.')}）"
        elif key.startswith("entity."):
            label = f"相关设定实体（{key.removeprefix('entity.')}）"
        else:
            label = f"设定资料（{key}）"
        sections.append((label, text))
    return sections


def _render_all_setting_rules(settings: Any) -> str:
    """Render all setting documents (world rules, terminology, timeline, progression, entities)."""
    if not isinstance(settings, dict):
        return ""
    ordered: list[tuple[str, Any]] = [
        ("设定规则", settings.get("world.rules") or settings.get("world_rules")),
        ("术语表", settings.get("world.terminology")),
        ("年代时间线", settings.get("world.timeline")),
        *_render_extra_setting_sections(settings),
    ]
    parts: list[str] = []
    for label, value in ordered:
        text = str(value or "").strip()
        if text:
            parts.append(f"## {label}\n{text}")
    return "\n\n".join(parts)


def build_writer_payload(
    *,
    context: Any,
    truth: Any,
    packet: dict[str, Any],
    guidance: str,
    target_words: int,
    project_root: Path | None = None,
) -> dict[str, Any]:
    current_chapter = getattr(context, "current_chapter", None)
    payload: dict[str, Any] = {
        "target_words": target_words or getattr(context, "target_words", 0),
        "author_intent": getattr(context, "author_intent", ""),
        "creative_focus": getattr(context, "creative_focus", ""),
        "chapter_goals": getattr(context, "chapter_goals", []),
        "chapter_promise": getattr(current_chapter, "promise", "") if current_chapter else "",
        "chapter_payoffs": getattr(current_chapter, "payoff_of", []) if current_chapter else [],
        "chapter_functions": getattr(current_chapter, "function", []) if current_chapter else [],
        "chapter_beats": getattr(current_chapter, "beats", []) if current_chapter else [],
        "chapter_hooks": getattr(current_chapter, "hooks", []) if current_chapter else [],
        "emotion_arc": getattr(context, "emotion_arc", ""),
        "dramatic_context": getattr(context, "dramatic_context", {}),
        "character_states": getattr(context, "character_states", ""),
        "current_state": getattr(context, "current_state", ""),
        "foreshadowing_summary": getattr(context, "foreshadowing_summary", ""),
        "ledger": getattr(context, "ledger", ""),
        "relationships": getattr(context, "relationships", "")
        or getattr(truth, "relationships", ""),
        "recent_chapters": getattr(context, "recent_text", ""),
        "semantic_references": getattr(context, "semantic_references", ""),
        "chapter_summaries": getattr(context, "chapter_summaries", ""),
        "active_characters": _context_characters(context),
    }
    scene_context = getattr(context, "scene_context", {})
    if isinstance(scene_context, dict) and scene_context.get("status") == "current":
        payload["scene_context"] = scene_context
    chapter_outline = _render_current_chapter(context)
    if chapter_outline:
        payload["outline"] = chapter_outline
    if packet:
        sections = packet.get("prompt_sections", {})
        legacy_concepts = packet.get("concept_documents", {})
        settings = packet.get("setting_documents") or legacy_concepts
        continuity = packet.get("continuity_documents") or {}
        core_documents = packet.get("core_documents", {})
        styles = packet.get("style_documents", {})
        if not isinstance(sections, dict):
            sections = {}
        if not isinstance(settings, dict):
            settings = {}
        if not isinstance(continuity, dict):
            continuity = {}
        continuity = {
            **{
                key: legacy_concepts.get(key) or packet.get(key)
                for key in (
                    "current_state",
                    "ledger",
                    "relationships",
                    "character_states",
                    "foreshadowing_summary",
                    "pending_hooks",
                )
                if isinstance(legacy_concepts, dict)
                and (legacy_concepts.get(key) or packet.get(key))
            },
            **continuity,
        }
        if not isinstance(core_documents, dict):
            core_documents = {}
        payload["author_intent"] = str(
            packet.get("author_intent") or sections.get("作者意图") or payload["author_intent"]
        )
        payload["creative_focus"] = str(
            packet.get("creative_focus")
            or sections.get("创作罗盘（当前最高优先级）")
            or payload["creative_focus"]
        )
        payload["chapter_summaries"] = str(
            sections.get("历史章节记忆") or payload["chapter_summaries"]
        )
        historical_arcs = _render_arc_summaries(packet.get("historical_arc_summaries"))
        if historical_arcs:
            payload["historical_arc_summaries"] = historical_arcs
        current_sections = _render_section_summaries(packet.get("current_arc_sections"))
        if current_sections:
            payload["current_arc_sections"] = current_sections
        if not payload.get("outline"):
            outline = _render_outline(sections) or str(packet.get("outline") or "").strip()
            if outline:
                payload["outline"] = outline
        compression_meta = packet.get("compression") if isinstance(packet.get("compression"), dict) else {}
        window_tokens = int(compression_meta.get("context_window_tokens") or 0)
        if window_tokens >= 96_000:
            style_limit = 8000
        elif window_tokens >= 48_000:
            style_limit = 6000
        else:
            style_limit = 4000
        budgeted_style = (compression_meta.get("budgets") or {}).get("style") if isinstance(compression_meta.get("budgets"), dict) else None
        if isinstance(budgeted_style, int) and budgeted_style > 0:
            style_limit = min(style_limit, max(4000, budgeted_style))
        style = _style_profile(styles, style_limit, include_fingerprint=False)
        if style:
            payload["style_profile"] = style
            payload["style_profile_truncated"] = len(
                _style_profile(styles, 10_000_000, include_fingerprint=False)
            ) > len(style)
        active = _characters(packet.get("character_documents", {}))
        if active:
            packet_by_name = {item["name"]: item for item in active}
            merged_characters = [
                packet_by_name.pop(item["name"], item)
                for item in payload.get("active_characters", [])
            ]
            merged_characters.extend(packet_by_name.values())
            payload["active_characters"] = merged_characters
        for key in ("current_state", "ledger", "relationships"):
            payload[key] = str(continuity.get(key) or payload.get(key) or "")
        payload["character_states"] = str(
            continuity.get("character_states") or payload.get("character_states") or ""
        )
        payload["foreshadowing_summary"] = str(
            continuity.get("foreshadowing_summary")
            or continuity.get("pending_hooks")
            or payload["foreshadowing_summary"]
        )
        payload["recent_chapters"] = str(packet.get("previous_chapter_content") or "")
        extra = []
        for label, value in (
            (
                "故事背景",
                core_documents.get("background") or packet.get("story_background"),
            ),
            (
                "基础设定",
                core_documents.get("foundation") or packet.get("foundation"),
            ),
            ("设定规则", settings.get("world.rules") or settings.get("world_rules")),
            ("术语表", settings.get("world.terminology")),
            ("年代时间线", settings.get("world.timeline")),
            *_render_extra_setting_sections(settings),
            ("额外要求", guidance),
        ):
            text = str(value or "").strip()
            if text:
                extra.append(f"## {label}\n{text}")
        if extra:
            payload["external_context"] = "\n\n".join(extra)
    elif guidance:
        payload["external_context"] = guidance

    # Enrich writer payload with zero-LLM scene social subgraph, active cast
    # dialogue voice anchors, and recent anti-repetition/rhythm guardrails.
    resolved_novel_id = str(
        getattr(context, "novel_id", "") or (packet.get("novel_id") if isinstance(packet, dict) else "") or ""
    ).strip()
    resolved_chapter_id = str(
        getattr(context, "chapter_id", "") or (packet.get("chapter_id") if isinstance(packet, dict) else "") or ""
    ).strip()
    if project_root is not None and resolved_novel_id:
        cast_names = [
            str(item.get("name") or "").strip()
            for item in (payload.get("active_characters") or [])
            if isinstance(item, dict) and str(item.get("name") or "").strip()
        ]
        try:
            from tools.story_pulse import (
                analyze_anti_repetition,
                build_scene_relationship_graph,
                extract_cast_voice_anchors,
            )

            scene_rels = build_scene_relationship_graph(
                project_root, resolved_novel_id, cast_names
            )
            if scene_rels:
                payload["scene_relationships"] = scene_rels
            if resolved_chapter_id and cast_names:
                voice_anchors = extract_cast_voice_anchors(
                    project_root, resolved_novel_id, resolved_chapter_id, cast_names
                )
                if voice_anchors:
                    payload["character_voice_anchors"] = voice_anchors
            if resolved_chapter_id:
                anti_rep = analyze_anti_repetition(
                    project_root, resolved_novel_id, resolved_chapter_id
                )
                guard = str(anti_rep.get("writer_guard") or "").strip()
                if guard:
                    payload["anti_repetition_guard"] = guard
        except Exception:
            pass

    return cast(
        dict[str, Any],
        normalize_context_payload(payload, include_aliases=False),
    )


def build_review_payload(
    packet: dict[str, Any],
    *,
    context: Any | None = None,
) -> dict[str, Any]:
    continuity = packet.get("continuity_documents") or packet.get("concept_documents", {})
    sections = packet.get("prompt_sections", {})
    if not isinstance(continuity, dict):
        continuity = {}
    if not isinstance(sections, dict):
        sections = {}
    characters = packet.get("character_documents", {})
    character_text = (
        "\n\n".join(str(item) for item in characters.values())
        if isinstance(characters, dict)
        else ""
    )
    outline = _render_current_chapter(context) if context is not None else ""
    if not outline:
        outline = _render_outline(sections)
    if not outline:
        section_items = packet.get("current_arc_sections")
        if isinstance(section_items, list):
            outline_parts = []
            for item in section_items:
                if not isinstance(item, dict):
                    continue
                title = str(item.get("title") or item.get("section_id") or "").strip()
                summary = str(item.get("summary") or "").strip()
                if title or summary:
                    outline_parts.append(f"## {title}\n{summary}".strip())
            outline = "\n\n".join(outline_parts)
    if not outline:
        outline = str(packet.get("outline") or "").strip()
    payload: dict[str, Any] = {
        "target_words": int(
            (getattr(context, "target_words", 0) if context is not None else 0)
            or packet.get("target_words")
            or 0
        ),
        "character_profiles": character_text,
        "current_state": str(continuity.get("current_state") or packet.get("current_state") or ""),
        "relationships": str(continuity.get("relationships") or packet.get("relationships") or ""),
        "author_intent": str(packet.get("author_intent") or sections.get("作者意图") or ""),
        "creative_focus": str(
            packet.get("creative_focus") or sections.get("创作罗盘（当前最高优先级）") or ""
        ),
    }
    if context is not None:
        payload.update(
            {
                "author_intent": getattr(context, "author_intent", "") or payload["author_intent"],
                "creative_focus": getattr(context, "creative_focus", "")
                or payload["creative_focus"],
                "chapter_goals": getattr(context, "chapter_goals", []),
                "chapter_beats": getattr(getattr(context, "current_chapter", None), "beats", []),
                "chapter_hooks": getattr(getattr(context, "current_chapter", None), "hooks", []),
                "emotion_arc": getattr(context, "emotion_arc", ""),
                "foreshadowing_summary": getattr(context, "foreshadowing_summary", ""),
                "ledger": getattr(context, "ledger", ""),
                "relationships": getattr(context, "relationships", "") or payload["relationships"],
                "current_state": getattr(context, "current_state", "") or payload["current_state"],
                "chapter_summaries": getattr(context, "chapter_summaries", ""),
            }
        )
    if outline:
        payload["outline"] = outline
    historical_arcs = _render_arc_summaries(packet.get("historical_arc_summaries"))
    if historical_arcs:
        payload["historical_arc_summaries"] = historical_arcs
    current_sections = _render_section_summaries(packet.get("current_arc_sections"))
    if current_sections:
        payload["current_arc_sections"] = current_sections
    setting_rules = _render_all_setting_rules(
        packet.get("setting_documents") or packet.get("concept_documents")
    )
    if setting_rules:
        payload["setting_rules"] = setting_rules
    character_states = str(
        continuity.get("character_states")
        or (getattr(context, "character_states", "") if context is not None else "")
        or ""
    ).strip()
    if character_states:
        payload["character_states"] = character_states
    style = _style_profile(packet.get("style_documents", {}), 2500)
    if style:
        payload["style_profile"] = style
    previous = str(packet.get("previous_chapter_content") or "").strip()
    if previous:
        payload["recent_chapters"] = previous
    return {key: value for key, value in payload.items() if value}


def _collect_truth_updates(state_updates: Any) -> dict[str, str]:
    if not isinstance(state_updates, dict):
        return {}
    aliases = {
        "current_state": "current_state",
        "particle_ledger": "ledger",
        "ledger": "ledger",
        "character_matrix": "relationships",
        "relationships": "relationships",
    }
    return {
        aliases[key]: value
        for key, value in state_updates.items()
        if key in aliases and isinstance(value, str) and value.strip()
    }


def _sync_book_state(
    project_root: Path,
    novel_id: str,
    chapter_id: str,
    review_passed: bool | None,
) -> None:
    from tools.agent.book_state import BookStage, BookStateStore

    store = BookStateStore(project_root, novel_id)
    state = store.load_or_create()
    if _chapter_number(chapter_id) >= _chapter_number(state.current_chapter):
        state.current_chapter = chapter_id
    if review_passed is None:
        state.stage = BookStage.REVIEW_AND_REVISE
        state.blocking_reason = "review_not_run"
        state.last_agent_action = "write_pending_review"
    elif review_passed:
        state.stage = BookStage.CHAPTER_PREFLIGHT
        state.blocking_reason = ""
        state.last_agent_action = "review_review_passed"
    else:
        state.stage = BookStage.REVIEW_AND_REVISE
        state.blocking_reason = "review_revision_requested"
        state.last_agent_action = "review_review_failed"
    store.save(state)


class _TaskCancellationRequested(RuntimeError):
    pass


def _model_cancellation_scope(args):
    from contextlib import nullcontext

    from tools.llm.cancellation import model_cancellation

    check = args.get("_cancel_requested")
    return model_cancellation(check) if callable(check) else nullcontext()


def _stage_usage(usage, stage):
    from tools.agent.writer import WriterAgent

    return WriterAgent.usage_for_stage(dict(usage or {}), stage)


def _writer_failure_usage(writer, error):
    summary = getattr(writer, "usage_summary", None)
    return summary() if callable(summary) else getattr(error, "usage", {})


def _task_phase(args: dict[str, Any], phase: str, note: str = "") -> None:
    callback = args.get("_task_phase")
    if callable(callback):
        callback(phase, note)


def _task_stage(args: dict[str, Any], stage: str, run_id: str = "") -> None:
    lock = args.get("_project_write_lock")
    if lock is not None:
        lock.heartbeat(stage)
    callback = args.get("_task_stage")
    if callable(callback):
        callback(stage, run_id)


def _raise_if_task_cancelled(args: dict[str, Any], *, partial_content: str = "") -> None:
    callback = args.get("_cancel_requested")
    if callable(callback) and callback():
        error = _TaskCancellationRequested("任务已取消，模型结果未提交")
        error.partial_content = partial_content
        raise error


def _preserve_failed_draft(
    project_root: Path,
    novel_id: str,
    chapter_id: str,
    store: Any,
    manifest: Any,
    *,
    partial_content: str = "",
    usage: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if manifest is None:
        return {"run_id_v2": "", "draft_artifact": "", "draft_path": "", "uncommitted": False}
    recovery = store.root / "artifacts" / manifest.run_id / "uncommitted.md"
    if partial_content:
        _atomic_write(recovery, partial_content.encode("utf-8"))
    if usage:
        _atomic_write(
            recovery.with_suffix(".usage.json"),
            json.dumps(usage, ensure_ascii=False).encode("utf-8"),
        )
    draft = manifest.stages["draft"]
    if draft.status == "completed" and not recovery.exists():
        saved = store.read_artifact(draft.artifact)
        _atomic_write(recovery, f"# {saved['title']}\n\n{saved['content']}".encode("utf-8"))
    available = recovery.is_file()
    if available:
        _atomic_write(
            _chapter_path(project_root, novel_id, chapter_id).with_suffix(".uncommitted.json"),
            json.dumps(
                {"status": "uncommitted", "run_id_v2": manifest.run_id, "draft_path": str(recovery)}
            ).encode("utf-8"),
        )
    return {
        "run_id_v2": manifest.run_id,
        "draft_artifact": draft.artifact,
        "draft_path": str(recovery) if available else "",
        "uncommitted": available,
    }


def _load_resumable_writer_result(store: Any, manifest: Any) -> SimpleNamespace:
    draft_stage = manifest.stages["draft"]
    fact_stage = manifest.stages["fact_extract"]
    if draft_stage.status != "completed" or fact_stage.status != "completed":
        from tools.chapter_run_v2 import ChapterRunV2Error

        raise ChapterRunV2Error(
            "仅能从已完成 draft 与 fact_extract 的运行恢复",
            code="RUN_NOT_RESUMABLE",
        )
    draft = store.read_artifact(draft_stage.artifact)
    facts = store.read_artifact(fact_stage.artifact)
    if not isinstance(draft, dict) or not isinstance(facts, dict):
        from tools.chapter_run_v2 import ChapterRunV2Error

        raise ChapterRunV2Error("恢复 artifact 结构无效", code="INVALID_ARTIFACT")
    return SimpleNamespace(
        title=str(draft.get("title") or ""),
        content=str(draft.get("content") or ""),
        word_count=int(draft.get("word_count") or 0),
        state_updates=dict(facts.get("legacy_updates") or {}),
        state_delta=dict(facts.get("state_delta") or {}),
        chapter_summary=str(draft.get("chapter_summary") or ""),
        observations=str(draft.get("observations") or ""),
        token_usage=dict(draft.get("token_usage") or {}),
        model=str(draft.get("model") or ""),
        provider=str(draft.get("provider") or ""),
        finish_reason=str(draft.get("finish_reason") or ""),
        length_out_of_range=bool(draft.get("length_out_of_range")),
        length_warning=str(draft.get("length_warning") or ""),
    )


def execute_write_chapter(project_root: Path, args: dict[str, Any]) -> dict[str, Any]:
    from tools.agent import AgentContext, WriterAgent
    from tools.chapter_memory import ChapterMemoryStore
    from tools.chapter_run_store import ChapterRunStore
    from tools.chapter_run_v2 import ChapterRunV2Store
    from tools.context_builder import ContextBuilder
    from tools.llm import LLMClient, LLMConfig
    from tools.project_lock import ProjectBusyError, ProjectWriteLock
    from tools.truth_manager import TruthFilesManager
    from tools.workflow_scheduler import WorkflowScheduler

    project_root = Path(project_root).resolve()
    config = _load_config(project_root)
    if not config:
        return {"ok": False, "error": "未找到项目配置", "code": "INVALID_PROJECT"}
    novel_id = str(config.get("novel_id") or "")
    chapter_id = str(args.get("chapter_id") or "ch_001")
    from tools.manuscript_acceptance import ManuscriptAcceptanceService

    ManuscriptAcceptanceService(project_root, novel_id).require_current(chapter_id)
    packet = args.get("context_packet")
    packet = packet if isinstance(packet, dict) else {}
    target_words = int(args.get("target_words") or 0)
    scheduler = WorkflowScheduler(project_root, novel_id)
    workflow = scheduler.load_or_create(chapter_id)
    active_stage = ""
    run_store = ChapterRunStore(project_root, novel_id)
    run_manifest = None
    writer = None
    run_v2_store = ChapterRunV2Store(project_root, novel_id)
    requested_run_v2_id = str(args.get("run_id_v2") or "").strip()
    run_v2_manifest = run_v2_store.load(requested_run_v2_id) if requested_run_v2_id else None
    if requested_run_v2_id and run_v2_manifest is None:
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": "未找到指定的 Chapter Run V2",
            "code": "INVALID_CHAPTER_RUN",
        }
    if run_v2_manifest is not None and run_v2_manifest.chapter_id != chapter_id:
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": "Chapter Run V2 与待写章节不匹配",
            "code": "INVALID_CHAPTER_RUN",
        }
    if run_v2_manifest is not None and (
        run_v2_manifest.cancel_requested or run_v2_manifest.status == "cancelled"
    ):
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": "已取消的 Chapter Run V2 不能恢复",
            "code": "RUN_CANCELLED",
        }
    run_v2_active_stage = ""
    try:
        with ProjectWriteLock(
            project_root, novel_id, operation=f"write:{chapter_id}"
        ) as write_lock:
            args["_project_write_lock"] = write_lock
            _task_phase(args, "reading", "读取章节上下文")
            _raise_if_task_cancelled(args)
            active_stage = "context_assembly"
            scheduler.start_stage(workflow, active_stage)
            context = ContextBuilder(project_root, novel_id).build_generation_context(chapter_id)
            truth_manager = TruthFilesManager(project_root, novel_id)
            truth = truth_manager.load_context_truth_files(chapter_id)
            baseline_state = truth_manager.load_runtime_state()
            scheduler.complete_stage(
                workflow,
                active_stage,
                message="canonical context assembled",
                data={"chapter_id": chapter_id},
            )
            _task_phase(args, "preparing", "准备写作请求")
            _raise_if_task_cancelled(args)
            active_stage = "writing"
            scheduler.start_stage(workflow, active_stage)
            llm_config = LLMConfig.from_env()
            request_config = configure_writer_llm(llm_config)
            outline_target_words = int(getattr(context, "target_words", 0) or 0)
            effective_target_words = (
                run_v2_manifest.effective_target_words
                if run_v2_manifest is not None
                else target_words or outline_target_words or 3000
            )
            from tools.model_profiles import active_model_profile

            profile = active_model_profile() or {}
            agent_context = AgentContext(LLMClient(llm_config), llm_config.model, str(project_root))
            writer = WriterAgent(agent_context)
            writer_payload = build_writer_payload(
                context=context,
                truth=truth,
                packet=packet,
                guidance=str(args.get("guidance") or "").strip(),
                target_words=effective_target_words,
                project_root=project_root,
            )
            run_manifest = run_store.create(
                chapter_id,
                requested_target_words=target_words,
                outline_target_words=outline_target_words,
                effective_target_words=effective_target_words,
                provider=str(getattr(llm_config, "provider", "")),
                model=str(getattr(llm_config, "model", "")),
                context_payload={
                    **writer_payload,
                    "context_packet": packet,
                    "request_config": request_config,
                },
                baseline_state_revision=int(getattr(baseline_state, "revision", 0) or 0),
            )
            current_revisions = {
                "context": run_v2_store.content_revision(writer_payload),
                "outline": run_v2_store.content_revision(writer_payload.get("chapter_goals", [])),
                "runtime_state": str(getattr(baseline_state, "revision", 0) or 0),
                "prompt": "writer-creative-v1",
                "source_documents": run_v2_store.content_revision(
                    {
                        str(path.relative_to(truth_manager.novel_root)): path.read_bytes().hex()
                        for path in sorted((truth_manager.novel_root / "src").rglob("*"))
                        if path.is_file()
                    }
                ),
                "project_config": run_v2_store.content_revision(config),
            }
            partial_source = str(args.get("resume_partial_run_id") or "")
            if partial_source:
                from tools.chapter_run_v2 import ChapterRunV2Error

                original = run_v2_store.load(partial_source)
                if (
                    original is None
                    or original.chapter_id != chapter_id
                    or original.status not in {"failed", "cancelled"}
                ):
                    raise ChapterRunV2Error(
                        "Partial draft is no longer resumable", code="RUN_NOT_RESUMABLE"
                    )
                if not all(
                    original.input_revisions.get(key) == current_revisions[key]
                    for key in ("context", "source_documents", "project_config")
                ):
                    raise ChapterRunV2Error(
                        "Partial draft inputs changed; "
                        "inspect or restore the draft before continuing",
                        code="RESUME_INPUT_STALE",
                    )
                recovery_path = run_v2_store.root / "artifacts" / original.run_id / "uncommitted.md"
                if not recovery_path.is_file() or recovery_path.is_symlink():
                    raise ChapterRunV2Error("Partial draft is missing", code="RUN_NOT_RESUMABLE")
                writer_payload["_resume_draft"] = recovery_path.read_text(encoding="utf-8")
                current_revisions["resume_draft"] = run_v2_store.content_revision(
                    writer_payload["_resume_draft"]
                )
            if run_v2_manifest is None:
                run_v2_manifest = run_v2_store.create(
                    chapter_id,
                    requested_target_words=target_words,
                    effective_target_words=effective_target_words,
                    provider=str(getattr(llm_config, "provider", "")),
                    model=str(getattr(llm_config, "model", "")),
                    model_profile=str(profile.get("id") or getattr(llm_config, "model", "")),
                    input_revisions=current_revisions,
                )
                run_v2_manifest.resumed_from_run_id = partial_source
                run_v2_store.save(run_v2_manifest)
            else:
                stored_context = run_v2_store.read_artifact(
                    run_v2_manifest.stages["context"].artifact
                )
                if not isinstance(stored_context, dict):
                    raise ValueError("Chapter Run V2 context artifact 无效")
                # A different entry point may enrich the packet with optional fields
                # the original writer never consumed. Compare the original inputs;
                # source_documents independently guards changes to canonical assets.
                comparable_context = {
                    key: value for key, value in writer_payload.items() if key in stored_context
                }
                if "source_documents" not in run_v2_manifest.input_revisions:
                    current_revisions.pop("source_documents", None)
                if "project_config" not in run_v2_manifest.input_revisions:
                    current_revisions.pop("project_config", None)
                for key in ("target_words", "external_context"):
                    if key in stored_context:
                        comparable_context[key] = stored_context[key]
                    else:
                        comparable_context.pop(key, None)
                current_revisions["context"] = run_v2_store.content_revision(comparable_context)
                stale = run_v2_store.mark_stale(
                    run_v2_manifest,
                    {
                        **run_v2_manifest.input_revisions,
                        **current_revisions,
                    },
                )
                if any(stage in stale for stage in ("context", "plan", "draft", "fact_extract")):
                    from tools.chapter_run_v2 import ChapterRunV2Error

                    raise ChapterRunV2Error(
                        "运行输入已变化，不能复用旧草稿",
                        code="RESUME_INPUT_STALE",
                    )
                writer_payload = stored_context
            run_v2_active_stage = "context"
            _task_stage(args, "context", run_v2_manifest.run_id)
            if run_v2_manifest.stages["context"].status != "completed":
                run_v2_store.start_stage(
                    run_v2_manifest,
                    "context",
                    input_revisions={
                        "context": run_v2_manifest.input_revisions["context"],
                        "runtime_state": run_v2_manifest.input_revisions["runtime_state"],
                        "source_documents": current_revisions["source_documents"],
                    },
                )
                context_artifact = run_v2_store.write_artifact(
                    run_v2_manifest, "context", writer_payload
                )
                run_v2_store.complete_stage(
                    run_v2_manifest,
                    "context",
                    output=writer_payload,
                    artifact=context_artifact,
                )
            run_v2_active_stage = "plan"
            _task_stage(args, "plan", run_v2_manifest.run_id)
            if run_v2_manifest.stages["plan"].status != "completed":
                run_v2_store.start_stage(
                    run_v2_manifest,
                    "plan",
                    input_revisions={"outline": run_v2_manifest.input_revisions["outline"]},
                    prompt_version="writer-plan-v1",
                )
                run_v2_store.complete_stage(
                    run_v2_manifest,
                    "plan",
                    output={
                        "chapter_id": chapter_id,
                        "goals": writer_payload.get("chapter_goals", []),
                        "guidance": writer_payload.get("guidance", ""),
                    },
                )
            run_v2_active_stage = "draft"
            _task_stage(args, "draft", run_v2_manifest.run_id)
            if run_v2_manifest.stages["draft"].status == "completed":
                result = _load_resumable_writer_result(run_v2_store, run_v2_manifest)
            else:
                run_v2_store.start_stage(
                    run_v2_manifest,
                    "draft",
                    prompt_version="writer-creative-v1",
                    model_profile=str(profile.get("id") or getattr(llm_config, "model", "")),
                )
                agent_context.on_stage = lambda stage: _task_stage(
                    args, stage, run_v2_manifest.run_id
                )
                agent_context.on_draft = lambda draft: _preserve_failed_draft(
                    project_root,
                    novel_id,
                    chapter_id,
                    run_v2_store,
                    run_v2_manifest,
                    partial_content=f"# {draft['title']}\n\n{draft['content']}",
                    usage=draft.get("usage"),
                )
                _task_phase(args, "model", "生成章节草稿")
                with _model_cancellation_scope(args):
                    result = asyncio.run(
                        writer.write_chapter(
                            context=writer_payload,
                            chapter_number=_chapter_number(chapter_id) or 1,
                            temperature=_generation_temperature(args),
                            target_words=writer_payload.get("target_words") or None,
                        )
                    )
                _task_phase(args, "validating", "校验模型结果")
                _raise_if_task_cancelled(
                    args, partial_content=f"# {result.title}\n\n{result.content}"
                )
                run_v2_store.assert_accepts_result(run_v2_manifest)
                draft_artifact = run_v2_store.write_artifact(
                    run_v2_manifest,
                    "draft",
                    {
                        "title": result.title,
                        "content": result.content,
                        "word_count": result.word_count,
                        "chapter_summary": str(getattr(result, "chapter_summary", "") or ""),
                        "observations": str(getattr(result, "observations", "") or ""),
                        "token_usage": dict(getattr(result, "token_usage", {}) or {}),
                        "finish_reason": str(getattr(result, "finish_reason", "") or ""),
                        "model": str(getattr(result, "model", "") or ""),
                        "provider": str(getattr(result, "provider", "") or ""),
                        "length_out_of_range": bool(getattr(result, "length_out_of_range", False)),
                        "length_warning": str(getattr(result, "length_warning", "") or ""),
                        "validation_issues": [
                            asdict(issue) if is_dataclass(issue) else issue
                            for issue in (getattr(result, "validation_issues", None) or [])
                        ],
                    },
                )
                run_v2_store.complete_stage(
                    run_v2_manifest,
                    "draft",
                    output={"title": result.title, "content": result.content},
                    artifact=draft_artifact,
                    usage=_stage_usage(getattr(result, "token_usage", {}), "draft"),
                )
            _task_phase(args, "validating", "校验模型结果")
            _raise_if_task_cancelled(args)
            if not run_v2_manifest.requested_model:
                run_v2_manifest.requested_model = str(getattr(llm_config, "model", "") or "")
            if not run_v2_manifest.target_words_source:
                run_v2_manifest.target_words_source = str(
                    args.get("target_words_source") or ("explicit" if target_words else "outline")
                )
            run_v2_manifest.model = str(getattr(result, "model", "") or run_v2_manifest.model)
            run_v2_manifest.provider = str(
                getattr(result, "provider", "") or run_v2_manifest.provider
            )
            run_v2_store.save(run_v2_manifest)
            updates = _collect_truth_updates(getattr(result, "state_updates", {}))
            state_delta = getattr(result, "state_delta", {})
            known_entities = [
                str(item.get("name") or "").strip()
                for item in writer_payload.get("active_characters", [])
                if isinstance(item, dict) and str(item.get("name") or "").strip()
            ]
            run_v2_active_stage = "fact_extract"
            _task_stage(args, "fact_extract", run_v2_manifest.run_id)
            if run_v2_manifest.stages["fact_extract"].status != "completed":
                run_v2_store.start_stage(
                    run_v2_manifest,
                    "fact_extract",
                    prompt_version="runtime-delta-v1",
                )
                fact_artifact = run_v2_store.write_artifact(
                    run_v2_manifest,
                    "fact_extract",
                    {"state_delta": state_delta, "legacy_updates": updates},
                )
                run_v2_store.complete_stage(
                    run_v2_manifest,
                    "fact_extract",
                    output={"state_delta": state_delta, "legacy_updates": updates},
                    artifact=fact_artifact,
                    usage=_stage_usage(getattr(result, "token_usage", {}), "fact_extract"),
                )
            snapshot = truth_manager.create_snapshot(max(_chapter_number(chapter_id) - 1, 0))
            memory = ChapterMemoryStore(project_root, novel_id)
            draft_path = _chapter_path(project_root, novel_id, chapter_id)
            memory_path = memory.path_for(chapter_id)
            previous_draft = draft_path.read_bytes() if draft_path.is_file() else None
            previous_memory = memory_path.read_bytes() if memory_path.is_file() else None
            try:
                _task_phase(args, "committing", "原子提交章节与运行态")
                _save_chapter(project_root, novel_id, chapter_id, result.title, result.content)
                run_v2_active_stage = "settle"
                _task_stage(args, "settle", run_v2_manifest.run_id)
                run_v2_store.start_stage(
                    run_v2_manifest,
                    "settle",
                    prompt_version="runtime-delta-v1",
                )
                state_delta, state_delta_fallback = apply_runtime_delta_with_fallback(
                    truth_manager,
                    state_delta,
                    updates,
                    chapter_id=chapter_id,
                    known_entities=known_entities,
                )
                run_v2_store.complete_stage(
                    run_v2_manifest,
                    "settle",
                    output={
                        "state_delta": state_delta,
                        "fallback": state_delta_fallback,
                    },
                    usage=_stage_usage(getattr(result, "token_usage", {}), "settle"),
                )
                memory.save(
                    chapter_id=chapter_id,
                    title=result.title,
                    summary=str(getattr(result, "chapter_summary", "") or ""),
                    word_count=int(getattr(result, "word_count", 0) or 0),
                    observations=str(getattr(result, "observations", "") or ""),
                    token_usage=dict(getattr(result, "token_usage", {}) or {}),
                )
                run_v2_active_stage = "validate"
                _task_stage(args, "validate", run_v2_manifest.run_id)
                run_v2_store.start_stage(
                    run_v2_manifest,
                    "validate",
                    prompt_version="post-write-v1",
                )
                run_v2_store.complete_stage(
                    run_v2_manifest,
                    "validate",
                    output={
                        "chapter_id": chapter_id,
                        "word_count": int(getattr(result, "word_count", 0) or 0),
                        "runtime_state": int(
                            getattr(truth_manager.load_runtime_state(), "revision", 0) or 0
                        ),
                    },
                )
                run_v2_active_stage = "commit"
                _task_stage(args, "commit", run_v2_manifest.run_id)
                run_v2_store.start_stage(run_v2_manifest, "commit")
                scheduler.complete_stage(
                    workflow,
                    active_stage,
                    message="chapter committed",
                    data={"draft_path": str(draft_path)},
                )
                _sync_book_state(project_root, novel_id, chapter_id, None)
                run_store.complete_write(
                    run_manifest,
                    draft_content=result.content,
                    usage=dict(getattr(result, "token_usage", {}) or {}),
                )
                from tools.manuscript_acceptance import ManuscriptAcceptanceService

                acceptance = ManuscriptAcceptanceService(project_root, novel_id).record_precomputed(
                    chapter_id,
                    source="chapter_write",
                    expected_previous_revision=(
                        ManuscriptAcceptanceService.fingerprint(previous_draft.decode("utf-8"))
                        if previous_draft is not None
                        else ""
                    ),
                    source_run_id=run_v2_manifest.run_id,
                    fact={
                        "chapter_summary": str(getattr(result, "chapter_summary", "") or ""),
                        "observations": str(getattr(result, "observations", "") or ""),
                        "state_delta": state_delta,
                        "legacy_updates": updates,
                        "token_usage": dict(getattr(result, "token_usage", {}) or {}),
                    },
                )
                run_v2_store.complete_stage(
                    run_v2_manifest,
                    "commit",
                    output={
                        "draft_revision": run_store.text_revision(result.content),
                        "runtime_state_revision": int(
                            getattr(truth_manager.load_runtime_state(), "revision", 0) or 0
                        ),
                    },
                    artifact=str(draft_path),
                )
                active_stage = ""
                run_v2_active_stage = ""
            except Exception:
                truth_manager.restore_snapshot(snapshot)
                # Preserve generated prose independently of the transaction. An
                # existing accepted chapter is restored; a new chapter stays on
                # disk with an explicit uncommitted marker and recovery handle.
                recovery_path = (
                    run_v2_store.root / "artifacts" / run_v2_manifest.run_id / "uncommitted.md"
                )
                _atomic_write(
                    recovery_path, f"# {result.title}\n\n{result.content}".encode("utf-8")
                )
                if previous_draft is not None:
                    _restore(draft_path, previous_draft)
                _atomic_write(
                    draft_path.with_suffix(".uncommitted.json"),
                    json.dumps(
                        {
                            "status": "uncommitted",
                            "run_id_v2": run_v2_manifest.run_id,
                            "draft_path": str(recovery_path),
                        }
                    ).encode("utf-8"),
                )
                _restore(memory_path, previous_memory)
                if run_v2_manifest is not None:
                    run_v2_store.invalidate_from(
                        run_v2_manifest,
                        "settle",
                        reason="transaction_rollback",
                    )
                raise
            draft_path.with_suffix(".uncommitted.json").unlink(missing_ok=True)
            (run_v2_store.root / "artifacts" / run_v2_manifest.run_id / "uncommitted.md").unlink(
                missing_ok=True
            )
            try:
                from tools.progressive_compressor import ProgressiveCompressor

                ProgressiveCompressor(project_root, novel_id).sync_completed_units()
            except Exception as exc:
                logger.warning("Progressive compression sync skipped after write: %s", exc)
            response_payload = {
                "ok": True,
                "chapter_id": chapter_id,
                "title": result.title,
                "word_count": result.word_count,
                "draft_path": str(draft_path),
                "truth_updates": updates,
                "run_id_v2": run_v2_manifest.run_id,
                "usage": dict(getattr(result, "token_usage", {}) or {}),
                "context_summary": {
                    "compression_level": (packet.get("compression") or {}).get("level", 0),
                    "style_characters": len(str(writer_payload.get("style_profile") or "")),
                    "usage": dict(getattr(result, "token_usage", {}) or {}),
                    "model_calls": getattr(result, "model_calls", None),
                    "style_profile_truncated": writer_payload.get("style_profile_truncated", False),
                },
                "finish_reason": str(getattr(result, "finish_reason", "") or ""),
                "model_profile": run_v2_manifest.model_profile,
                "requested_model": run_v2_manifest.requested_model,
                "model_warning": "MODEL_RESOLVED_DIFFERENTLY"
                if run_v2_manifest.requested_model
                and run_v2_manifest.model != run_v2_manifest.requested_model
                else "",
                "model": run_v2_manifest.model,
                "provider": str(getattr(result, "provider", "") or ""),
                "acceptance": {
                    "operation_id": acceptance["operation_id"],
                    "status": acceptance["status"],
                    "accepted_revision": acceptance["accepted_revision"],
                },
            }
            if state_delta_fallback:
                response_payload["state_delta"] = state_delta
                response_payload["state_delta_fallback"] = state_delta_fallback
            return response_payload
    except (_TaskCancellationRequested, ModelCancelledError) as exc:
        if run_manifest is not None:
            run_store.fail(run_manifest, stage=active_stage or "write", code="TASK_CANCELLED")
        if active_stage:
            scheduler.fail_stage(workflow, active_stage, str(exc))
        if run_v2_manifest is not None:
            try:
                run_v2_store.request_cancel(run_v2_manifest, reason="write_cancelled")
                if run_v2_active_stage:
                    run_v2_store.fail_stage(
                        run_v2_manifest,
                        run_v2_active_stage,
                        code="TASK_CANCELLED",
                        message=str(exc),
                    )
                run_v2_store.finalize_cancel(run_v2_manifest)
            except Exception:
                pass
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": str(exc),
            "code": "TASK_CANCELLED",
            "run_id": run_manifest.run_id if run_manifest else "",
            **_preserve_failed_draft(
                project_root,
                novel_id,
                chapter_id,
                run_v2_store,
                run_v2_manifest,
                partial_content=str(getattr(exc, "partial_content", "") or ""),
                usage=_writer_failure_usage(writer, exc),
            ),
        }
    except ProjectBusyError as exc:
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": str(exc),
            "code": "PROJECT_BUSY",
        }
    except Exception as exc:
        code = str(getattr(exc, "code", "RUN_FAILED") or "RUN_FAILED")
        if code == "LATE_RESULT_REJECTED" and run_v2_manifest is not None:
            run_v2_store.finalize_cancel(run_v2_manifest)
            return {
                "ok": False,
                "chapter_id": chapter_id,
                "code": "TASK_CANCELLED",
                "error": str(exc),
                "run_id_v2": run_v2_manifest.run_id,
            }
        if run_manifest is not None:
            try:
                run_store.fail(run_manifest, stage=active_stage or "write", code=code)
            except Exception:
                pass
        if run_v2_manifest is not None and run_v2_active_stage:
            try:
                run_v2_store.fail_stage(
                    run_v2_manifest,
                    run_v2_active_stage,
                    code=code,
                    message=str(exc),
                )
            except Exception:
                pass
        if active_stage:
            scheduler.fail_stage(workflow, active_stage, str(exc))
        # The failure is named, not just stringified: whoever retries this
        # chapter - the loop, the agent, the author - has to be able to tell a
        # provider hiccup from an unusable answer.
        from tools.failure_diagnosis import diagnose

        diagnosis = diagnose(code, str(exc))
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": str(exc),
            "code": code,
            "diagnosis": diagnosis.as_dict(),
            "run_id": run_manifest.run_id if run_manifest else "",
            **_preserve_failed_draft(
                project_root,
                novel_id,
                chapter_id,
                run_v2_store,
                run_v2_manifest,
                partial_content=str(getattr(exc, "partial_content", "") or ""),
                usage=_writer_failure_usage(writer, exc),
            ),
        }


def execute_review_chapter(project_root: Path, args: dict[str, Any]) -> dict[str, Any]:
    from tools.agent import AgentContext, ReviewerAgent
    from tools.chapter_assembler import ChapterAssemblerV2
    from tools.chapter_run_store import ChapterRunStore
    from tools.chapter_run_v2 import ChapterRunV2Store
    from tools.context_builder import ContextBuilder
    from tools.llm import LLMClient, LLMConfig
    from tools.project_lock import ProjectBusyError, ProjectWriteLock
    from tools.review_store import ReviewStore
    from tools.truth_manager import TruthFilesManager
    from tools.workflow_scheduler import WorkflowScheduler

    project_root = Path(project_root).resolve()
    config = _load_config(project_root)
    if not config:
        return {"ok": False, "error": "未找到项目配置", "code": "INVALID_PROJECT"}
    novel_id = str(config.get("novel_id") or "")
    chapter_id = str(args.get("chapter_id") or "ch_001")
    from tools.review_rubric import resolve_review_dimensions

    try:
        dimensions = resolve_review_dimensions(
            dimensions=args.get("dimensions"),
            depth=str(args.get("depth") or "full"),
            domains=args.get("domains"),
        )
    except ValueError as exc:
        return {"ok": False, "chapter_id": chapter_id, "error": str(exc), "code": "INVALID_INPUT"}
    if dimensions is not None and (
        not isinstance(dimensions, list)
        or any(not isinstance(item, int) or item < 1 or item > 37 for item in dimensions)
    ):
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": "dimensions 必须是 1-37 的整数数组",
            "code": "INVALID_INPUT",
        }
    scheduler = WorkflowScheduler(project_root, novel_id)
    workflow = scheduler.load_or_create(chapter_id)
    run_store = ChapterRunStore(project_root, novel_id)
    run_v2_store = ChapterRunV2Store(project_root, novel_id)
    requested_run_id = str(args.get("run_id") or "").strip()
    run_manifest = (
        run_store.load(requested_run_id)
        if requested_run_id
        else run_store.latest_for_chapter(chapter_id, statuses={"written", "reviewed"})
    )
    if requested_run_id and run_manifest is None:
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": "未找到指定的章节运行记录",
            "code": "INVALID_CHAPTER_RUN",
        }
    if run_manifest is not None and run_manifest.chapter_id != chapter_id:
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": "章节运行记录与待审章节不匹配",
            "code": "INVALID_CHAPTER_RUN",
        }
    requested_run_v2_id = str(args.get("run_id_v2") or "").strip()
    run_v2_manifest = (
        run_v2_store.load(requested_run_v2_id)
        if requested_run_v2_id
        else run_v2_store.latest_reviewable_for_chapter(chapter_id)
    )
    if requested_run_v2_id and run_v2_manifest is None:
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": "未找到指定的 Chapter Run V2 记录",
            "code": "INVALID_CHAPTER_RUN",
        }
    if run_v2_manifest is not None and run_v2_manifest.chapter_id != chapter_id:
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": "Chapter Run V2 与待审章节不匹配",
            "code": "INVALID_CHAPTER_RUN",
        }
    if (
        requested_run_v2_id
        and run_v2_manifest is not None
        and (run_v2_manifest.status not in {"committed", "reviewed"})
    ):
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": "指定的 Chapter Run V2 尚未提交，不能用于审稿",
            "code": "CHAPTER_RUN_NOT_REVIEWABLE",
        }
    try:
        with ProjectWriteLock(project_root, novel_id, operation=f"review:{chapter_id}"):
            _task_phase(args, "reading", "读取章节正文")
            _raise_if_task_cancelled(args)
            content = _load_chapter(project_root, novel_id, chapter_id)
            if not content:
                return {
                    "ok": False,
                    "error": f"未找到章节: {chapter_id}",
                    "code": "NOT_FOUND",
                }
            scheduler.start_stage(workflow, "review")
            _task_phase(args, "preparing", "组装审稿上下文")
            llm_config = LLMConfig.from_env()
            reviewer = ReviewerAgent(
                AgentContext(LLMClient(llm_config), llm_config.model, str(project_root))
            )
            packet = ChapterAssemblerV2(
                project_root=project_root,
                novel_id=novel_id,
                style_id=str(config.get("style_id") or novel_id),
            ).assemble(chapter_id)
            generation_context = ContextBuilder(project_root, novel_id).build_generation_context(
                chapter_id
            )
            review_context = build_review_payload(
                _packet_payload(packet),
                context=generation_context,
            )
            review_context["chapter_id"] = chapter_id
            review_form = config.get("form") or config.get("review_form")
            if review_form:
                review_context["review_form"] = review_form
            if run_manifest is not None and run_manifest.effective_target_words > 0:
                review_context["target_words"] = run_manifest.effective_target_words
            prewrite = TruthFilesManager(project_root, novel_id).load_context_snapshot_before(
                _chapter_number(chapter_id),
                target_chapter=chapter_id,
            )
            if prewrite is not None:
                review_context["current_state"] = prewrite.current_state
                review_context["relationships"] = prewrite.relationships
                if prewrite.ledger:
                    review_context["ledger"] = prewrite.ledger
            if run_v2_manifest is not None:
                run_v2_store.start_stage(
                    run_v2_manifest,
                    "review",
                    input_revisions={
                        "chapter": run_v2_store.content_revision(content),
                        "review_context": run_v2_store.content_revision(review_context),
                    },
                    prompt_version="reviewer-v2",
                    model_profile=str(getattr(llm_config, "model", "")),
                )
            _task_phase(args, "model", "执行章节审稿")
            strict = bool(args.get("strict", False))
            with _model_cancellation_scope(args):
                result = asyncio.run(
                    reviewer.review(
                        content=content,
                        context=review_context,
                        dimensions=dimensions,
                        strict=strict,
                    )
                )
            if run_v2_manifest is not None:
                run_v2_store.assert_accepts_result(run_v2_manifest)
            issues: list[dict[str, Any]] = [
                {
                    "severity": str(getattr(issue, "severity", "warning")),
                    "review_severity": str(getattr(issue, "severity", "warning")),
                    "revision_priority": {
                        "critical": "blocker",
                        "warning": "medium",
                        "info": "low",
                    }.get(str(getattr(issue, "severity", "warning")).lower(), "medium"),
                    "category": str(getattr(issue, "category", "未知")),
                    "description": str(getattr(issue, "description", "")),
                    "suggestion": str(getattr(issue, "suggestion", "")),
                    "dimension": getattr(issue, "dimension", None),
                    "evidence": {
                        "quote": str(getattr(issue, "evidence", "")),
                        "context_before": "",
                        "context_after": "",
                    },
                }
                for issue in result.issues
            ]
            payload = {
                "ok": True,
                "chapter_id": chapter_id,
                "passed": bool(result.passed),
                "score": result.score,
                "issues": len(issues),
                "summary": str(getattr(result, "summary", "") or ""),
                "issue_details": issues,
                "run_id": run_manifest.run_id if run_manifest else "",
                "run_id_v2": run_v2_manifest.run_id if run_v2_manifest else "",
                "effective_target_words": int(review_context.get("target_words") or 0),
                "token_usage": dict(getattr(result, "token_usage", {}) or {}),
                "review_v2": dict(getattr(result, "review_v2", {}) or {}),
                "strict": strict,
                "dimensions": dimensions,
            }
            canon_gate_on = bool(args.get("canon_gate") or strict)
            canon_info = _apply_canon_gate(
                payload["review_v2"], strict=canon_gate_on, context=review_context
            )
            if canon_info:
                payload["canon_gate"] = canon_info
                payload["score"] = None
                if payload["review_v2"].get("delivery_status") != "pass":
                    payload["passed"] = False
            _task_phase(args, "validating", "整理审稿问题")
            _raise_if_task_cancelled(args)
            _task_phase(args, "committing", "保存审稿结果")
            ReviewStore(project_root, novel_id).save(chapter_id, payload)
            scheduler.complete_stage(
                workflow,
                "review",
                message="chapter reviewed",
                data={
                    "passed": bool(payload["passed"]),
                    "errors": [
                        item["description"]
                        for item in issues
                        if item["severity"].lower() == "critical"
                    ],
                    "warnings": [
                        item["description"]
                        for item in issues
                        if item["severity"].lower() != "critical"
                    ],
                },
            )
            _sync_book_state(project_root, novel_id, chapter_id, bool(payload["passed"]))
            if run_manifest is not None:
                run_store.complete_review(run_manifest, review_payload=payload)
            if run_v2_manifest is not None:
                review_artifact = run_v2_store.write_artifact(run_v2_manifest, "review", payload)
                run_v2_store.complete_stage(
                    run_v2_manifest,
                    "review",
                    output=payload,
                    artifact=review_artifact,
                )
            return payload
    except (_TaskCancellationRequested, ModelCancelledError) as exc:
        scheduler.fail_stage(workflow, "review", str(exc))
        if run_v2_manifest is not None:
            run_v2_store.request_cancel(run_v2_manifest, reason="review_cancelled")
            run_v2_store.fail_stage(
                run_v2_manifest,
                "review",
                code="TASK_CANCELLED",
                message=str(exc),
            )
            run_v2_store.finalize_cancel(run_v2_manifest)
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": str(exc),
            "code": "TASK_CANCELLED",
            **_preserve_failed_draft(
                project_root,
                novel_id,
                chapter_id,
                run_v2_store,
                run_v2_manifest,
                partial_content=str(getattr(exc, "partial_content", "") or ""),
            ),
        }
    except ProjectBusyError as exc:
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": str(exc),
            "code": "PROJECT_BUSY",
        }
    except Exception as exc:
        scheduler.fail_stage(workflow, "review", str(exc))
        code = str(getattr(exc, "code", "REVIEW_FAILED") or "REVIEW_FAILED")
        if run_v2_manifest is not None:
            try:
                run_v2_store.fail_stage(
                    run_v2_manifest,
                    "review",
                    code=code,
                    message=str(exc),
                )
            except Exception:
                pass
        # 保留真实错误码（如 MODEL_OUTPUT_TRUNCATED / MALFORMED_STRUCTURED_OUTPUT）：
        # 任务系统据此展示可恢复性与根因，而非一律 OPERATION_FAILED。
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": str(exc),
            "code": code,
            "run_id_v2": run_v2_manifest.run_id if run_v2_manifest else "",
        }


def execute_multi_agent_chapter(
    project_root: Path,
    args: dict[str, Any],
) -> dict[str, Any]:
    """Run the director/writer/reviewer chapter flow behind the same lock boundary."""
    from tools.agent import AgentContext, MultiAgentDirector
    from tools.llm import LLMClient, LLMConfig
    from tools.project_lock import ProjectBusyError, ProjectWriteLock
    from tools.review_store import ReviewStore
    from tools.workflow_scheduler import WorkflowScheduler

    project_root = Path(project_root).resolve()
    config = _load_config(project_root)
    if not config:
        return {"ok": False, "error": "未找到项目配置", "code": "INVALID_PROJECT"}
    novel_id = str(config.get("novel_id") or "")
    chapter_id = str(args.get("chapter_id") or "ch_001")
    from tools.manuscript_acceptance import ManuscriptAcceptanceService

    ManuscriptAcceptanceService(project_root, novel_id).require_current(chapter_id)
    dimensions = args.get("dimensions")
    if dimensions is not None and (
        not isinstance(dimensions, list)
        or any(not isinstance(item, int) or item < 1 or item > 37 for item in dimensions)
    ):
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": "dimensions 必须是 1-37 的整数数组",
            "code": "INVALID_INPUT",
        }
    scheduler = WorkflowScheduler(project_root, novel_id)
    workflow = scheduler.load_or_create(chapter_id)
    active_stage = ""
    try:
        with ProjectWriteLock(
            project_root,
            novel_id,
            operation=f"multi-write:{chapter_id}",
        ):
            llm_config = LLMConfig.from_env()
            director = MultiAgentDirector(
                AgentContext(LLMClient(llm_config), llm_config.model, str(project_root)),
                novel_id=novel_id,
                style_id=str(config.get("style_id") or novel_id),
            )
            active_stage = "context_assembly"
            scheduler.start_stage(workflow, active_stage)
            packet_markdown = ""
            packet_path = ""
            if bool(args.get("show_packet")):
                packet = director.assemble_packet(chapter_id)
                packet_markdown = packet.to_markdown()
                output_dir = (
                    Path(str(args["packet_output_dir"]))
                    if args.get("packet_output_dir")
                    else project_root
                    / "data"
                    / "novels"
                    / novel_id
                    / "data"
                    / "test_outputs"
                    / "multi_write"
                )
                output_dir.mkdir(parents=True, exist_ok=True)
                stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
                target = output_dir / f"{chapter_id}_packet_{stamp}.md"
                target.write_text(packet_markdown, encoding="utf-8")
                packet_path = str(target)
            scheduler.complete_stage(
                workflow,
                active_stage,
                message=(
                    "packet assembled for multi-write"
                    if packet_markdown
                    else "packet assembly delegated to multi-write director"
                ),
                data={"chapter_id": chapter_id},
            )
            active_stage = "writing"
            scheduler.start_stage(workflow, active_stage)
            director_options: dict[str, Any] = {}
            guidance = str(args.get("guidance") or "").strip()
            target_words = int(args.get("target_words") or 0)
            if guidance:
                director_options["guidance"] = guidance
            if target_words > 0:
                director_options["target_words"] = target_words
            if dimensions is not None:
                director_options["dimensions"] = dimensions
            if bool(args.get("strict", False)):
                director_options["strict"] = True
            result = asyncio.run(
                director.run(
                    chapter_id=chapter_id,
                    temperature=_generation_temperature(args),
                    run_review=not bool(args.get("no_review")),
                    settle_state=False,
                    **director_options,
                )
            )
            if not result.draft:
                raise RuntimeError("未生成草稿")
            draft_path = _save_chapter(
                project_root,
                novel_id,
                chapter_id,
                result.draft.title,
                result.draft.content,
            )
            from tools.manuscript_acceptance import ManuscriptAcceptanceService

            acceptance = ManuscriptAcceptanceService(project_root, novel_id).record_precomputed(
                chapter_id,
                source="multi_agent_write",
                expected_previous_revision="",
                fact={
                    "chapter_summary": str(getattr(result.draft, "chapter_summary", "") or ""),
                    "observations": str(getattr(result.draft, "observations", "") or ""),
                    "state_delta": dict(getattr(result.draft, "state_delta", {}) or {}),
                    "legacy_updates": dict(getattr(result.draft, "state_updates", {}) or {}),
                    "token_usage": dict(getattr(result.draft, "token_usage", {}) or {}),
                },
            )
            scheduler.complete_stage(
                workflow,
                active_stage,
                message="chapter written via multi-write",
                data={"draft_path": str(draft_path)},
            )
            active_stage = ""
            review_payload: dict[str, Any] | None = None
            if result.review:
                issues: list[dict[str, Any]] = [
                    {
                        "severity": str(getattr(issue, "severity", "warning")),
                        "review_severity": str(getattr(issue, "severity", "warning")),
                        "revision_priority": {
                            "critical": "blocker",
                            "warning": "medium",
                            "info": "low",
                        }.get(str(getattr(issue, "severity", "warning")).lower(), "medium"),
                        "category": str(getattr(issue, "category", "未知")),
                        "description": str(getattr(issue, "description", "")),
                        "suggestion": str(getattr(issue, "suggestion", "")),
                        "dimension": getattr(issue, "dimension", None),
                        "evidence": {
                            "quote": str(getattr(issue, "evidence", "")),
                            "context_before": "",
                            "context_after": "",
                        },
                    }
                    for issue in result.review.issues
                ]
                review_payload = {
                    "ok": True,
                    "chapter_id": chapter_id,
                    "passed": bool(result.review.passed),
                    "score": result.review.score,
                    "issues": len(issues),
                    "summary": str(getattr(result.review, "summary", "") or ""),
                    "issue_details": issues,
                    "review_v2": dict(getattr(result.review, "review_v2", {}) or {}),
                    "strict": bool(args.get("strict", False)),
                    "dimensions": dimensions,
                }
                canon_gate_on = bool(args.get("canon_gate") or args.get("strict", False))
                canon_info = _apply_canon_gate(review_payload["review_v2"], strict=canon_gate_on)
                if canon_info:
                    review_payload["canon_gate"] = canon_info
                    review_payload["score"] = None
                    if review_payload["review_v2"].get("delivery_status") != "pass":
                        review_payload["passed"] = False
                ReviewStore(project_root, novel_id).save(chapter_id, review_payload)
                scheduler.start_stage(workflow, "review")
                scheduler.complete_stage(
                    workflow,
                    "review",
                    message="chapter reviewed via multi-write",
                    data={
                        "passed": bool(review_payload["passed"]),
                        "errors": [
                            item["description"]
                            for item in issues
                            if item["severity"].lower() == "critical"
                        ],
                        "warnings": [
                            item["description"]
                            for item in issues
                            if item["severity"].lower() != "critical"
                        ],
                    },
                )
            _sync_book_state(
                project_root,
                novel_id,
                chapter_id,
                bool(review_payload["passed"]) if review_payload else None,
            )
            return {
                "ok": True,
                "chapter_id": chapter_id,
                "title": result.draft.title,
                "draft_path": str(draft_path),
                "review": review_payload,
                "applied_state_updates": dict(result.applied_state_updates or {}),
                "new_concepts": list(result.new_concepts or []),
                "packet_markdown": packet_markdown,
                "packet_path": packet_path,
                "acceptance": {
                    "operation_id": acceptance["operation_id"],
                    "status": acceptance["status"],
                    "accepted_revision": acceptance["accepted_revision"],
                },
            }
    except ProjectBusyError as exc:
        return {
            "ok": False,
            "chapter_id": chapter_id,
            "error": str(exc),
            "code": "PROJECT_BUSY",
        }
    except Exception as exc:
        if active_stage:
            scheduler.fail_stage(workflow, active_stage, str(exc))
        return {"ok": False, "chapter_id": chapter_id, "error": str(exc)}
