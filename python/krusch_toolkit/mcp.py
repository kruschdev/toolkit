"""
MCP Lego Bricks — deterministic tool normalization (INV-STACK-03), universal envelopes (INV-LEGO-01),
required-argument validation, and async/sync tool dispatch.

Imports cleanly in bare Python 3.11+ with zero external runtime dependencies.
"""

from __future__ import annotations

import inspect
import copy
import json
import re
from collections.abc import Callable, Sequence
from typing import Any

from krusch_toolkit.fastapi_app import error_envelope, ok_envelope

DEFAULT_CORE_TOOL_BUDGET = 10
DEFAULT_ENABLE_PACK_TOOL = "enable_tool_pack"

__all__ = [
    "DEFAULT_CORE_TOOL_BUDGET",
    "DEFAULT_ENABLE_PACK_TOOL",
    "define_mcp_tool",
    "ok_mcp_result",
    "error_mcp_result",
    "validate_tool_args",
    "dispatch_mcp_tool",
    "PackAwareMcpRegistry",
    "create_pack_aware_mcp_registry",
    "dispatch_pack_aware_mcp_tool",
]


def _coalesce_bool(primary: Any, secondary: Any, default: bool) -> bool:
    if primary is not None:
        return bool(primary)
    if secondary is not None:
        return bool(secondary)
    return bool(default)


def define_mcp_tool(
    *,
    name: str,
    title: str | None = None,
    description: str = "",
    input_schema: dict[str, Any] | None = None,
    read_only_hint: bool | None = None,
    destructive_hint: bool | None = None,
    idempotent_hint: bool | None = None,
    open_world_hint: bool | None = None,
    annotations: dict[str, Any] | None = None,
    **extra: Any,
) -> dict[str, Any]:
    """Normalize an MCP tool definition and enforce INV-STACK-03 4-boolean annotations + title."""
    if not isinstance(name, str) or not name.strip():
        raise ValueError('[define_mcp_tool] Tool "name" must be a non-empty string.')

    clean_name = name.strip()
    extra_copy = dict(extra)

    camel_schema = extra_copy.pop("inputSchema", None)
    raw_schema = input_schema if input_schema is not None else camel_schema

    camel_ro = extra_copy.pop("readOnlyHint", None)
    camel_dest = extra_copy.pop("destructiveHint", None)
    camel_idem = extra_copy.pop("idempotentHint", None)
    camel_ow = extra_copy.pop("openWorldHint", None)

    ro_val = read_only_hint if read_only_hint is not None else camel_ro
    dest_val = destructive_hint if destructive_hint is not None else camel_dest
    idem_val = idempotent_hint if idempotent_hint is not None else camel_idem
    ow_val = open_world_hint if open_world_hint is not None else camel_ow

    if isinstance(raw_schema, dict):
        raw_props = raw_schema.get("properties")
        normalized_schema: dict[str, Any] = {
            **raw_schema,
            "type": str(raw_schema.get("type") or "object"),
            "properties": dict(raw_props) if isinstance(raw_props, dict) else {},
        }
    else:
        normalized_schema = {"type": "object", "properties": {}}

    raw_annotations = dict(annotations) if isinstance(annotations, dict) else {}
    if title is not None and str(title).strip():
        resolved_title = str(title).strip()
    elif raw_annotations.get("title") is not None and str(raw_annotations.get("title")).strip():
        resolved_title = str(raw_annotations["title"]).strip()
    else:
        resolved_title = clean_name

    return {
        **extra_copy,
        "name": clean_name,
        "description": "" if description is None else str(description),
        "inputSchema": normalized_schema,
        "annotations": {
            **raw_annotations,
            "title": resolved_title,
            "readOnlyHint": _coalesce_bool(ro_val, raw_annotations.get("readOnlyHint"), True),
            "destructiveHint": _coalesce_bool(dest_val, raw_annotations.get("destructiveHint"), False),
            "idempotentHint": _coalesce_bool(idem_val, raw_annotations.get("idempotentHint"), True),
            "openWorldHint": _coalesce_bool(ow_val, raw_annotations.get("openWorldHint"), False),
        },
    }


def ok_mcp_result(tool: str, summary: str, data: dict[str, Any] | None = None) -> dict[str, Any]:
    """Wrap an INV-LEGO-01 success envelope in a standard MCP text content result."""
    envelope = ok_envelope(tool or "mcp", summary, data)
    return {
        "content": [
            {
                "type": "text",
                "text": json.dumps(envelope, default=str),
            }
        ]
    }


def error_mcp_result(tool: str, code: str, message: str, details: Any = None) -> dict[str, Any]:
    """Wrap an INV-LEGO-01 error envelope in a standard MCP error content result."""
    envelope = error_envelope(code or "TOOL_ERROR", message, details, tool or "mcp")
    return {
        "isError": True,
        "content": [
            {
                "type": "text",
                "text": json.dumps(envelope, default=str),
            }
        ],
    }


def validate_tool_args(tool_def: dict[str, Any], args: dict[str, Any] | None = None) -> dict[str, Any]:
    """
    Validate required fields declared in `tool_def["inputSchema"]["required"]`.
    Rejects missing keys and `None` values while preserving `0`, `False`, and `""`.
    """
    if not isinstance(tool_def, dict):
        return {"valid": True, "missing": []}

    schema = tool_def.get("inputSchema")
    if not isinstance(schema, dict):
        schema = tool_def.get("input_schema")
    required_raw = schema.get("required") if isinstance(schema, dict) else None
    if not isinstance(required_raw, (list, tuple)) or len(required_raw) == 0:
        return {"valid": True, "missing": []}

    required_fields = [str(field) for field in required_raw]
    if args is None:
        return {"valid": False, "missing": required_fields}
    if not isinstance(args, dict):
        return {"valid": False, "missing": required_fields}

    missing = [key for key in required_fields if key not in args or args[key] is None]
    return {
        "valid": len(missing) == 0,
        "missing": missing,
    }


def _normalize_tool_entry(tool: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(tool, dict):
        raise ValueError("[dispatch_mcp_tool] Every tool definition must be a dict.")
    raw_copy = dict(tool)
    raw_name = raw_copy.pop("name", "")
    return define_mcp_tool(name=raw_name, **raw_copy)


async def dispatch_mcp_tool(
    tools: Sequence[dict[str, Any]],
    handler: Callable[[str, dict[str, Any]], Any],
    name: str,
    args: dict[str, Any] | None = None,
    *,
    validate_args: bool = True,
) -> dict[str, Any]:
    """
    Normalize tools, validate required arguments, invoke sync or async `handler(name, safe_args)`,
    and guarantee an MCP content envelope without leaking unhandled exceptions.
    """
    clean_name = name.strip() if isinstance(name, str) else ""
    tool_map: dict[str, dict[str, Any]] = {}
    for entry in tools:
        normalized = _normalize_tool_entry(entry)
        tool_map[normalized["name"]] = normalized

    if not clean_name or clean_name not in tool_map:
        return error_mcp_result(
            clean_name or "mcp",
            "UNKNOWN_TOOL",
            f"Unknown tool: {clean_name or '<empty>'}",
        )

    tool_def = tool_map[clean_name]
    if validate_args:
        validation = validate_tool_args(tool_def, args)
        if not validation["valid"]:
            missing_list = validation["missing"]
            return error_mcp_result(
                clean_name,
                "INVALID_ARGUMENTS",
                f"Missing required argument(s) for {clean_name}: {', '.join(missing_list)}",
                {"missing": missing_list},
            )

    safe_args: dict[str, Any] = dict(args) if isinstance(args, dict) else {}

    try:
        result = handler(clean_name, safe_args)
        if inspect.isawaitable(result):
            result = await result
    except Exception as exc:
        return error_mcp_result(
            clean_name,
            "TOOL_EXECUTION_ERROR",
            str(exc) or type(exc).__name__,
        )

    if isinstance(result, dict) and isinstance(result.get("content"), list):
        return result

    if isinstance(result, dict) and isinstance(result.get("ok"), bool):
        return {
            "content": [{"type": "text", "text": json.dumps(result, default=str)}],
            **({"isError": True} if result["ok"] is False else {}),
        }

    if isinstance(result, dict):
        return ok_mcp_result(clean_name, "Completed", result)

    return ok_mcp_result(clean_name, "Completed", {"result": result})


def _normalize_pack_key(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    slug = re.sub(r"[\s_]+", "-", value.strip().lower())
    slug = re.sub(r"-+", "-", slug).strip("-")
    return slug


def _bounded_levenshtein(a: str, b: str, max_dist: int = 3) -> int:
    m, n = len(a), len(b)
    if abs(m - n) > max_dist:
        return max_dist + 1
    if m == 0:
        return n
    if n == 0:
        return m
    prev = list(range(n + 1))
    curr = [0] * (n + 1)
    for i in range(1, m + 1):
        curr[0] = i
        row_min = i
        ca = a[i - 1]
        for j in range(1, n + 1):
            cost = 0 if ca == b[j - 1] else 1
            val = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
            curr[j] = val
            if val < row_min:
                row_min = val
        if row_min > max_dist:
            return max_dist + 1
        prev, curr = curr, prev
    return prev[n]


_RESERVED_PACK_SLUGS = frozenset({"core", "all", "none"})


def _suggest_pack_slugs(query: Any, slugs: Sequence[str], limit: int = 4) -> list[str]:
    q = _normalize_pack_key(query)[:64]
    if not q:
        return list(slugs[:limit])
    within = [s for s in slugs if q in s or s in q]
    prefix_len = min(4, len(q))
    prefix = [
        s for s in slugs if s not in within and len(q) >= 2 and s[:prefix_len] == q[:prefix_len]
    ]
    scored: list[tuple[int, str]] = []
    for s in slugs:
        if s in within or s in prefix:
            continue
        cap = min(16, max(2, int(max(len(q), len(s)) * 0.4)))
        dist = _bounded_levenshtein(q, s, cap)
        if dist <= cap:
            scored.append((dist, s))
    scored.sort(key=lambda pair: (pair[0], pair[1]))
    return (within + prefix + [s for _, s in scored])[:limit]


class PackAwareMcpRegistry:
    """
    Script-first, budget-gated MCP tool registry with dynamic opt-in tool packs.
    Harvested from permitzip/mutinybim (Apache-2.0).
    """

    def __init__(
        self,
        *,
        core_tools: Sequence[dict[str, Any]] = (),
        packs: Sequence[dict[str, Any]] = (),
        initial_packs: str | Sequence[str] = "none",
        max_core_tools: int = DEFAULT_CORE_TOOL_BUDGET,
        enable_pack_tool_name: str = DEFAULT_ENABLE_PACK_TOOL,
        enforce_budget: bool = True,
        on_tools_changed: Callable[[dict[str, Any]], Any] | None = None,
    ) -> None:
        if not isinstance(max_core_tools, int) or isinstance(max_core_tools, bool) or max_core_tools < 1:
            raise ValueError('[create_pack_aware_mcp_registry] "max_core_tools" must be a positive integer.')
        if not isinstance(core_tools, Sequence) or isinstance(core_tools, (str, bytes, bytearray)):
            raise ValueError('[create_pack_aware_mcp_registry] "core_tools" must be a sequence of tool dicts.')
        if not isinstance(packs, Sequence) or isinstance(packs, (str, bytes, bytearray)):
            raise ValueError('[create_pack_aware_mcp_registry] "packs" must be a sequence of pack dicts.')

        control_name = (
            enable_pack_tool_name.strip()
            if isinstance(enable_pack_tool_name, str) and enable_pack_tool_name.strip()
            else DEFAULT_ENABLE_PACK_TOOL
        )
        self.max_core_tools = max_core_tools
        self._on_tools_changed = on_tools_changed

        self._core_tools: list[dict[str, Any]] = []
        self._core_tool_map: dict[str, dict[str, Any]] = {}
        for raw in core_tools:
            tool = _normalize_tool_entry(raw)
            if tool["name"] in self._core_tool_map:
                raise ValueError(f'[create_pack_aware_mcp_registry] Duplicate core tool name: "{tool["name"]}".')
            if tool["name"] == control_name:
                raise ValueError(
                    f'[create_pack_aware_mcp_registry] Core tool "{tool["name"]}" collides with enable_pack_tool_name.'
                )
            self._core_tool_map[tool["name"]] = tool
            self._core_tools.append(tool)

        self._packs: list[dict[str, Any]] = []
        self._packs_by_slug: dict[str, dict[str, Any]] = {}
        self._alias_to_slug: dict[str, str] = {}
        self._tool_to_pack_slug: dict[str, str] = {}
        self._pack_tool_map: dict[str, dict[str, Any]] = {}

        for raw_pack in packs:
            if not isinstance(raw_pack, dict):
                raise ValueError("[create_pack_aware_mcp_registry] Each pack must be a dict.")
            slug = _normalize_pack_key(raw_pack.get("slug") or raw_pack.get("id"))
            if not slug:
                raise ValueError('[create_pack_aware_mcp_registry] Every pack requires a non-empty "slug" or "id".')
            if slug in _RESERVED_PACK_SLUGS:
                raise ValueError(f'[create_pack_aware_mcp_registry] Reserved pack slug is forbidden: "{slug}".')
            if slug in self._packs_by_slug:
                raise ValueError(f'[create_pack_aware_mcp_registry] Duplicate pack slug: "{slug}".')
            raw_tools = raw_pack.get("tools")
            if not isinstance(raw_tools, (list, tuple)):
                raise ValueError(f'[create_pack_aware_mcp_registry] Pack "{slug}" must define a "tools" sequence.')

            pack_tools: list[dict[str, Any]] = []
            for raw_tool in raw_tools:
                tool = _normalize_tool_entry(raw_tool)
                tname = tool["name"]
                if tname in self._core_tool_map:
                    raise ValueError(f'[create_pack_aware_mcp_registry] Pack "{slug}" repeats core tool "{tname}".')
                if tname == control_name:
                    raise ValueError(f'[create_pack_aware_mcp_registry] Pack "{slug}" collides with control tool "{control_name}".')
                if tname in self._tool_to_pack_slug:
                    raise ValueError(
                        f'[create_pack_aware_mcp_registry] Tool "{tname}" is declared in both "{self._tool_to_pack_slug[tname]}" and "{slug}".'
                    )
                self._tool_to_pack_slug[tname] = slug
                self._pack_tool_map[tname] = tool
                pack_tools.append(tool)

            raw_aliases = [slug, raw_pack.get("id"), raw_pack.get("slug")]
            extra_aliases = raw_pack.get("aliases")
            if isinstance(extra_aliases, (list, tuple)):
                raw_aliases.extend(extra_aliases)
            unique_aliases = list(dict.fromkeys(a for a in (_normalize_pack_key(x) for x in raw_aliases) if a))
            for alias in unique_aliases:
                if alias in _RESERVED_PACK_SLUGS:
                    raise ValueError(
                        f'[create_pack_aware_mcp_registry] Reserved pack alias "{alias}" is forbidden on pack "{slug}".'
                    )
                existing = self._alias_to_slug.get(alias)
                if existing is not None and existing != slug:
                    raise ValueError(
                        f'[create_pack_aware_mcp_registry] Pack alias "{alias}" conflicts between "{existing}" and "{slug}".'
                    )
                self._alias_to_slug[alias] = slug

            normalized_pack = {
                "id": str(raw_pack.get("id") or slug),
                "slug": slug,
                "purpose": str(raw_pack.get("purpose") or ""),
                "aliases": unique_aliases,
                "tools": pack_tools,
            }
            self._packs_by_slug[slug] = normalized_pack
            self._packs.append(normalized_pack)

        enable_all_initially = initial_packs == "all"
        self._enabled_slugs: set[str] = set()
        if enable_all_initially:
            for p in self._packs:
                self._enabled_slugs.add(p["slug"])
        elif isinstance(initial_packs, (list, tuple, set)):
            for entry in initial_packs:
                resolved = self._alias_to_slug.get(_normalize_pack_key(entry))
                if not resolved:
                    known = ", ".join(p["slug"] for p in self._packs) or "(none)"
                    raise ValueError(
                        f'[create_pack_aware_mcp_registry] Unknown initial pack "{entry}". Available packs: {known}.'
                    )
                self._enabled_slugs.add(resolved)
        elif initial_packs not in ("none", None):
            raise ValueError(
                '[create_pack_aware_mcp_registry] "initial_packs" must be "none", "all", or a sequence of pack slugs.'
            )

        self._control_tool_included = len(self._packs) > 0 and not enable_all_initially
        self._control_tool_def: dict[str, Any] | None = (
            define_mcp_tool(
                name=control_name,
                title="Enable Optional Tool Pack",
                description=(
                    "List available opt-in MCP tool packs (call with no arguments) or enable a "
                    "named pack for the current session so its tools appear in tools/list."
                ),
                input_schema={
                    "type": "object",
                    "properties": {
                        "pack": {
                            "type": "string",
                            "description": (
                                f"Pack slug or alias to enable ({', '.join(p['slug'] for p in self._packs)}). "
                                "Omit to list available packs."
                            ),
                        },
                        "family": {
                            "type": "string",
                            "description": 'Alias for "pack".',
                        },
                    },
                    "additionalProperties": False,
                },
                read_only_hint=False,
                destructive_hint=False,
                idempotent_hint=True,
                open_world_hint=False,
            )
            if self._control_tool_included
            else None
        )
        self.enable_pack_tool_name: str | None = control_name if self._control_tool_included else None
        initial_enabled_tools = (
            0
            if enable_all_initially
            else sum(len(self._packs_by_slug[s]["tools"]) for s in self._enabled_slugs)
        )
        self._total_default_count = (
            len(self._core_tools)
            + (1 if self._control_tool_included else 0)
            + initial_enabled_tools
        )

        if enforce_budget and self._total_default_count > self.max_core_tools:
            raise ValueError(
                f"[create_pack_aware_mcp_registry] Core tool budget exceeded: "
                f"{self._total_default_count} default tools exceeds max_core_tools={self.max_core_tools}."
            )

    def _notify_changed(self, event: dict[str, Any]) -> None:
        if not callable(self._on_tools_changed):
            return
        try:
            self._on_tools_changed(event)
        except Exception:
            pass

    def resolve_pack(self, name_or_alias: Any) -> dict[str, Any] | None:
        key = _normalize_pack_key(name_or_alias)
        if not key:
            return None
        slug = self._alias_to_slug.get(key)
        pack = self._packs_by_slug.get(slug) if slug else None
        return copy.deepcopy(pack) if pack is not None else None

    def list_tools(self) -> list[dict[str, Any]]:
        out = [copy.deepcopy(t) for t in self._core_tools]
        if self._control_tool_def is not None:
            out.append(copy.deepcopy(self._control_tool_def))
        for pack in self._packs:
            if pack["slug"] in self._enabled_slugs:
                out.extend(copy.deepcopy(t) for t in pack["tools"])
        return out

    def is_tool_active(self, tool_name: str) -> bool:
        if tool_name in self._core_tool_map:
            return True
        if self._control_tool_def is not None and tool_name == self.enable_pack_tool_name:
            return True
        pack_slug = self._tool_to_pack_slug.get(tool_name)
        return bool(pack_slug and pack_slug in self._enabled_slugs)

    def get_tool_definition(self, tool_name: str) -> dict[str, Any] | None:
        if tool_name in self._core_tool_map:
            return copy.deepcopy(self._core_tool_map[tool_name])
        if self._control_tool_def is not None and tool_name == self.enable_pack_tool_name:
            return copy.deepcopy(self._control_tool_def)
        pack_slug = self._tool_to_pack_slug.get(tool_name)
        if pack_slug and pack_slug in self._enabled_slugs:
            tool_def = self._pack_tool_map.get(tool_name)
            return copy.deepcopy(tool_def) if tool_def is not None else None
        return None

    def get_pack_for_tool(self, tool_name: str) -> str | None:
        return self._tool_to_pack_slug.get(tool_name)

    def enable_pack(self, name_or_alias: Any) -> dict[str, Any]:
        pack = self.resolve_pack(name_or_alias)
        if pack is None:
            slugs = [p["slug"] for p in self._packs]
            suggestions = _suggest_pack_slugs(name_or_alias, slugs)
            req_str = name_or_alias if isinstance(name_or_alias, str) else ""
            near_part = f" Near: {', '.join(suggestions)}." if suggestions else ""
            return {
                "ok": False,
                "error": "UNKNOWN_PACK",
                "requested": req_str,
                "suggestions": suggestions,
                "available_packs": slugs,
                "message": f'Unknown tool pack "{req_str}".{near_part} Available: {", ".join(slugs) or "(none)"}.',
                "list_changed": False,
            }
        already = pack["slug"] in self._enabled_slugs
        tool_names = [t["name"] for t in pack["tools"]]
        if not already:
            self._enabled_slugs.add(pack["slug"])
            self._notify_changed({"action": "enable", "pack": pack["slug"], "tools": tool_names})
        return {
            "ok": True,
            "pack": pack["slug"],
            "newly_enabled": not already,
            "already_enabled": already,
            "tools_added": [] if already else tool_names,
            "pack_tools": tool_names,
            "active_tool_count": len(self.list_tools()),
            "list_changed": not already,
        }

    def disable_pack(self, name_or_alias: Any) -> dict[str, Any]:
        pack = self.resolve_pack(name_or_alias)
        if pack is None:
            slugs = [p["slug"] for p in self._packs]
            suggestions = _suggest_pack_slugs(name_or_alias, slugs)
            req_str = name_or_alias if isinstance(name_or_alias, str) else ""
            near_part = f" Near: {', '.join(suggestions)}." if suggestions else ""
            return {
                "ok": False,
                "error": "UNKNOWN_PACK",
                "requested": req_str,
                "suggestions": suggestions,
                "available_packs": slugs,
                "message": f'Unknown tool pack "{req_str}".{near_part} Available: {", ".join(slugs) or "(none)"}.',
                "list_changed": False,
            }
        was_enabled = pack["slug"] in self._enabled_slugs
        if was_enabled:
            self._enabled_slugs.remove(pack["slug"])
            self._notify_changed(
                {"action": "disable", "pack": pack["slug"], "tools": [t["name"] for t in pack["tools"]]}
            )
        return {
            "ok": True,
            "pack": pack["slug"],
            "newly_disabled": was_enabled,
            "active_tool_count": len(self.list_tools()),
            "list_changed": was_enabled,
        }

    def handle_control_tool(self, args: dict[str, Any] | None = None) -> dict[str, Any]:
        safe_args = dict(args) if isinstance(args, dict) else {}
        if "pack" in safe_args and safe_args["pack"] is not None:
            requested = safe_args["pack"]
        elif "family" in safe_args and safe_args["family"] is not None:
            requested = safe_args["family"]
        else:
            requested = None
        ctrl = self.enable_pack_tool_name or DEFAULT_ENABLE_PACK_TOOL
        if requested is not None and not isinstance(requested, str):
            return {
                "list_changed": False,
                "result": error_mcp_result(ctrl, "INVALID_ARGUMENTS", 'Argument "pack" must be a string.'),
            }
        if requested is None or not requested.strip():
            lines = [
                f"- {p['slug']} ({len(p['tools'])} tools, {'enabled' if p['slug'] in self._enabled_slugs else 'off'})"
                + (f": {p['purpose']}" if p["purpose"] else "")
                for p in self._packs
            ]
            return {
                "list_changed": False,
                "result": ok_mcp_result(
                    ctrl,
                    f"Available tool packs ({len(self._packs)}):\n" + "\n".join(lines),
                    {
                        "packs": [
                            {
                                "slug": p["slug"],
                                "id": p["id"],
                                "purpose": p["purpose"],
                                "enabled": p["slug"] in self._enabled_slugs,
                                "toolCount": len(p["tools"]),
                                "tools": [t["name"] for t in p["tools"]],
                            }
                            for p in self._packs
                        ],
                        "activeToolCount": len(self.list_tools()),
                    },
                ),
            }
        outcome = self.enable_pack(requested)
        if not outcome["ok"]:
            return {
                "list_changed": False,
                "result": error_mcp_result(
                    ctrl,
                    outcome["error"],
                    outcome["message"],
                    {
                        "requested": outcome["requested"],
                        "suggestions": outcome["suggestions"],
                        "availablePacks": outcome["available_packs"],
                    },
                ),
            }
        summary = (
            f'Enabled tool pack "{outcome["pack"]}" (+{len(outcome["tools_added"])} tools; {outcome["active_tool_count"]} active).'
            if outcome["newly_enabled"]
            else f'Tool pack "{outcome["pack"]}" is already enabled ({outcome["active_tool_count"]} active).'
        )
        wire_data = {
            "ok": True,
            "pack": outcome["pack"],
            "newlyEnabled": outcome["newly_enabled"],
            "alreadyEnabled": outcome["already_enabled"],
            "toolsAdded": outcome["tools_added"],
            "packTools": outcome["pack_tools"],
            "activeToolCount": outcome["active_tool_count"],
            "listChanged": outcome["list_changed"],
        }
        return {
            "list_changed": outcome["list_changed"],
            "result": ok_mcp_result(ctrl, summary, wire_data),
        }

    def assert_core_tool_budget(self) -> dict[str, Any]:
        violations: list[str] = []
        if self._total_default_count > self.max_core_tools:
            violations.append(
                f"Default tool list ({self._total_default_count}) exceeds max_core_tools ({self.max_core_tools})."
            )
        return {
            "ok": len(violations) == 0,
            "core_count": len(self._core_tools),
            "control_tool_included": self._control_tool_included,
            "total_default_count": self._total_default_count,
            "max_core_tools": self.max_core_tools,
            "pack_count": len(self._packs),
            "total_registered_tools": (
                len(self._core_tools)
                + (1 if self._control_tool_included else 0)
                + len(self._pack_tool_map)
            ),
            "violations": violations,
        }

    def get_state(self) -> dict[str, Any]:
        return {
            "max_core_tools": self.max_core_tools,
            "core_tools": [t["name"] for t in self._core_tools],
            "enable_pack_tool_name": self.enable_pack_tool_name,
            "enabled_packs": sorted(self._enabled_slugs),
            "available_packs": [p["slug"] for p in self._packs],
            "active_tools": [t["name"] for t in self.list_tools()],
        }


def create_pack_aware_mcp_registry(
    *,
    core_tools: Sequence[dict[str, Any]] = (),
    packs: Sequence[dict[str, Any]] = (),
    initial_packs: str | Sequence[str] = "none",
    max_core_tools: int = DEFAULT_CORE_TOOL_BUDGET,
    enable_pack_tool_name: str = DEFAULT_ENABLE_PACK_TOOL,
    enforce_budget: bool = True,
    on_tools_changed: Callable[[dict[str, Any]], Any] | None = None,
) -> PackAwareMcpRegistry:
    """Create a script-first, budget-gated MCP tool registry with dynamic opt-in tool packs."""
    return PackAwareMcpRegistry(
        core_tools=core_tools,
        packs=packs,
        initial_packs=initial_packs,
        max_core_tools=max_core_tools,
        enable_pack_tool_name=enable_pack_tool_name,
        enforce_budget=enforce_budget,
        on_tools_changed=on_tools_changed,
    )


async def dispatch_pack_aware_mcp_tool(
    registry: PackAwareMcpRegistry,
    handler: Callable[[str, dict[str, Any]], Any],
    name: str,
    args: dict[str, Any] | None = None,
    *,
    validate_args: bool = True,
    notify_list_changed: Callable[[], Any] | None = None,
) -> dict[str, Any]:
    """Dispatch an MCP tool call against a PackAwareMcpRegistry with dynamic pack enablement."""
    clean_name = name.strip() if isinstance(name, str) else ""
    if registry.enable_pack_tool_name and clean_name == registry.enable_pack_tool_name:
        ctrl = registry.handle_control_tool(args)
        if ctrl["list_changed"] and callable(notify_list_changed):
            try:
                res = notify_list_changed()
                if inspect.isawaitable(res):
                    await res
            except Exception:
                pass
        return ctrl["result"]

    tool_def = registry.get_tool_definition(clean_name)
    if tool_def is None:
        disabled_pack = registry.get_pack_for_tool(clean_name)
        if disabled_pack is not None:
            enable_tool = registry.enable_pack_tool_name or DEFAULT_ENABLE_PACK_TOOL
            return error_mcp_result(
                clean_name,
                "PACK_NOT_ENABLED",
                f'Tool "{clean_name}" belongs to opt-in pack "{disabled_pack}", which is not enabled. '
                f'Call {enable_tool}({{"pack": "{disabled_pack}"}}) first.',
                {"pack": disabled_pack, "enableTool": enable_tool},
            )
        return error_mcp_result(clean_name or "mcp", "UNKNOWN_TOOL", f"Unknown tool: {clean_name or '<empty>'}")

    if validate_args:
        validation = validate_tool_args(tool_def, args)
        if not validation["valid"]:
            missing_list = validation["missing"]
            return error_mcp_result(
                clean_name,
                "INVALID_ARGUMENTS",
                f"Missing required argument(s) for {clean_name}: {', '.join(missing_list)}",
                {"missing": missing_list},
            )

    safe_args: dict[str, Any] = dict(args) if isinstance(args, dict) else {}
    try:
        result = handler(clean_name, safe_args)
        if inspect.isawaitable(result):
            result = await result
    except Exception as exc:
        return error_mcp_result(
            clean_name,
            "TOOL_EXECUTION_ERROR",
            str(exc) or type(exc).__name__,
        )

    if isinstance(result, dict) and isinstance(result.get("content"), list):
        return result
    if isinstance(result, dict) and isinstance(result.get("ok"), bool):
        return {
            "content": [{"type": "text", "text": json.dumps(result, default=str)}],
            **({"isError": True} if result["ok"] is False else {}),
        }
    if isinstance(result, dict):
        return ok_mcp_result(clean_name, "Completed", result)
    return ok_mcp_result(clean_name, "Completed", {"result": result})
