"""Machine-local named model profiles and operation routing."""

from __future__ import annotations

import json
import os
import re
import tempfile
import time
import urllib.error
import urllib.request
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from pathlib import Path
from threading import Lock
from typing import Any
from urllib.parse import urlparse

from tools.embedding_runtime import (
    DEFAULT_CLOUD_MODEL,
    DEFAULT_LOCAL_DIMENSION,
    DEFAULT_LOCAL_MAX_TOKENS,
    DEFAULT_LOCAL_MODEL,
    EmbeddingRuntimeError,
    normalize_embedding_provider,
)
from tools.llm.model_catalog import (
    MAX_CONTEXT_TOKENS,
    MAX_OUTPUT_TOKENS,
    model_preset_catalog,
)
from tools.studio_preferences import StudioModelSettingsStore, default_studio_preferences_dir

PROFILE_VERSION = 1
ROUTE_KEYS = (
    "goethe",
    "dante",
    "chapter_write",
    "review",
    "source_extract",
    "revision",
    "search",
    "research",
)
AUTO_SELECT_PREFIX = "auto:"
_AUTO_SELECT_STRATEGIES = {"cheapest", "popular"}
_AUTO_SELECT_CACHE_TTL_SECONDS = 3600.0
_AUTO_SELECT_MIN_CONTEXT_TOKENS = 32000
_AUTO_SELECT_MIN_MAX_COMPLETION_TOKENS = 4096
_AUTO_SELECT_EXCLUDED_MARKERS = (":free", ":batch")
PROFILE_FIELDS = (
    "id",
    "label",
    "provider",
    "base_url",
    "model",
    "api_format",
    "auth_source",
    "workspace_id",
    "context_tokens",
    "max_output_tokens",
    "temperature",
    "timeout_seconds",
    "thinking_modes",
    "credential_ref",
    "credential_updated_at",
    "search_mode",
)

_ACTIVE_PROFILE: ContextVar[dict[str, Any] | None] = ContextVar(
    "openwrite_active_model_profile",
    default=None,
)
_ACTIVE_SEARCH_PROFILE: ContextVar[dict[str, Any] | None] = ContextVar(
    "openwrite_active_search_model_profile",
    default=None,
)
_ACTIVE_PROFILE_STORE: ContextVar[ModelProfileStore | None] = ContextVar(
    "openwrite_active_model_profile_store",
    default=None,
)


class ModelProfileError(RuntimeError):
    def __init__(self, message: str, *, code: str = "MODEL_PROFILE_FAILED"):
        super().__init__(message)
        self.code = code


class ModelProfileStore:
    """Persist profile metadata and credentials outside every project."""

    def __init__(self, directory: Path | None = None):
        self.directory = (directory or default_studio_preferences_dir()).resolve()
        self.profiles_path = self.directory / "model-profiles.json"
        self.credentials_path = self.directory / ".model-credentials.json"
        self.legacy = StudioModelSettingsStore(self.directory)
        self._session_credentials: dict[str, str] = {}
        self._mutation_lock = Lock()

    @staticmethod
    def _default_embedding_profile() -> dict[str, Any]:
        return {
            "id": "default-embedding",
            "label": "本地向量模型（默认）",
            "provider": "local",
            "base_url": "",
            "model": DEFAULT_LOCAL_MODEL,
            "dimension": DEFAULT_LOCAL_DIMENSION,
            "max_tokens": DEFAULT_LOCAL_MAX_TOKENS,
            "credential_ref": "embedding_key_default-embedding",
        }

    def load(self) -> dict[str, Any]:
        payload = self._read_json(self.profiles_path)
        if payload:
            profiles = payload.get("profiles")
            routes = payload.get("routes")
            embedding_profiles = [
                self._embedding_metadata(item)
                for item in payload.get("embedding_profiles", [])
                if isinstance(item, dict)
            ]
            active_embedding_profile_id = str(
                payload.get("active_embedding_profile_id") or ""
            )
            if not embedding_profiles:
                default_embedding = self._embedding_metadata(
                    self._default_embedding_profile()
                )
                embedding_profiles = [default_embedding]
                active_embedding_profile_id = default_embedding["id"]
            elif (
                not active_embedding_profile_id
                or active_embedding_profile_id
                not in {item["id"] for item in embedding_profiles}
            ):
                active_embedding_profile_id = embedding_profiles[0]["id"]
            return {
                "version": PROFILE_VERSION,
                "default_profile_id": str(payload.get("default_profile_id") or "default"),
                "profiles": [
                    self._profile_metadata(item) for item in profiles if isinstance(item, dict)
                ]
                if isinstance(profiles, list)
                else [],
                "routes": self._routes(routes),
                "embedding_profiles": embedding_profiles,
                "active_embedding_profile_id": active_embedding_profile_id,
            }
        legacy = self.legacy.load_settings()
        if (
            not legacy
            and not os.environ.get("LLM_MODEL", "").strip()
            and not os.environ.get("LLM_API_KEY", "").strip()
        ):
            default_embedding = self._embedding_metadata(self._default_embedding_profile())
            return {
                "version": PROFILE_VERSION,
                "default_profile_id": "default",
                "profiles": [],
                "routes": {},
                "embedding_profiles": [default_embedding],
                "active_embedding_profile_id": default_embedding["id"],
            }
        profile = {
            "id": "default",
            "label": "默认模型",
            "provider": str(legacy.get("provider") or os.environ.get("LLM_PROVIDER") or "openai"),
            "base_url": str(legacy.get("base_url") or os.environ.get("LLM_BASE_URL") or ""),
            "model": str(legacy.get("model") or os.environ.get("LLM_MODEL") or "gpt-4o-mini"),
            "api_format": str(
                legacy.get("api_format") or os.environ.get("LLM_API_FORMAT") or "chat"
            ),
            "context_tokens": int(
                legacy.get("context_tokens") or os.environ.get("OPENWRITE_CONTEXT_TOKENS") or 64000
            ),
            "max_output_tokens": int(
                legacy.get("max_tokens") or os.environ.get("LLM_MAX_TOKENS") or 24000
            ),
            "temperature": float(os.environ.get("LLM_TEMPERATURE", "0.7")),
            "timeout_seconds": float(os.environ.get("LLM_TIMEOUT_SECONDS", "120")),
            "credential_ref": "key_default",
            "search_mode": "vector",
        }
        credential = self.legacy.load_credential()
        if credential:
            self._session_credentials["key_default"] = credential
        has_env_embedding = any(
            os.environ.get(name, "").strip()
            for name in (
                "OPENWRITE_LIGHTRAG_EMBEDDING_PROVIDER",
                "OPENWRITE_LIGHTRAG_EMBEDDING_MODEL",
                "OPENWRITE_LIGHTRAG_EMBEDDING_BASE_URL",
            )
        )
        if has_env_embedding:
            env_provider = normalize_embedding_provider(
                os.environ.get("OPENWRITE_LIGHTRAG_EMBEDDING_PROVIDER", "openai")
            )
            legacy_embedding = self._embedding_metadata(
                {
                    "id": "default-embedding",
                    "label": "默认 Embedding",
                    "provider": env_provider,
                    "base_url": os.environ.get("OPENWRITE_LIGHTRAG_EMBEDDING_BASE_URL", ""),
                    "model": os.environ.get(
                        "OPENWRITE_LIGHTRAG_EMBEDDING_MODEL",
                        DEFAULT_LOCAL_MODEL if env_provider == "local" else DEFAULT_CLOUD_MODEL,
                    ),
                    "dimension": DEFAULT_LOCAL_DIMENSION if env_provider == "local" else 1536,
                    "max_tokens": DEFAULT_LOCAL_MAX_TOKENS if env_provider == "local" else 8192,
                    "credential_ref": "embedding_key_default",
                }
            )
        else:
            legacy_embedding = self._embedding_metadata(self._default_embedding_profile())
        return {
            "version": PROFILE_VERSION,
            "default_profile_id": "default",
            "profiles": [profile],
            "routes": {key: "default" for key in ROUTE_KEYS},
            "embedding_profiles": [legacy_embedding],
            "active_embedding_profile_id": legacy_embedding["id"],
        }

    def surface(self, project_routes: dict[str, Any] | None = None) -> dict[str, Any]:
        from tools.host_llm import host_llm_available

        payload = self.load()
        persisted_credentials = self._credentials()
        routes = dict(payload["routes"])
        routes.update(self._routes(project_routes))
        default_id = str(payload.get("default_profile_id") or "default")
        for key in ROUTE_KEYS:
            routes.setdefault(key, default_id)
        profiles = []
        for profile in payload["profiles"]:
            configured = self._profile_configured(profile, persisted_credentials)
            profiles.append(
                {
                    **profile,
                    "schema_version": "openwrite.model-profile.v1",
                    "configured": configured,
                    "capabilities": {"chat": True},
                    "used_by_routes": [
                        key for key in ROUTE_KEYS if routes.get(key) == profile["id"]
                    ],
                    "last_test": profile.get("last_test") or None,
                }
            )
        embedding_profiles = []
        for item in payload.get("embedding_profiles", []):
            configured = item.get("provider") == "local" or self._credential_configured(
                str(item.get("credential_ref") or ""), persisted_credentials
            )
            embedding_profiles.append(
                {
                    **item,
                    "schema_version": "openwrite.embedding-profile.v1",
                    "configured": configured,
                    "active": item.get("id") == payload.get("active_embedding_profile_id"),
                    "last_test": item.get("last_test") or None,
                }
            )
        known_ids = {str(profile["id"]) for profile in profiles}        # Report routes pointing at a profile that does not exist. Without this,
        # `used_by_routes` attributes those keys to whichever profile holds them
        # while the route itself is unresolvable, and `resolve` now refuses to
        # guess — so the author has to be able to see it.
        unresolved_routes = {
            key: str(value)
            for key, value in routes.items()
            if key in ROUTE_KEYS and str(value) not in known_ids
        }
        return {
            "schema_version": "openwrite.model-profile.v1",
            "profiles": profiles,
            "presets": model_preset_catalog(),
            "routes": routes,
            "unresolved_routes": unresolved_routes,
            "default_profile_id": default_id,
            "embedding_profiles": embedding_profiles,
            "active_embedding_profile_id": str(payload.get("active_embedding_profile_id") or ""),
            "legacy_mapped": not self.profiles_path.is_file() and bool(profiles),
            # Whether the host's own model directory is reachable from this
            # process. The panel offers the host models only when it is.
            "host_llm": {"available": host_llm_available()},
        }

    def _profile_configured(
        self, profile: dict[str, Any], persisted_credentials: dict[str, str]
    ) -> bool:
        if profile.get("auth_source") == "opencode_console":
            from tools.llm.opencode_console import console_available

            return console_available()
        if profile.get("auth_source") == "host_relay":
            from tools.host_llm import host_llm_available

            # The relay is the credential: without it the profile cannot run,
            # so it is configured exactly as long as the host offers one.
            return host_llm_available()
        credential_ref = str(profile.get("credential_ref") or "")
        return bool(
            self._session_credentials.get(credential_ref)
            or persisted_credentials.get(credential_ref)
            or (profile["id"] == "default" and os.environ.get("LLM_API_KEY", "").strip())
        )

    def _credential_configured(
        self, credential_ref: str, persisted_credentials: dict[str, str]
    ) -> bool:
        return bool(
            self._session_credentials.get(credential_ref)
            or persisted_credentials.get(credential_ref)
        )

    def save_profile(
        self,
        profile: dict[str, Any],
        *,
        api_key: str = "",
        remember_api_key: bool = True,
    ) -> dict[str, Any]:
        with self._mutation_lock:
            return self._save_profile_locked(
                profile, api_key=api_key, remember_api_key=remember_api_key
            )

    def _save_profile_locked(
        self,
        profile: dict[str, Any],
        *,
        api_key: str,
        remember_api_key: bool,
    ) -> dict[str, Any]:
        payload = self.load()
        metadata = self._profile_metadata(profile)
        profile_id = metadata["id"]
        existing = next(
            (item for item in payload["profiles"] if item["id"] == profile_id),
            {},
        )
        metadata.pop("credential_updated_at", None)
        # Connection-test outcomes are server-managed: clients cannot forge
        # them through save_profile, and a metadata-only save preserves them.
        metadata.pop("last_test", None)
        for test_field in ("last_test",):
            if existing.get(test_field) is not None and all(
                existing.get(field, default) == metadata.get(field, default)
                for field, default in (("auth_source", "api_key"), ("workspace_id", ""))
            ):
                metadata[test_field] = existing[test_field]
        # The credential slot is derived from the profile id, never taken from the
        # payload: a client-supplied ref let one profile name another's slot, so
        # saving its own key overwrote that profile's key and per-profile
        # credential isolation broke with no signal.
        credential_ref = f"key_{profile_id}"
        metadata["credential_ref"] = credential_ref
        secret = str(api_key or "").strip()
        if existing.get("credential_ref") == credential_ref and existing.get(
            "credential_updated_at"
        ):
            metadata["credential_updated_at"] = existing["credential_updated_at"]
        if metadata.get("auth_source") == "opencode_console":
            secret = ""
            remember_api_key = True
        if metadata.get("auth_source") == "host_relay":
            # The relay token is a live machine secret: it is never written to
            # the credential file, and a client-supplied key is discarded.
            secret = ""
            remember_api_key = False
        if secret:
            metadata["credential_updated_at"] = self._utc_timestamp()
            self._session_credentials[credential_ref] = secret
            credentials = self._credentials()
            if remember_api_key:
                credentials[credential_ref] = secret
            else:
                credentials.pop(credential_ref, None)
            self._write_json(self.credentials_path, credentials)
        elif not remember_api_key:
            self._session_credentials.pop(credential_ref, None)
            credentials = self._credentials()
            credentials.pop(credential_ref, None)
            self._write_json(self.credentials_path, credentials)
            metadata.pop("credential_updated_at", None)
        profiles = [item for item in payload["profiles"] if item["id"] != profile_id]
        profiles.append(metadata)
        payload["profiles"] = sorted(profiles, key=lambda item: item["id"])
        if str(payload.get("default_profile_id") or "") not in {item["id"] for item in profiles}:
            payload["default_profile_id"] = profile_id
        self._write_payload(payload)
        return metadata

    def embedding_surface(self) -> dict[str, Any]:
        surface = self.surface()
        return {
            "profiles": surface.get("embedding_profiles", []),
            "active_profile_id": surface.get("active_embedding_profile_id", ""),
        }

    def save_embedding_profile(
        self, profile: dict[str, Any], *, api_key: str = "", remember_api_key: bool = True
    ) -> dict[str, Any]:
        with self._mutation_lock:
            return self._save_embedding_profile_locked(
                profile, api_key=api_key, remember_api_key=remember_api_key
            )

    def _save_embedding_profile_locked(
        self, profile: dict[str, Any], *, api_key: str, remember_api_key: bool
    ) -> dict[str, Any]:
        payload = self.load()
        metadata = self._embedding_metadata(profile)
        existing = next(
            (
                item
                for item in payload.get("embedding_profiles", [])
                if item["id"] == metadata["id"]
            ),
            {},
        )
        # Credential timestamps and probe outcomes are server-owned. A form
        # save may omit them but must neither erase nor forge existing state.
        metadata.pop("credential_updated_at", None)
        metadata.pop("last_test", None)
        # Same rule as the chat path: the slot is derived, not client-supplied.
        ref = f"embedding_key_{metadata['id']}"
        metadata["credential_ref"] = ref
        if existing.get("credential_ref") == ref and existing.get("credential_updated_at"):
            metadata["credential_updated_at"] = existing["credential_updated_at"]
        if existing.get("last_test") is not None:
            metadata["last_test"] = existing["last_test"]
        secret = str(api_key or "").strip()
        if secret:
            self._session_credentials[ref] = secret
            credentials = self._credentials()
            if remember_api_key:
                credentials[ref] = secret
            else:
                credentials.pop(ref, None)
            self._write_json(self.credentials_path, credentials)
            metadata["credential_updated_at"] = self._utc_timestamp()
        elif not remember_api_key:
            self._session_credentials.pop(ref, None)
            credentials = self._credentials()
            credentials.pop(ref, None)
            self._write_json(self.credentials_path, credentials)
            metadata.pop("credential_updated_at", None)
        items = [
            item for item in payload.get("embedding_profiles", []) if item["id"] != metadata["id"]
        ]
        items.append(metadata)
        payload["embedding_profiles"] = sorted(items, key=lambda item: item["id"])
        if not payload.get("active_embedding_profile_id"):
            payload["active_embedding_profile_id"] = metadata["id"]
        self._write_payload(payload)
        return metadata

    def select_embedding_profile(self, profile_id: str) -> dict[str, Any]:
        with self._mutation_lock:
            payload = self.load()
            if profile_id not in {item["id"] for item in payload.get("embedding_profiles", [])}:
                raise ModelProfileError("Embedding 档案不存在", code="MODEL_PROFILE_NOT_FOUND")
            payload["active_embedding_profile_id"] = profile_id
            self._write_payload(payload)
        return {"active_embedding_profile_id": profile_id}

    def delete_embedding_profile(self, profile_id: str) -> dict[str, Any]:
        with self._mutation_lock:
            payload = self.load()
            items = payload.get("embedding_profiles", [])
            if profile_id not in {item["id"] for item in items}:
                raise ModelProfileError("Embedding 档案不存在", code="MODEL_PROFILE_NOT_FOUND")
            if len(items) <= 1:
                raise ModelProfileError(
                    "至少保留一个 Embedding 档案", code="MODEL_PROFILE_LAST_PROFILE"
                )
            payload["embedding_profiles"] = [item for item in items if item["id"] != profile_id]
            if payload.get("active_embedding_profile_id") == profile_id:
                payload["active_embedding_profile_id"] = payload["embedding_profiles"][0]["id"]
            self._write_payload(payload)
        ref = str(removed.get("credential_ref") or "")
        self._session_credentials.pop(ref, None)
        credentials = self._credentials()
        credentials.pop(ref, None)
        self._write_json(self.credentials_path, credentials)
        self._write_payload(payload)
        return {
            "deleted": profile_id,
            "active_embedding_profile_id": payload["active_embedding_profile_id"],
        }

    def resolve_embedding(self) -> dict[str, Any]:
        payload = self.load()
        active_id = str(payload.get("active_embedding_profile_id") or "")
        item = next(
            (x for x in payload.get("embedding_profiles", []) if x["id"] == active_id), None
        )
        if item is None:
            raise ModelProfileError("尚未配置 Embedding 档案", code="MODEL_PROFILE_NOT_CONFIGURED")
        ref = str(item.get("credential_ref") or "")
        key = self._session_credentials.get(ref) or self._credentials().get(ref)
        if item.get("provider") != "local" and not key:
            raise ModelProfileError("Embedding 档案缺少 API Key", code="MODEL_CREDENTIAL_MISSING")
        return {**item, "api_key": key or ""}

    def save_routes(self, routes: dict[str, Any]) -> dict[str, Any]:
        """Validate the entire map, then swap it under a lock (never partial)."""
        if not isinstance(routes, dict):
            raise ModelProfileError("模型任务路由必须是对象", code="INVALID_MODEL_ROUTE")
        unknown_keys = sorted(set(routes) - set(ROUTE_KEYS))
        if unknown_keys:
            raise ModelProfileError(
                f"模型任务路由无效: {', '.join(unknown_keys)}",
                code="INVALID_MODEL_ROUTE",
            )
        normalized = self._routes(routes)
        with self._mutation_lock:
            payload = self.load()
            profile_ids = {item["id"] for item in payload["profiles"]}
            missing = sorted(set(normalized.values()) - profile_ids)
            if missing:
                raise ModelProfileError(
                    f"模型档案不存在: {', '.join(missing)}",
                    code="MODEL_PROFILE_NOT_FOUND",
                )
            previous = dict(payload["routes"])
            swapped = {**previous, **normalized}
            payload["routes"] = swapped
            self._write_payload(payload)
        changed = [
            {"route": key, "from": previous.get(key), "to": value}
            for key, value in normalized.items()
            if previous.get(key) != value
        ]
        return {
            "routes": swapped,
            "impact": {
                "changed_routes": changed,
                "profiles_affected": sorted(
                    {str(item["from"]) for item in changed if item["from"]}
                    | {str(item["to"]) for item in changed}
                ),
            },
        }

    def record_test_result(
        self,
        profile_id: str,
        key: str,
        record: dict[str, Any],
    ) -> None:
        """Persist a connection-test outcome without touching config or routes."""
        if key not in {"last_test", "embedding_last_test"}:
            raise ModelProfileError("测试记录字段无效", code="INVALID_MODEL_PROFILE")
        normalized = self._normalized_test_record(record)
        if normalized is None:
            raise ModelProfileError("测试记录格式无效", code="INVALID_MODEL_PROFILE")
        with self._mutation_lock:
            payload = self.load()
            collection = (
                payload["profiles"] if key == "last_test" else payload.get("embedding_profiles", [])
            )
            target = next((item for item in collection if item["id"] == profile_id), None)
            if target is None:
                raise ModelProfileError("模型档案不存在", code="MODEL_PROFILE_NOT_FOUND")
            target["last_test"] = normalized
            self._write_payload(payload)

    def _resolve_probe_profile(
        self, collection_key: str, profile: dict[str, Any]
    ) -> dict[str, Any]:
        """Hydrate a stored profile when a probe request references only its id.

        Connection-test endpoints accept a bare ``{"id": ...}`` (the common
        "test the stored profile" case). Validation and metadata derivation then
        run over the stored record instead of an empty candidate, so a local
        embedding profile keeps its local provider and a saved chat profile keeps
        its base_url/model. Explicit candidate fields in ``profile`` always win.
        """
        profile_id = str(profile.get("id") or "").strip()
        if not profile_id:
            return profile
        has_candidate_fields = any(
            profile.get(key) not in (None, "")
            for key in ("provider", "model", "base_url", "api_format")
        )
        payload = self.load()
        stored = next(
            (item for item in payload.get(collection_key, []) if item.get("id") == profile_id),
            None,
        )
        if stored is None:
            if has_candidate_fields:
                return profile
            raise ModelProfileError("模型档案不存在", code="MODEL_PROFILE_NOT_FOUND")
        return {**stored, **profile}

    def test_candidate(self, profile: dict[str, Any], *, api_key: str = "") -> dict[str, Any]:
        """Resolve a connection-test candidate without exposing stored credentials."""
        profile = self._resolve_probe_profile("profiles", profile)
        metadata = self._profile_metadata(profile)
        if metadata.get("auth_source") == "host_relay":
            # A host-relay profile is probed through the live relay, exactly the
            # way it will be used.
            return self._apply_host_relay(metadata)
        credential_ref = str(metadata.get("credential_ref") or "")
        secret = (
            str(api_key or "").strip()
            or self._session_credentials.get(credential_ref, "")
            or self._credentials().get(credential_ref, "")
            or (os.environ.get("LLM_API_KEY", "").strip() if metadata["id"] == "default" else "")
        )
        if not secret and metadata.get("auth_source") != "opencode_console":
            raise ModelProfileError(
                f"模型档案 {metadata['label']} 缺少 API Key",
                code="MODEL_CREDENTIAL_MISSING",
            )
        return {
            **metadata,
            "api_key": "" if metadata.get("auth_source") == "opencode_console" else secret,
        }

    def test_embedding_candidate(
        self, profile: dict[str, Any], *, api_key: str = ""
    ) -> dict[str, Any]:
        """Resolve an independent embedding profile for a connection probe."""
        profile = self._resolve_probe_profile("embedding_profiles", profile)
        metadata = self._embedding_metadata(profile)
        if metadata["provider"] == "local":
            return {**metadata, "api_key": ""}
        ref = str(metadata.get("credential_ref") or "")
        secret = (
            str(api_key or "").strip()
            or self._session_credentials.get(ref, "")
            or self._credentials().get(ref, "")
        )
        if not secret:
            raise ModelProfileError(
                f"Embedding 档案 {metadata['label']} 缺少 API Key", code="MODEL_CREDENTIAL_MISSING"
            )
        return {**metadata, "api_key": secret}

    def delete_profile(
        self,
        profile_id: str,
        *,
        fallback_id: str = "",
        project_routes: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        with self._mutation_lock:
            payload = self.load()
            profile_ids = {item["id"] for item in payload["profiles"]}
            if profile_id not in profile_ids:
                raise ModelProfileError("模型档案不存在", code="MODEL_PROFILE_NOT_FOUND")
            if len(profile_ids) == 1:
                raise ModelProfileError(
                    "至少保留一个模型档案",
                    code="MODEL_PROFILE_LAST_PROFILE",
                )
            routes = {**payload["routes"], **self._routes(project_routes)}
            referenced = sorted(key for key, value in routes.items() if value == profile_id)
            if referenced:
                if not fallback_id:
                    raise ModelProfileError(
                        "档案正在被任务路由引用，请选择回退档案",
                        code="MODEL_PROFILE_IN_USE",
                    )
                if fallback_id == profile_id or fallback_id not in profile_ids:
                    raise ModelProfileError(
                        "回退档案无效，请选择一个不同的现有档案",
                        code="MODEL_PROFILE_FALLBACK_INVALID",
                    )
                fallback = next(item for item in payload["profiles"] if item["id"] == fallback_id)
                if not self._profile_configured(fallback, self._credentials()):
                    raise ModelProfileError(
                        "回退档案缺少 API Key，无法接管聊天路由",
                        code="MODEL_PROFILE_FALLBACK_UNCONFIGURED",
                    )
                routes = {
                    key: fallback_id if value == profile_id else value
                    for key, value in routes.items()
                }
            removed = next(item for item in payload["profiles"] if item["id"] == profile_id)
            payload["profiles"] = [item for item in payload["profiles"] if item["id"] != profile_id]
            if payload.get("default_profile_id") == profile_id:
                payload["default_profile_id"] = fallback_id or (
                    payload["profiles"][0]["id"] if payload["profiles"] else "default"
                )
            payload["routes"] = {key: value for key, value in routes.items() if key in ROUTE_KEYS}
            credential_ref = str(removed.get("credential_ref") or "")
            self._session_credentials.pop(credential_ref, None)
            credentials = self._credentials()
            credentials.pop(credential_ref, None)
            self._write_json(self.credentials_path, credentials)
            self._write_payload(payload)
            return {"deleted": profile_id, "routes": payload["routes"]}

    def delete_profile_preview(
        self,
        profile_id: str,
        *,
        fallback_id: str = "",
        project_routes: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Read-only deletion impact preview; never mutates the store."""
        payload = self.load()
        persisted_credentials = self._credentials()
        profile_ids = {item["id"] for item in payload["profiles"]}
        if profile_id not in profile_ids:
            raise ModelProfileError("模型档案不存在", code="MODEL_PROFILE_NOT_FOUND")
        # The preview must predict delete_profile exactly, so it judges the
        # same route map delete enforces: stored routes + project overrides,
        # without the read-time default-profile fallback.
        effective = {
            key: value
            for key, value in {
                **payload["routes"],
                **self._routes(project_routes),
            }.items()
            if key in ROUTE_KEYS
        }
        used_by_routes = [key for key in ROUTE_KEYS if effective.get(key) == profile_id]
        others = [item for item in payload["profiles"] if item["id"] != profile_id]
        fallback_candidates = [
            {
                "id": item["id"],
                "label": item["label"],
                "configured": self._profile_configured(item, persisted_credentials),
            }
            for item in sorted(others, key=lambda item: item["id"])
        ]
        blocking: list[str] = []
        if not others:
            blocking.append("MODEL_PROFILE_LAST_PROFILE")
        elif used_by_routes:
            if not fallback_id:
                blocking.append("MODEL_PROFILE_IN_USE")
            elif fallback_id == profile_id or fallback_id not in profile_ids:
                blocking.append("MODEL_PROFILE_FALLBACK_INVALID")
            else:
                fallback = next(item for item in others if item["id"] == fallback_id)
                if not self._profile_configured(fallback, persisted_credentials):
                    blocking.append("MODEL_PROFILE_FALLBACK_UNCONFIGURED")
        resulting: dict[str, str] | None = None
        if not blocking:
            resulting = {
                key: (fallback_id if value == profile_id else value)
                for key, value in effective.items()
            }
        return {
            "profile_id": profile_id,
            "used_by_routes": used_by_routes,
            "routes_that_would_fail": used_by_routes if blocking else [],
            "fallback_candidates": fallback_candidates,
            "resulting_routes": resulting,
            "deletable": not blocking,
            "blocking_reasons": blocking,
        }

    def resolve(
        self,
        operation: str,
        project_routes: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if operation not in ROUTE_KEYS:
            raise ModelProfileError("模型任务路由无效", code="INVALID_MODEL_ROUTE")
        surface = self.surface(project_routes)
        routes = surface["routes"]
        profile_id = str(routes.get(operation) or surface["default_profile_id"])
        profile = next(
            (item for item in surface["profiles"] if item["id"] == profile_id),
            None,
        )
        if profile is None:
            # A route naming a profile that does not exist must not silently fall
            # back to the default: that is a different model *and a different API
            # key* than the author configured, and it is invisible because
            # `surface` still reports the route as configured. Project routes
            # come from novel_config.yaml, which `save_routes` never validated,
            # so a restored archive or a hand edit can reach this.
            raise ModelProfileError(
                f"任务路由 {operation} 指向的模型档案不存在: {profile_id}",
                code="MODEL_PROFILE_NOT_FOUND",
            )
        credential_ref = str(profile.get("credential_ref") or "")
        api_key = (
            self._session_credentials.get(credential_ref)
            or self._credentials().get(credential_ref)
            or (os.environ.get("LLM_API_KEY", "").strip() if profile["id"] == "default" else "")
        )
        vector_search_without_chat = (
            operation == "search" and profile.get("search_mode") == "vector"
        )
        console_auth = profile.get("auth_source") == "opencode_console"
        if console_auth:
            api_key = ""
        if profile.get("auth_source") == "host_relay":
            # The relay address and token are live facts, not stored ones: the
            # host binds an ephemeral port, so a persisted copy would point at
            # a dead socket after the next restart.
            profile = self._apply_host_relay(profile)
            api_key = str(profile.get("api_key") or "")
        if not api_key and not vector_search_without_chat and not console_auth and profile.get("auth_source") != "host_relay":
            raise ModelProfileError(
                f"模型档案 {profile['label']} 缺少 API Key",
                code="MODEL_CREDENTIAL_MISSING",
            )
        if str(profile.get("model") or "").startswith(AUTO_SELECT_PREFIX) and not api_key:
            raise ModelProfileError(
                f"模型档案 {profile['label']} 的自动选模需要 API Key",
                code="MODEL_CREDENTIAL_MISSING",
            )
        if str(profile.get("model") or "").startswith(AUTO_SELECT_PREFIX):
            profile = self._resolve_auto_model(profile, api_key)
        return {
            **profile,
            "api_key": api_key,
            "operation": operation,
        }

    def resolve_profile(self, profile_id: str, *, operation: str) -> dict[str, Any]:
        """Resolve one named profile for a run-scoped operation without changing routes."""
        if operation not in ROUTE_KEYS:
            raise ModelProfileError("模型任务路由无效", code="INVALID_MODEL_ROUTE")
        clean_id = str(profile_id or "").strip()
        surface = self.surface()
        profile = next(
            (item for item in surface["profiles"] if item["id"] == clean_id),
            None,
        )
        if profile is None:
            raise ModelProfileError(
                f"模型档案不存在: {clean_id}",
                code="MODEL_PROFILE_NOT_FOUND",
            )
        credential_ref = str(profile.get("credential_ref") or "")
        api_key = (
            self._session_credentials.get(credential_ref)
            or self._credentials().get(credential_ref)
            or (os.environ.get("LLM_API_KEY", "").strip() if profile["id"] == "default" else "")
        )
        console_auth = profile.get("auth_source") == "opencode_console"
        if console_auth:
            api_key = ""
        if profile.get("auth_source") == "host_relay":
            profile = self._apply_host_relay(profile)
            api_key = str(profile.get("api_key") or "")
        if not api_key and not console_auth and profile.get("auth_source") != "host_relay":
            raise ModelProfileError(
                f"模型档案 {profile['label']} 缺少 API Key",
                code="MODEL_CREDENTIAL_MISSING",
            )
        if str(profile.get("model") or "").startswith(AUTO_SELECT_PREFIX):
            profile = self._resolve_auto_model(profile, api_key)
        return {**profile, "api_key": api_key, "operation": operation}

    @staticmethod
    def _apply_host_relay(profile: dict[str, Any]) -> dict[str, Any]:
        """Resolve a host-relay profile against the live relay coordinates."""
        from tools.host_llm import host_llm

        relay = host_llm()
        if relay is None:
            raise ModelProfileError(
                "宿主模型通道未连接，请重启宿主后重试",
                code="MODEL_HOST_RELAY_UNAVAILABLE",
            )
        return {**profile, "base_url": relay["url"], "api_key": relay["token"]}

    def _resolve_auto_model(self, profile: dict[str, Any], api_key: str) -> dict[str, Any]:
        """Resolve an ``auto:<strategy>`` model into a concrete model ID."""
        strategy = str(profile.get("model") or "")[len(AUTO_SELECT_PREFIX) :].strip().lower()
        if strategy not in _AUTO_SELECT_STRATEGIES:
            raise ModelProfileError(
                f"未知自动选模策略 auto:{strategy}，支持: cheapest / popular",
                code="INVALID_AUTO_SELECT_STRATEGY",
            )
        base_url = str(profile.get("base_url") or "").rstrip("/")
        host = urlparse(base_url).netloc.lower()
        if strategy == "popular":
            if "openrouter.ai" not in host:
                raise ModelProfileError(
                    "auto:popular 目前仅支持 OpenRouter（按社区用量自动路由）",
                    code="AUTO_SELECT_UNSUPPORTED",
                )
            return {
                **profile,
                "model": "openrouter/auto",
                "auto_select": {"strategy": "popular", "resolved": "openrouter/auto"},
            }
        resolved = self._pick_cheapest_model(base_url, api_key)
        return {
            **profile,
            "model": resolved,
            "auto_select": {"strategy": "cheapest", "resolved": resolved},
        }

    def _pick_cheapest_model(self, base_url: str, api_key: str) -> str:
        models = self._model_catalog(base_url, api_key)
        best: tuple[float, str] | None = None
        for item in models:
            model_id = str(item.get("id") or "")
            if not model_id or any(marker in model_id for marker in _AUTO_SELECT_EXCLUDED_MARKERS):
                continue
            architecture = item.get("architecture") if isinstance(item.get("architecture"), dict) else {}
            modality = str(architecture.get("modality") or "")
            if not modality.startswith("text") or "->text" not in modality:
                continue
            try:
                context_length = int(item.get("context_length") or 0)
            except (TypeError, ValueError):
                continue
            if context_length < _AUTO_SELECT_MIN_CONTEXT_TOKENS:
                continue
            top_provider = item.get("top_provider") if isinstance(item.get("top_provider"), dict) else {}
            try:
                max_completion = int(top_provider.get("max_completion_tokens") or 0)
            except (TypeError, ValueError):
                max_completion = 0
            if max_completion and max_completion < _AUTO_SELECT_MIN_MAX_COMPLETION_TOKENS:
                continue
            pricing = item.get("pricing") if isinstance(item.get("pricing"), dict) else {}
            try:
                prompt_price = float(pricing.get("prompt"))
                completion_price = float(pricing.get("completion"))
            except (TypeError, ValueError):
                continue
            # 负数（如 -1）表示动态定价（openrouter/auto 等），不参与比价；
            # 零价模型（不限于 :free 后缀）同样排除——免费模型可用性不稳定，
            # 低价策略应落在付费模型上。
            if prompt_price <= 0 or completion_price <= 0:
                continue
            score = prompt_price + completion_price
            # Deterministic tie-break on the model id: comparing the score
            # alone kept the first equal-price model in catalog order, so the same
            # set in a different order resolved to a different model.
            if best is None or (score, model_id) < best:
                best = (score, model_id)
        if best is None:
            raise ModelProfileError(
                "模型价格目录中没有满足条件的文本对话模型",
                code="MODEL_CATALOG_EMPTY",
            )
        return best[1]

    def _model_catalog(self, base_url: str, api_key: str) -> list[dict[str, Any]]:
        """Fetch the provider's /models catalog with a one-hour on-disk cache."""
        cache_path = self.directory / ".model-auto-select-cache.json"
        now = time.time()
        cached = self._read_json(cache_path) or {}
        entry = cached.get(base_url) if isinstance(cached, dict) else None
        if (
            isinstance(entry, dict)
            and isinstance(entry.get("models"), list)
            and now - float(entry.get("fetched_at") or 0.0) < _AUTO_SELECT_CACHE_TTL_SECONDS
        ):
            return [item for item in entry["models"] if isinstance(item, dict)]
        models: list[dict[str, Any]] | None = None
        fetch_error: Exception | None = None
        try:
            request = urllib.request.Request(
                base_url + "/models",
                headers={
                    "Accept": "application/json",
                    "Authorization": f"Bearer {api_key}",
                },
            )
            with urllib.request.urlopen(request, timeout=10) as response:
                payload = json.loads(response.read())
            raw = payload.get("models") or payload.get("data") or []
            if isinstance(raw, list):
                models = [item for item in raw if isinstance(item, dict) and item.get("id")]
        except (OSError, urllib.error.URLError, ValueError) as exc:
            fetch_error = exc
        if models:
            self._write_json_atomic(
                cache_path,
                {
                    **(cached if isinstance(cached, dict) else {}),
                    base_url: {"fetched_at": now, "models": models},
                },
            )
            return models
        if isinstance(entry, dict) and isinstance(entry.get("models"), list):
            return [item for item in entry["models"] if isinstance(item, dict)]
        raise ModelProfileError(
            f"拉取模型价格目录失败: {fetch_error}",
            code="MODEL_CATALOG_UNAVAILABLE",
        )

    @staticmethod
    def _write_json_atomic(path: Path, payload: dict[str, Any]) -> None:
        # Temp + replace, not O_TRUNC in place: a crash between the truncate and
        # the fsync left a truncated file that the next read silently treated as
        # an empty cache. The name promised atomicity it did not have.
        path.parent.mkdir(parents=True, exist_ok=True)
        descriptor, temporary_name = tempfile.mkstemp(
            prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent)
        )
        temporary = Path(temporary_name)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
                json.dump(payload, stream, ensure_ascii=False)
                stream.flush()
                os.fsync(stream.fileno())
            os.chmod(temporary, 0o600)
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)

    @staticmethod
    def _profile_metadata(value: dict[str, Any]) -> dict[str, Any]:
        profile_id = str(value.get("id") or "").strip()
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,47}", profile_id):
            raise ModelProfileError("模型档案 ID 格式无效", code="INVALID_MODEL_PROFILE")
        provider = str(value.get("provider") or "openai").strip().lower()
        if provider not in {"openai", "anthropic", "custom"}:
            raise ModelProfileError("模型提供方无效", code="INVALID_MODEL_PROFILE")
        api_format = str(value.get("api_format") or "chat").strip().lower()
        if api_format not in {"chat", "responses"}:
            raise ModelProfileError("API 格式无效", code="INVALID_MODEL_PROFILE")
        model = str(value.get("model") or "").strip()
        if not model or len(model) > 120:
            raise ModelProfileError(
                "模型名称不能为空且不能超过 120 字",
                code="INVALID_MODEL_PROFILE",
            )
        base_url = str(value.get("base_url") or "").strip().rstrip("/")
        auth_source = str(value.get("auth_source") or "api_key")
        workspace_id = str(value.get("workspace_id") or "").strip()
        if auth_source == "host_relay":
            # A host-relay profile is served by the host's own loopback relay.
            # Its address is ephemeral and its token is a machine secret, so
            # neither is stored: both are resolved at call time instead.
            if provider not in {"openai", "custom"} or api_format != "chat":
                raise ModelProfileError(
                    "宿主模型档案仅支持 OpenAI 兼容的对话接口",
                    code="INVALID_MODEL_PROFILE",
                )
            if model.startswith(AUTO_SELECT_PREFIX):
                raise ModelProfileError(
                    "宿主模型档案请选择明确的模型",
                    code="INVALID_MODEL_PROFILE",
                )
            base_url = ""
        else:
            if provider == "custom" and not base_url:
                raise ModelProfileError(
                    "自定义模型必须填写 Base URL",
                    code="INVALID_MODEL_PROFILE",
                )
            if not base_url:
                base_url = (
                    "https://api.anthropic.com"
                    if provider == "anthropic"
                    else "https://api.openai.com/v1"
                )
            parsed_url = urlparse(base_url)
            if parsed_url.scheme not in {"http", "https"} or not parsed_url.netloc:
                raise ModelProfileError(
                    "Base URL 必须是有效的 HTTP(S) 地址",
                    code="INVALID_MODEL_PROFILE",
                )
            # A URL carrying credentials is both a leak and a second auth path: it is
            # returned verbatim by `surface()`, so a `?api_key=` or `user:pass@host`
            # value would be echoed straight to the browser. Keys belong in the
            # credential store, not in the URL.
            if parsed_url.username or parsed_url.password or parsed_url.query:
                raise ModelProfileError(
                    "Base URL 不能包含账号、密码或查询参数（密钥请填入密钥字段）",
                    code="INVALID_MODEL_PROFILE",
                )
        from tools.llm.opencode_console import is_go_url

        if auth_source not in {"api_key", "opencode_console", "host_relay"}:
            raise ModelProfileError("认证方式无效", code="INVALID_MODEL_PROFILE")
        if workspace_id and not re.fullmatch(r"[A-Za-z0-9_-]{1,160}", workspace_id):
            raise ModelProfileError("工作区 ID 格式无效", code="INVALID_MODEL_PROFILE")
        if auth_source == "opencode_console" or workspace_id:
            if (
                not is_go_url(base_url)
                or provider not in {"openai", "custom"}
                or api_format != "chat"
            ):
                raise ModelProfileError(
                    "Console 登录和工作区 ID 仅适用于 OpenCode Go 的 HTTPS Chat 接口",
                    code="INVALID_MODEL_PROFILE",
                )
        if auth_source == "opencode_console" and model.startswith(AUTO_SELECT_PREFIX):
            raise ModelProfileError(
                "Console 登录请选择明确的 Go 模型 ID", code="INVALID_MODEL_PROFILE"
            )
        context_tokens = ModelProfileStore._bounded_number(
            value.get("context_tokens"),
            64000,
            12000,
            MAX_CONTEXT_TOKENS,
            int,
            "上下文预算",
        )
        max_output_tokens = ModelProfileStore._bounded_number(
            value.get("max_output_tokens", value.get("max_tokens")),
            24000,
            256,
            MAX_OUTPUT_TOKENS,
            int,
            "最大输出",
        )
        if max_output_tokens >= context_tokens:
            raise ModelProfileError(
                "最大输出必须小于上下文预算，以便为输入保留空间",
                code="INVALID_MODEL_PROFILE",
            )
        temperature = ModelProfileStore._bounded_number(
            value.get("temperature"), 0.7, 0, 2, float, "温度"
        )
        timeout_seconds = ModelProfileStore._bounded_number(
            value.get("timeout_seconds"), 120, 1, 1800, float, "超时"
        )
        search_mode = str(value.get("search_mode") or "vector").strip().lower()
        if search_mode not in {"vector", "graph"}:
            raise ModelProfileError("检索策略无效", code="INVALID_MODEL_PROFILE")
        raw_thinking_modes = value.get("thinking_modes")
        if raw_thinking_modes is None:
            thinking_modes: dict[str, str] = {}
        elif isinstance(raw_thinking_modes, dict):
            thinking_modes = {
                str(operation): str(mode).strip().lower()
                for operation, mode in raw_thinking_modes.items()
                if str(operation) in {"chapter_write", "review", "revision"}
                and str(mode).strip().lower() in {"enabled", "disabled", "omit"}
            }
        else:
            raise ModelProfileError("thinking_modes 必须是对象", code="INVALID_MODEL_PROFILE")
        metadata = {
            "id": profile_id,
            "label": str(value.get("label") or profile_id).strip()[:80],
            "provider": provider,
            "base_url": base_url,
            "model": model,
            "api_format": api_format,
            "auth_source": auth_source,
            "workspace_id": workspace_id,
            "context_tokens": context_tokens,
            "max_output_tokens": max_output_tokens,
            "temperature": temperature,
            "timeout_seconds": timeout_seconds,
            "thinking_modes": thinking_modes,
            "credential_ref": str(value.get("credential_ref") or f"key_{profile_id}"),
            "search_mode": search_mode,
        }
        for field in ("credential_updated_at",):
            timestamp = ModelProfileStore._normalized_timestamp(value.get(field))
            if timestamp:
                metadata[field] = timestamp
        for field in ("last_test",):
            test_record = ModelProfileStore._normalized_test_record(value.get(field))
            if test_record is not None:
                metadata[field] = test_record
        return metadata

    @staticmethod
    def _embedding_metadata(value: dict[str, Any]) -> dict[str, Any]:
        profile_id = str(value.get("id") or "").strip()
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,47}", profile_id):
            raise ModelProfileError("Embedding 档案 ID 格式无效", code="INVALID_MODEL_PROFILE")
        try:
            provider = normalize_embedding_provider(value.get("provider") or "openai")
        except EmbeddingRuntimeError as exc:
            raise ModelProfileError(str(exc), code="INVALID_MODEL_PROFILE") from exc
        model = str(
            value.get("model")
            or (DEFAULT_LOCAL_MODEL if provider == "local" else DEFAULT_CLOUD_MODEL)
        ).strip()
        if not model or len(model) > 120:
            raise ModelProfileError(
                "Embedding 模型名称不能为空且不能超过 120 字", code="INVALID_MODEL_PROFILE"
            )
        base_url = str(value.get("base_url") or "").strip().rstrip("/")
        if provider == "openai":
            if not base_url:
                base_url = "https://api.openai.com/v1"
            parsed = urlparse(base_url)
            if parsed.scheme not in {"http", "https"} or not parsed.netloc:
                raise ModelProfileError(
                    "Embedding Base URL 必须是有效的 HTTP(S) 地址", code="INVALID_MODEL_PROFILE"
                )
        dimension = ModelProfileStore._bounded_number(
            value.get("dimension"),
            DEFAULT_LOCAL_DIMENSION if provider == "local" else 1536,
            1,
            65536,
            int,
            "Embedding 维度",
        )
        max_tokens = ModelProfileStore._bounded_number(
            value.get("max_tokens"),
            DEFAULT_LOCAL_MAX_TOKENS if provider == "local" else 8192,
            1,
            131072,
            int,
            "Embedding Token 上限",
        )
        metadata = {
            "id": profile_id,
            "label": str(value.get("label") or profile_id).strip()[:80],
            "provider": provider,
            "model": model,
            "base_url": base_url,
            "dimension": dimension,
            "max_tokens": max_tokens,
            "credential_ref": str(value.get("credential_ref") or f"embedding_key_{profile_id}"),
        }
        stamp = ModelProfileStore._normalized_timestamp(value.get("credential_updated_at"))
        if stamp:
            metadata["credential_updated_at"] = stamp
        record = ModelProfileStore._normalized_test_record(value.get("last_test"))
        if record is not None:
            metadata["last_test"] = record
        return metadata

    @staticmethod
    def _normalized_test_record(value: Any) -> dict[str, Any] | None:
        """Sanitize a persisted connection-test record (credential-free)."""
        if not isinstance(value, dict):
            return None
        status = str(value.get("status") or "")
        if status not in {"ok", "failed"}:
            return None
        tested_at = ModelProfileStore._normalized_timestamp(value.get("tested_at"))
        if not tested_at:
            return None
        raw_latency = value.get("latency_ms")
        if isinstance(raw_latency, bool):
            return None
        try:
            latency_ms = int(raw_latency)
        except (TypeError, ValueError):
            return None
        if latency_ms < 0:
            return None
        error_code = str(value.get("error_code") or "").strip() or None
        if status == "ok":
            error_code = None
        return {
            "status": status,
            "tested_at": tested_at,
            "latency_ms": latency_ms,
            "provider": str(value.get("provider") or "")[:80],
            "resolved_model": str(value.get("resolved_model") or "")[:120],
            "error_code": error_code,
            "failed_stage": None,
        }

    @staticmethod
    def _utc_timestamp() -> str:
        return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")

    @staticmethod
    def _normalized_timestamp(value: Any) -> str:
        timestamp = str(value or "").strip()
        if not timestamp or len(timestamp) > 40 or not timestamp.endswith("Z"):
            return ""
        try:
            parsed = datetime.fromisoformat(timestamp[:-1] + "+00:00")
        except ValueError:
            return ""
        if parsed.tzinfo is None or parsed.utcoffset() != timezone.utc.utcoffset(parsed):
            return ""
        return timestamp

    @staticmethod
    def _bounded_number(
        value: Any,
        default: int | float,
        minimum: int | float,
        maximum: int | float,
        parser: type[int] | type[float],
        label: str,
    ) -> int | float:
        try:
            parsed = parser(default if value in {None, ""} else value)
        except (TypeError, ValueError) as exc:
            raise ModelProfileError(f"{label}格式无效", code="INVALID_MODEL_PROFILE") from exc
        if not minimum <= parsed <= maximum:
            raise ModelProfileError(
                f"{label}必须在 {minimum}-{maximum} 之间",
                code="INVALID_MODEL_PROFILE",
            )
        return parsed

    @staticmethod
    def _routes(value: Any) -> dict[str, str]:
        if not isinstance(value, dict):
            return {}
        return {
            key: str(value[key]).strip() for key in ROUTE_KEYS if str(value.get(key) or "").strip()
        }

    def _write_payload(self, payload: dict[str, Any]) -> None:
        self._write_json(
            self.profiles_path,
            {
                "version": PROFILE_VERSION,
                "default_profile_id": payload.get("default_profile_id") or "default",
                "profiles": payload.get("profiles") or [],
                "routes": payload.get("routes") or {},
                "embedding_profiles": payload.get("embedding_profiles") or [],
                "active_embedding_profile_id": payload.get("active_embedding_profile_id") or "",
            },
        )

    def _credentials(self) -> dict[str, str]:
        payload = self._read_json(self.credentials_path)
        return {str(key): str(value) for key, value in payload.items() if str(key) and str(value)}

    @staticmethod
    def _read_json(path: Path) -> dict[str, Any]:
        if not path.is_file():
            return {}
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            return {}
        return payload if isinstance(payload, dict) else {}

    def _write_json(self, path: Path, payload: dict[str, Any]) -> None:
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        temp_path: str | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=self.directory,
                prefix=f".{path.name}.",
                suffix=".tmp",
                delete=False,
            ) as handle:
                temp_path = handle.name
                json.dump(payload, handle, ensure_ascii=False, indent=2)
                handle.write("\n")
            Path(temp_path).chmod(0o600)
            Path(temp_path).replace(path)
            path.chmod(0o600)
        finally:
            # Credentials land here, so a failed replace must not leave a
            # world-readable temporary file behind.
            if temp_path and os.path.exists(temp_path):
                os.unlink(temp_path)


@contextmanager
def activate_model_profile(
    profile: dict[str, Any],
    *,
    search_profile: dict[str, Any] | None = None,
    profile_store: ModelProfileStore | None = None,
) -> Iterator[dict[str, Any]]:
    token = _ACTIVE_PROFILE.set(dict(profile))
    search_token = _ACTIVE_SEARCH_PROFILE.set(dict(search_profile) if search_profile else None)
    store_token = _ACTIVE_PROFILE_STORE.set(profile_store) if profile_store is not None else None
    try:
        yield profile
    finally:
        if store_token is not None:
            _ACTIVE_PROFILE_STORE.reset(store_token)
        _ACTIVE_SEARCH_PROFILE.reset(search_token)
        _ACTIVE_PROFILE.reset(token)


@contextmanager
def activate_model_profile_store(store: ModelProfileStore) -> Iterator[ModelProfileStore]:
    token = _ACTIVE_PROFILE_STORE.set(store)
    try:
        yield store
    finally:
        _ACTIVE_PROFILE_STORE.reset(token)


def active_model_profile() -> dict[str, Any] | None:
    profile = _ACTIVE_PROFILE.get()
    return dict(profile) if profile else None


def active_search_model_profile() -> dict[str, Any] | None:
    profile = _ACTIVE_SEARCH_PROFILE.get()
    return dict(profile) if profile else None


def active_model_profile_store() -> ModelProfileStore | None:
    return _ACTIVE_PROFILE_STORE.get()
