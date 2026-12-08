"""Editable publication metadata, separate from project identity and paths."""

import re

_INVALID_SEGMENT_CHARS = re.compile(r'[\\/:*?"<>|]')


def normalize_platform_category(value: object) -> str:
    """Validate and normalize an optional target publishing platform category.

    The category may be used both as metadata and as a single directory segment
    in ``<platform>/<project_dir>`` layouts, so path separators, traversal
    segments and Windows-forbidden characters are rejected.
    """
    if not isinstance(value, str):
        raise ValueError("platform 必须是文本")
    cleaned = value.strip()
    if not cleaned:
        return ""
    if len(cleaned) > 64 or any(ord(char) < 32 for char in cleaned):
        raise ValueError("平台类别不能包含控制字符，且不能超过 64 字")
    if (
        cleaned in {".", ".."}
        or ".." in cleaned
        or _INVALID_SEGMENT_CHARS.search(cleaned)
        or cleaned.endswith(".")
    ):
        raise ValueError('平台类别不能包含路径分隔符、.. 或非法文件名字符（\\ / : * ? " < > |）')
    return cleaned


def normalize_project_metadata(payload: dict) -> dict[str, str]:
    result = {}
    for key, limit in (("title", 120), ("author", 120), ("language", 35)):
        if key not in payload:
            continue
        value = payload[key]
        if not isinstance(value, str):
            raise ValueError(f"{key} 必须是文本")
        value = value.strip()
        if len(value) > limit or any(ord(char) < 32 for char in value):
            raise ValueError(f"{key} 不能包含控制字符，且不能超过 {limit} 字")
        if key == "language" and value and not re.fullmatch(r"[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*", value):
            raise ValueError("语言请使用 zh-CN、en 等语言标签")
        result[key] = value
    if "platform" in payload:
        result["platform"] = normalize_platform_category(payload["platform"])
    return result
