"""
Schema & Payload Validation Lego Bricks (`INV-LEGO-01`, `INV-LEGO-20`).

Zero external dependencies: imports cleanly in bare Python 3.11+ stdlib while supporting
both JSON Schema Draft-7/2020-12 dicts and duck-typed Pydantic v2 (`model_validate`) /
Pydantic v1 (`parse_obj`) models. Never raises on untrusted payloads.
"""

from __future__ import annotations

import copy
import datetime
from decimal import Decimal, InvalidOperation
import inspect
import ipaddress
import math
import re
import uuid
from collections.abc import Mapping, Sequence
from typing import Any
from urllib.parse import urlsplit

from krusch_toolkit.fastapi_app import error_envelope, ok_envelope

__all__ = [
    "validate_json_schema",
    "validate_payload",
]

_FORBIDDEN_OBJECT_KEYS = frozenset({"__proto__", "constructor", "prototype"})
_VALID_JSON_TYPES = frozenset({"object", "array", "string", "number", "integer", "boolean", "null"})
_EMAIL_LOCAL_ALLOWED = frozenset(
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.!#$%&'*+/=?^_`{|}~-"
)
_SLUG_ALLOWED = frozenset("abcdefghijklmnopqrstuvwxyz0123456789")
_HEX_DIGITS = frozenset("0123456789abcdefABCDEF")


class _SchemaBailoutError(Exception):
    """Internal control-flow signal for structural bailouts (cycles, depth, malformed schema)."""

    def __init__(self, code: str, message: str, path: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.path = path


def _is_valid_json_int(val: Any) -> bool:
    """Strictly distinguish Python `int` from `bool` (`isinstance(True, int)` is True in Python)."""
    return isinstance(val, int) and not isinstance(val, bool)


def _is_valid_json_number(val: Any) -> bool:
    """Reject `bool`, `NaN`, and `±Infinity` while handling arbitrary-precision `int` safely."""
    if isinstance(val, bool):
        return False
    if isinstance(val, int):
        return True
    if isinstance(val, float):
        return not (math.isnan(val) or math.isinf(val))
    return False


def _json_equals(left: Any, right: Any) -> bool:
    """Compare two JSON values without conflating `True == 1` or `False == 0`."""
    if isinstance(left, bool) != isinstance(right, bool):
        return False
    if left is None or right is None:
        return left is right
    if _is_valid_json_number(left) and _is_valid_json_number(right):
        return left == right
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(_json_equals(a, b) for a, b in zip(left, right, strict=True))
    if isinstance(left, Mapping) and isinstance(right, Mapping):
        if set(left.keys()) != set(right.keys()):
            return False
        return all(_json_equals(left[k], right[k]) for k in left)
    return type(left) is type(right) and left == right


def _check_format(fmt: str, value: str) -> bool:
    """Deterministic, zero-backtracking ReDoS-safe format validators."""
    if fmt == "email":
        if len(value) < 3 or len(value) > 254:
            return False
        if any(ord(ch) <= 32 or ord(ch) == 127 for ch in value):
            return False
        if value.count("@") != 1:
            return False
        local, domain = value.split("@")
        if not (1 <= len(local) <= 64) or local.startswith(".") or local.endswith(".") or ".." in local:
            return False
        if not all(ch in _EMAIL_LOCAL_ALLOWED for ch in local):
            return False
        if not (3 <= len(domain) <= 253) or "." not in domain:
            return False
        labels = domain.split(".")
        for label in labels:
            if not (1 <= len(label) <= 63) or label.startswith("-") or label.endswith("-"):
                return False
            if not all(ch.isalnum() or ch == "-" for ch in label):
                return False
        return len(labels[-1]) >= 2 and labels[-1].isalpha()

    if fmt == "uuid":
        if len(value) != 36:
            return False
        for idx, ch in enumerate(value):
            if idx in {8, 13, 18, 23}:
                if ch != "-":
                    return False
            elif ch not in _HEX_DIGITS:
                return False
        try:
            uuid.UUID(value)
            return True
        except ValueError:
            return False

    if fmt == "url":
        if not value or len(value) > 4096 or any(ord(ch) <= 32 or ord(ch) == 127 for ch in value):
            return False
        try:
            parts = urlsplit(value)
            port = parts.port
        except ValueError:
            return False
        if port is not None and not (1 <= port <= 65535):
            return False
        return parts.scheme.lower() in {"http", "https"} and bool(parts.netloc) and bool(parts.hostname)

    if fmt == "iso-date":
        # Enforce strict YYYY-MM-DD shape before calendar check via date.fromisoformat
        if len(value) != 10 or value[4] != "-" or value[7] != "-":
            return False
        if not (value[0:4].isdigit() and value[5:7].isdigit() and value[8:10].isdigit()):
            return False
        try:
            datetime.date.fromisoformat(value)
            return True
        except ValueError:
            return False

    if fmt == "iso-datetime":
        if not (20 <= len(value) <= 64):
            return False
        if (
            value[4] != "-"
            or value[7] != "-"
            or value[10] not in ("T", "t")
            or value[13] != ":"
            or value[16] != ":"
        ):
            return False
        if not (
            value[0:4].isdigit()
            and value[5:7].isdigit()
            and value[8:10].isdigit()
            and value[11:13].isdigit()
            and value[14:16].isdigit()
            and value[17:19].isdigit()
        ):
            return False
        rest = value[19:]
        if rest.startswith("."):
            frac_end = 1
            while frac_end < len(rest) and rest[frac_end].isdigit():
                frac_end += 1
            if frac_end == 1 or (frac_end - 1) > 9:
                return False
            tz_part = rest[frac_end:]
        else:
            tz_part = rest
        if tz_part in ("Z", "z"):
            normalized = f"{value[:-1]}+00:00"
        elif (
            len(tz_part) == 6
            and tz_part[0] in ("+", "-")
            and tz_part[1:3].isdigit()
            and tz_part[3] == ":"
            and tz_part[4:6].isdigit()
        ):
            tz_hh = int(tz_part[1:3])
            tz_mm = int(tz_part[4:6])
            if tz_hh > 23 or tz_mm > 59:
                return False
            normalized = f"{value[:10]}T{value[11:]}"
        else:
            return False
        try:
            datetime.datetime.fromisoformat(f"{normalized[:10]}T{normalized[11:]}")
            return True
        except ValueError:
            return False

    if fmt == "ipv4":
        try:
            addr = ipaddress.IPv4Address(value)
            return str(addr) == value
        except ValueError:
            return False

    if fmt == "slug":
        if not (1 <= len(value) <= 256):
            return False
        segments = value.split("-")
        return all(seg and all(ch in _SLUG_ALLOWED for ch in seg) for seg in segments)

    # Unrecognized custom format names pass without throwing (JSON Schema standard annotation behavior)
    return True


def _matches_single_type(expected_type: str, val: Any) -> bool:
    if expected_type == "null":
        return val is None
    if expected_type == "boolean":
        return isinstance(val, bool)
    if expected_type == "integer":
        return _is_valid_json_int(val)
    if expected_type == "number":
        return _is_valid_json_number(val)
    if expected_type == "string":
        return isinstance(val, str)
    if expected_type == "array":
        return isinstance(val, list)
    if expected_type == "object":
        return isinstance(val, Mapping)
    return False


def _try_coerce_value(expected_types: Sequence[str], val: Any) -> Any:
    """Attempt deterministic scalar/tuple coercion only when `coerce=True`."""
    for target in expected_types:
        if target == "integer" and isinstance(val, str):
            stripped = val.strip()
            if stripped and (stripped.isdigit() or (stripped[0] in "+-" and stripped[1:].isdigit())):
                try:
                    return int(stripped)
                except ValueError:
                    pass
        elif target == "number" and isinstance(val, str):
            stripped = val.strip()
            if stripped:
                try:
                    parsed = float(stripped)
                    if not (math.isnan(parsed) or math.isinf(parsed)):
                        return parsed
                except ValueError:
                    pass
        elif target == "boolean" and isinstance(val, str):
            lowered = val.strip().lower()
            if lowered == "true":
                return True
            if lowered == "false":
                return False
        elif target == "string" and _is_valid_json_number(val):
            return str(val)
        elif target == "array" and isinstance(val, tuple):
            return list(val)
    return val


def _sanitize_untyped_value(
    val: Any,
    path: str,
    depth: int,
    max_depth: int,
    active_payload_ids: set[int],
) -> Any:
    """Enforce cycle detection, `max_depth`, finiteness, and prototype-key stripping on unschematized subtrees."""
    if depth > max_depth:
        raise _SchemaBailoutError(
            "SCHEMA_MAX_DEPTH",
            f"Maximum schema validation depth ({max_depth}) exceeded at {path}",
            path,
        )

    if isinstance(val, float) and (math.isnan(val) or math.isinf(val)):
        raise _SchemaBailoutError(
            "VALIDATION_ERROR",
            f"Number must be finite (not NaN or Infinity) at {path}",
            path,
        )

    if isinstance(val, Mapping):
        obj_id = id(val)
        if obj_id in active_payload_ids:
            raise _SchemaBailoutError(
                "SCHEMA_CIRCULAR_REF",
                f"Circular reference detected in payload at {path}",
                path,
            )
        active_payload_ids.add(obj_id)
        try:
            out: dict[str, Any] = {}
            for raw_key, item in val.items():
                if raw_key in _FORBIDDEN_OBJECT_KEYS:
                    continue
                key_str = raw_key if isinstance(raw_key, str) else str(raw_key)
                if key_str in _FORBIDDEN_OBJECT_KEYS:
                    continue
                out[key_str] = _sanitize_untyped_value(
                    item,
                    f"{path}.{key_str}",
                    depth + 1,
                    max_depth,
                    active_payload_ids,
                )
            return out
        finally:
            active_payload_ids.discard(obj_id)

    if isinstance(val, (list, tuple, set, frozenset)):
        obj_id = id(val)
        if obj_id in active_payload_ids:
            raise _SchemaBailoutError(
                "SCHEMA_CIRCULAR_REF",
                f"Circular reference detected in payload at {path}",
                path,
            )
        active_payload_ids.add(obj_id)
        try:
            cleaned = [
                _sanitize_untyped_value(item, f"{path}[{idx}]", depth + 1, max_depth, active_payload_ids)
                for idx, item in enumerate(val)
            ]
            if isinstance(val, list):
                return cleaned
            if isinstance(val, tuple):
                if type(val) is tuple:
                    return tuple(cleaned)
                make_fn = getattr(type(val), "_make", None)
                if hasattr(val, "_fields") and callable(make_fn):
                    try:
                        return make_fn(cleaned)
                    except Exception:
                        return tuple(cleaned)
                try:
                    return type(val)(cleaned)
                except Exception:
                    return tuple(cleaned)
            try:
                return set(cleaned) if isinstance(val, set) else frozenset(cleaned)
            except TypeError as exc:
                raise _SchemaBailoutError("VALIDATION_ERROR", str(exc), path) from exc
        finally:
            active_payload_ids.discard(obj_id)

    return val


def _is_exact_multiple(current: int | float, multiple_of: int | float) -> bool:
    if isinstance(current, int) and isinstance(multiple_of, int):
        return current % multiple_of == 0
    try:
        d_cur = Decimal(str(current))
        d_mul = Decimal(str(multiple_of))
        if not d_cur.is_finite() or not d_mul.is_finite() or d_mul == 0:
            return False
        cur_t = d_cur.as_tuple()
        mul_t = d_mul.as_tuple()
        if not isinstance(cur_t.exponent, int) or not isinstance(mul_t.exponent, int):
            return False
        cur_int = int("".join(str(d) for d in cur_t.digits)) if cur_t.digits else 0
        mul_int = int("".join(str(d) for d in mul_t.digits)) if mul_t.digits else 0
        if mul_int == 0:
            return False
        if cur_int == 0:
            return True
        shift = cur_t.exponent - mul_t.exponent
        if shift >= 0:
            return ((cur_int % mul_int) * pow(10, shift, mul_int)) % mul_int == 0
        if cur_int % mul_int != 0:
            return False
        quot = cur_int // mul_int
        need_zeros = -shift
        if need_zeros <= 10000:
            return (quot % (10 ** need_zeros)) == 0
        s_quot = str(quot)
        return len(s_quot) > need_zeros and s_quot.endswith("0" * need_zeros)
    except (InvalidOperation, ZeroDivisionError, ValueError):
        return False


def _value_changed(before: Any, after: Any) -> bool:
    if type(before) is not type(after):
        return True
    if isinstance(before, float) and math.isnan(before) and math.isnan(after):
        return False
    return bool(before != after)


def _merge_branch_override(
    overrides: dict[str, Any],
    original_val: Mapping[str, Any],
    key: str,
    candidate: Any,
) -> None:
    if key not in overrides:
        overrides[key] = candidate
        return
    if (
        key in original_val
        and _value_changed(original_val[key], candidate)
        and not _value_changed(original_val[key], overrides[key])
    ):
        overrides[key] = candidate


_SCALAR_SCHEMA_KEYWORDS: frozenset[str] = frozenset(
    {
        "type",
        "const",
        "enum",
        "minLength",
        "maxLength",
        "format",
        "pattern",
        "minimum",
        "maximum",
        "exclusiveMinimum",
        "exclusiveMaximum",
        "multipleOf",
    }
)


def _float_matches_exact_int(float_val: float, int_val: int, original_val: Any) -> bool:
    """Return True if `int_val` is the exact integer form of `float_val` from `original_val`."""
    if not _is_valid_json_int(int_val) or not isinstance(float_val, float):
        return False
    if math.isnan(float_val) or math.isinf(float_val):
        return False
    if float_val == int_val:
        return True
    if isinstance(original_val, str):
        stripped = original_val.strip()
        if stripped and (stripped.isdigit() or (stripped[0] in "+-" and stripped[1:].isdigit())):
            try:
                exact_int = int(stripped)
                return exact_int == int_val and float(exact_int) == float_val
            except (ValueError, OverflowError):
                return False
    return False


def _merge_scalar_candidate(
    original_val: Any,
    current: Any,
    branch_scalar_coerced: bool,
    candidate_val: Any,
) -> tuple[Any, bool]:
    """Merge a scalar combinator output without clobbering coercion or exact ints."""
    if _value_changed(original_val, candidate_val):
        if not branch_scalar_coerced:
            return candidate_val, True
        if _float_matches_exact_int(current, candidate_val, original_val):
            return candidate_val, True
        return current, True
    if not branch_scalar_coerced:
        return candidate_val, False
    return current, True


def _resolve_branch_additional_schemas(
    key: str,
    branch_additional_schemas_by_key: Mapping[str, list[Mapping[str, Any]]],
    branch_additional_rules: Sequence[tuple[frozenset[str], Mapping[str, Any]]],
) -> list[Mapping[str, Any]]:
    resolved = list(branch_additional_schemas_by_key.get(key, ()))
    for covered_keys, rule_schema in branch_additional_rules:
        if key not in covered_keys:
            resolved.append(rule_schema)
    return resolved


def _strip_branching_keywords(subschema: Mapping[str, Any]) -> dict[str, Any] | None:
    """Return a shallow copy excluding `anyOf`/`oneOf` keywords across nested `allOf`."""
    cleaned: dict[str, Any] = {}
    for k, v in subschema.items():
        if k in ("anyOf", "oneOf"):
            continue
        if k == "allOf" and isinstance(v, Sequence) and not isinstance(v, (str, bytes, bytearray)):
            nested = [
                stripped
                for item in v
                if isinstance(item, Mapping)
                for stripped in (_strip_branching_keywords(item),)
                if stripped is not None
            ]
            if nested:
                cleaned["allOf"] = nested
        else:
            cleaned[k] = v
    return cleaned if cleaned else None


def _check_branch_combined_constraints(
    *,
    schema: Mapping[str, Any],
    branch: Mapping[str, Any],
    original_val: Any,
    candidate_val: Any,
    current: Any,
    branch_scalar_coerced: bool,
    all_of_branches: Sequence[Mapping[str, Any]],
    selected_any_of_branch: Mapping[str, Any] | None,
    branch_declared_props: set[str],
    branch_additional_keys: set[str],
    branch_allow_additional: bool,
    branch_normalized_overrides: Mapping[str, Any],
    branch_prop_schemas: Mapping[str, list[Mapping[str, Any]]],
    branch_additional_schemas_by_key: Mapping[str, list[Mapping[str, Any]]],
    branch_additional_rules: Sequence[tuple[frozenset[str], Mapping[str, Any]]],
    branch_item_schemas: Sequence[Mapping[str, Any]],
    branch_unique_items: bool,
    b_declared: set[str],
    b_additional: set[str],
    b_allow_add: bool,
    b_prop_schemas: Mapping[str, list[Mapping[str, Any]]],
    b_add_schemas: Mapping[str, list[Mapping[str, Any]]],
    b_add_rules: Sequence[tuple[frozenset[str], Mapping[str, Any]]],
    b_item_schemas: Sequence[Mapping[str, Any]],
    b_unique_items: bool,
    enclosing_all_of: tuple[Mapping[str, Any], ...],
    path: str,
    depth: int,
    max_depth: int,
    coerce: bool,
    strip_unknown: bool,
    active_payload_ids: set[int],
    active_schema_ids: set[int],
    preserve_outer_keys: bool,
) -> tuple[bool, list[dict[str, Any]], Any, bool]:
    """
    Validate a candidate `anyOf`/`oneOf` branch combined with already-known parent
    and sibling `allOf` constraints before committing or counting the branch.
    """
    combined_issues: list[dict[str, Any]] = []

    def _check_enclosing() -> list[dict[str, Any]]:
        if not enclosing_all_of:
            return []
        enclosing_issues: list[dict[str, Any]] = []
        _validate_node(
            {"allOf": [*enclosing_all_of, branch]},
            original_val,
            path=path,
            depth=depth,
            max_depth=max_depth,
            coerce=coerce,
            strip_unknown=strip_unknown,
            active_payload_ids=active_payload_ids,
            active_schema_ids=active_schema_ids,
            issues=enclosing_issues,
            _preserve_outer_keys=preserve_outer_keys,
            _enclosing_all_of=(),
        )
        return enclosing_issues

    if isinstance(original_val, Mapping) and isinstance(candidate_val, Mapping):
        parent_props_raw = schema.get("properties")
        parent_props: Mapping[str, Any] = (
            parent_props_raw if isinstance(parent_props_raw, Mapping) else {}
        )
        parent_add_props = schema.get("additionalProperties")

        keys_to_check: set[str] = set(b_declared) | set(b_additional)
        if b_add_rules:
            for pk in (
                set(parent_props.keys())
                | branch_declared_props
                | set(branch_normalized_overrides.keys())
            ):
                if pk in _FORBIDDEN_OBJECT_KEYS:
                    continue
                if (
                    pk in original_val
                    or pk in candidate_val
                    or pk in branch_normalized_overrides
                ):
                    keys_to_check.add(pk)
                elif (
                    pk in parent_props
                    and isinstance(parent_props[pk], Mapping)
                    and "default" in parent_props[pk]
                ):
                    keys_to_check.add(pk)

        for key in keys_to_check:
            if key in _FORBIDDEN_OBJECT_KEYS:
                continue
            cand_schemas: list[Mapping[str, Any]] = [
                *b_prop_schemas.get(key, ()),
                *_resolve_branch_additional_schemas(key, b_add_schemas, b_add_rules),
            ]
            if not cand_schemas:
                continue

            parent_schemas: list[Mapping[str, Any]] = []
            if key in parent_props and isinstance(parent_props[key], Mapping):
                parent_schemas.append(parent_props[key])
            parent_schemas.extend(branch_prop_schemas.get(key, ()))
            parent_schemas.extend(
                _resolve_branch_additional_schemas(
                    key, branch_additional_schemas_by_key, branch_additional_rules
                )
            )
            if key not in parent_props and isinstance(parent_add_props, Mapping):
                parent_schemas.append(parent_add_props)

            if not parent_schemas:
                continue

            if key in original_val:
                raw_k_val = original_val[key]
            elif key in candidate_val:
                raw_k_val = candidate_val[key]
            elif key in branch_normalized_overrides:
                raw_k_val = branch_normalized_overrides[key]
            elif (
                key in parent_props
                and isinstance(parent_props[key], Mapping)
                and "default" in parent_props[key]
            ):
                raw_k_val = copy.deepcopy(parent_props[key]["default"])
            else:
                continue

            k_issues: list[dict[str, Any]] = []
            _validate_node(
                {"allOf": [*parent_schemas, *cand_schemas]},
                raw_k_val,
                path=f"{path}.{key}",
                depth=depth + 1,
                max_depth=max_depth,
                coerce=coerce,
                strip_unknown=strip_unknown,
                active_payload_ids=active_payload_ids,
                active_schema_ids=active_schema_ids,
                issues=k_issues,
                _preserve_outer_keys=preserve_outer_keys,
            )
            if k_issues:
                combined_issues.extend(k_issues)

        # Parent object-level required, minProperties, maxProperties (defaults before checks)
        merged_obj: dict[str, Any] = {}
        for raw_k, raw_v in original_val.items():
            if not isinstance(raw_k, str):
                if not coerce:
                    continue
                key_str = str(raw_k)
            else:
                key_str = raw_k
            if key_str in _FORBIDDEN_OBJECT_KEYS:
                continue
            merged_obj[key_str] = raw_v
        for k, v in branch_normalized_overrides.items():
            if k in _FORBIDDEN_OBJECT_KEYS:
                continue
            _merge_branch_override(merged_obj, original_val, k, v)
        for k in b_declared | b_additional:
            if k in _FORBIDDEN_OBJECT_KEYS:
                continue
            if k in candidate_val:
                _merge_branch_override(merged_obj, original_val, k, candidate_val[k])
        for prop_name, prop_schema in parent_props.items():
            if prop_name in _FORBIDDEN_OBJECT_KEYS:
                continue
            if (
                prop_name not in merged_obj
                and isinstance(prop_schema, Mapping)
                and "default" in prop_schema
            ):
                merged_obj[prop_name] = copy.deepcopy(prop_schema["default"])

        required_keys = schema.get("required")
        if isinstance(required_keys, Sequence) and not isinstance(required_keys, (str, bytes)):
            for req_key in required_keys:
                if isinstance(req_key, str) and req_key not in merged_obj:
                    combined_issues.append(
                        {
                            "path": f"{path}.{req_key}",
                            "code": "REQUIRED",
                            "message": f"Missing required property '{req_key}' at {path}",
                        }
                    )

        min_props = schema.get("minProperties")
        max_props = schema.get("maxProperties")
        if _is_valid_json_int(min_props) or _is_valid_json_int(max_props):
            has_any_declared_props = (
                isinstance(parent_props_raw, Mapping)
                or bool(branch_declared_props)
                or bool(b_declared)
            )
            eff_allow_additional = (
                parent_add_props is True or branch_allow_additional or b_allow_add
            )
            own_prop_count = 0
            for key in merged_obj:
                if (
                    key in parent_props
                    or key in branch_declared_props
                    or key in b_declared
                ):
                    own_prop_count += 1
                elif parent_add_props is False:
                    continue
                elif (
                    isinstance(parent_add_props, Mapping)
                    or key in branch_additional_keys
                    or key in b_additional
                    or eff_allow_additional
                    or not (has_any_declared_props and strip_unknown)
                ):
                    own_prop_count += 1
                # Else (`preserve_outer_keys` or stripped): excluded from own_prop_count

            if _is_valid_json_int(min_props) and own_prop_count < min_props:
                combined_issues.append(
                    {
                        "path": path,
                        "code": "MIN_PROPERTIES",
                        "message": f"Object at {path} property count ({own_prop_count}) is less than minProperties ({min_props})",
                    }
                )
            if _is_valid_json_int(max_props) and own_prop_count > max_props:
                combined_issues.append(
                    {
                        "path": path,
                        "code": "MAX_PROPERTIES",
                        "message": f"Object at {path} property count ({own_prop_count}) exceeds maxProperties ({max_props})",
                    }
                )

        if combined_issues:
            return False, combined_issues, current, branch_scalar_coerced
        enclosing_issues = _check_enclosing()
        if enclosing_issues:
            return False, enclosing_issues, current, branch_scalar_coerced
        return True, [], current, branch_scalar_coerced

    if isinstance(original_val, (list, tuple)) and isinstance(candidate_val, (list, tuple)):
        parent_item_schemas: list[Mapping[str, Any]] = []
        if isinstance(schema.get("items"), Mapping):
            parent_item_schemas.append(schema["items"])
        parent_item_schemas.extend(branch_item_schemas)
        parent_unique = schema.get("uniqueItems") is True or branch_unique_items
        has_parent_array = bool(parent_item_schemas) or parent_unique
        has_branch_array = bool(b_item_schemas) or b_unique_items
        if has_parent_array and has_branch_array:
            merged_item_schemas = [*parent_item_schemas, *b_item_schemas]
            arr_check_schema: dict[str, Any] = {}
            parent_type = schema.get("type")
            if (
                isinstance(candidate_val, list)
                or isinstance(current, list)
                or parent_type == "array"
                or (
                    isinstance(parent_type, Sequence)
                    and not isinstance(parent_type, (str, bytes))
                    and "array" in parent_type
                )
            ):
                arr_check_schema["type"] = "array"
            if len(merged_item_schemas) > 1:
                arr_check_schema["items"] = {"allOf": merged_item_schemas}
            elif len(merged_item_schemas) == 1:
                arr_check_schema["items"] = merged_item_schemas[0]
            if parent_unique or b_unique_items:
                arr_check_schema["uniqueItems"] = True
            for arr_kw in ("minItems", "maxItems"):
                if arr_kw in schema:
                    arr_check_schema[arr_kw] = schema[arr_kw]
            _validate_node(
                arr_check_schema,
                original_val,
                path=path,
                depth=depth,
                max_depth=max_depth,
                coerce=coerce,
                strip_unknown=strip_unknown,
                active_payload_ids=active_payload_ids,
                active_schema_ids=active_schema_ids,
                issues=combined_issues,
                _preserve_outer_keys=preserve_outer_keys,
            )
            if combined_issues:
                return False, combined_issues, current, branch_scalar_coerced
        enclosing_issues = _check_enclosing()
        if enclosing_issues:
            return False, enclosing_issues, current, branch_scalar_coerced
        return True, [], current, branch_scalar_coerced

    test_val, test_coerced = _merge_scalar_candidate(
        original_val, current, branch_scalar_coerced, candidate_val
    )
    parent_leaf_schema = {k: v for k, v in schema.items() if k in _SCALAR_SCHEMA_KEYWORDS}
    parent_probed_val: Any = None
    parent_probed = False
    if coerce and parent_leaf_schema:
        probe_issues: list[dict[str, Any]] = []
        probe_val = _validate_node(
            parent_leaf_schema,
            original_val,
            path=path,
            depth=depth,
            max_depth=max_depth,
            coerce=True,
            strip_unknown=strip_unknown,
            active_payload_ids=active_payload_ids,
            active_schema_ids=active_schema_ids,
            issues=probe_issues,
        )
        if not probe_issues and _value_changed(original_val, probe_val):
            test_val, test_coerced = _merge_scalar_candidate(
                original_val, test_val, test_coerced, probe_val
            )
            parent_probed = True
            parent_probed_val = probe_val

    if test_coerced:
        if _value_changed(candidate_val, test_val):
            _validate_node(
                branch,
                test_val,
                path=path,
                depth=depth,
                max_depth=max_depth,
                coerce=False,
                strip_unknown=strip_unknown,
                active_payload_ids=active_payload_ids,
                active_schema_ids=active_schema_ids,
                issues=combined_issues,
            )
        if all_of_branches and _value_changed(current, test_val):
            for all_branch in all_of_branches:
                _validate_node(
                    all_branch,
                    test_val,
                    path=path,
                    depth=depth,
                    max_depth=max_depth,
                    coerce=False,
                    strip_unknown=strip_unknown,
                    active_payload_ids=active_payload_ids,
                    active_schema_ids=active_schema_ids,
                    issues=combined_issues,
                )
        if selected_any_of_branch is not None and _value_changed(current, test_val):
            _validate_node(
                selected_any_of_branch,
                test_val,
                path=path,
                depth=depth,
                max_depth=max_depth,
                coerce=False,
                strip_unknown=strip_unknown,
                active_payload_ids=active_payload_ids,
                active_schema_ids=active_schema_ids,
                issues=combined_issues,
            )
        if parent_leaf_schema and (not parent_probed or _value_changed(parent_probed_val, test_val)):
            _validate_node(
                parent_leaf_schema,
                test_val,
                path=path,
                depth=depth,
                max_depth=max_depth,
                coerce=False,
                strip_unknown=strip_unknown,
                active_payload_ids=active_payload_ids,
                active_schema_ids=active_schema_ids,
                issues=combined_issues,
            )

    if combined_issues:
        return False, combined_issues, current, branch_scalar_coerced
    enclosing_issues = _check_enclosing()
    if enclosing_issues:
        return False, enclosing_issues, current, branch_scalar_coerced
    return True, [], test_val, test_coerced


def _validate_node(
    schema: Mapping[str, Any],
    val: Any,
    *,
    path: str,
    depth: int,
    max_depth: int,
    coerce: bool,
    strip_unknown: bool,
    active_payload_ids: set[int],
    active_schema_ids: set[int],
    issues: list[dict[str, Any]],
    _preserve_outer_keys: bool = False,
    _enclosing_all_of: tuple[Mapping[str, Any], ...] = (),
    _out_declared_keys: set[str] | None = None,
    _out_additional_keys: set[str] | None = None,
    _out_allow_additional: list[bool] | None = None,
    _out_prop_schemas: dict[str, list[Mapping[str, Any]]] | None = None,
    _out_additional_schemas_by_key: dict[str, list[Mapping[str, Any]]] | None = None,
    _out_additional_rules: list[tuple[frozenset[str], Mapping[str, Any]]] | None = None,
    _out_item_schemas: list[Mapping[str, Any]] | None = None,
    _out_unique_items: list[bool] | None = None,
) -> Any:
    if depth > max_depth:
        raise _SchemaBailoutError(
            "SCHEMA_MAX_DEPTH",
            f"Maximum schema validation depth ({max_depth}) exceeded at {path}",
            path,
        )

    schema_id = id(schema)
    if schema_id in active_schema_ids:
        raise _SchemaBailoutError(
            "SCHEMA_CIRCULAR_REF",
            f"Circular reference detected in schema definition at {path}",
            path,
        )

    is_container = isinstance(val, (Mapping, list, tuple, set, frozenset))
    payload_id = id(val) if is_container else None
    if payload_id is not None and payload_id in active_payload_ids:
        raise _SchemaBailoutError(
            "SCHEMA_CIRCULAR_REF",
            f"Circular reference detected in payload at {path}",
            path,
        )

    active_schema_ids.add(schema_id)
    if payload_id is not None:
        active_payload_ids.add(payload_id)

    try:
        original_val = val
        current = val
        branch_declared_props: set[str] = set()
        branch_additional_keys: set[str] = set()
        branch_normalized_overrides: dict[str, Any] = {}
        branch_prop_schemas: dict[str, list[Mapping[str, Any]]] = {}
        branch_additional_schemas_by_key: dict[str, list[Mapping[str, Any]]] = {}
        branch_additional_rules: list[tuple[frozenset[str], Mapping[str, Any]]] = []
        branch_item_schemas: list[Mapping[str, Any]] = []
        branch_unique_items = False
        branch_allow_additional = False
        branch_had_object_match = False
        branch_scalar_coerced = False
        all_of_branches_seq: Sequence[Mapping[str, Any]] = ()
        selected_any_of_branch: Mapping[str, Any] | None = None

        # 1. `allOf` / `anyOf` / `oneOf` branch evaluation against original input
        if "allOf" in schema:
            all_of_branches = schema["allOf"]
            if (
                not isinstance(all_of_branches, Sequence)
                or isinstance(all_of_branches, (str, bytes, bytearray))
                or len(all_of_branches) == 0
                or not all(isinstance(branch, Mapping) for branch in all_of_branches)
            ):
                raise _SchemaBailoutError(
                    "INVALID_SCHEMA",
                    f"allOf at {path} must be a non-empty list of schema mappings",
                    path,
                )
            all_of_branches_seq = all_of_branches

            any_all_of_issue = False
            parent_non_branching = {
                k: v for k, v in schema.items() if k not in ("allOf", "anyOf", "oneOf")
            }
            if payload_id is not None:
                active_payload_ids.discard(payload_id)
            try:
                for idx, branch in enumerate(all_of_branches):
                    branch_enclosing_list: list[Mapping[str, Any]] = list(_enclosing_all_of)
                    if parent_non_branching:
                        branch_enclosing_list.append(parent_non_branching)
                    for sib_idx, sibling in enumerate(all_of_branches):
                        if sib_idx == idx:
                            continue
                        stripped_sib = _strip_branching_keywords(sibling)
                        if stripped_sib is not None:
                            branch_enclosing_list.append(stripped_sib)
                    b_declared: set[str] = set()
                    b_additional: set[str] = set()
                    b_allow_add: list[bool] = [False]
                    b_prop_schemas: dict[str, list[Mapping[str, Any]]] = {}
                    b_add_schemas: dict[str, list[Mapping[str, Any]]] = {}
                    b_add_rules: list[tuple[frozenset[str], Mapping[str, Any]]] = []
                    b_item_schemas: list[Mapping[str, Any]] = []
                    b_unique_items: list[bool] = [False]
                    b_issues: list[dict[str, Any]] = []
                    candidate_val = _validate_node(
                        branch,
                        original_val,
                        path=path,
                        depth=depth,
                        max_depth=max_depth,
                        coerce=coerce,
                        strip_unknown=strip_unknown,
                        active_payload_ids=active_payload_ids,
                        active_schema_ids=active_schema_ids,
                        issues=b_issues,
                        _preserve_outer_keys=True,
                        _enclosing_all_of=tuple(branch_enclosing_list),
                        _out_declared_keys=b_declared,
                        _out_additional_keys=b_additional,
                        _out_allow_additional=b_allow_add,
                        _out_prop_schemas=b_prop_schemas,
                        _out_additional_schemas_by_key=b_add_schemas,
                        _out_additional_rules=b_add_rules,
                        _out_item_schemas=b_item_schemas,
                        _out_unique_items=b_unique_items,
                    )
                    if b_issues:
                        any_all_of_issue = True
                        issues.extend(b_issues)
                    elif isinstance(original_val, Mapping) and isinstance(candidate_val, Mapping):
                        branch_had_object_match = True
                        branch_declared_props.update(b_declared)
                        branch_additional_keys.update(b_additional)
                        if b_allow_add[0]:
                            branch_allow_additional = True
                        for pk, ps_list in b_prop_schemas.items():
                            branch_prop_schemas.setdefault(pk, []).extend(ps_list)
                        for ak, as_list in b_add_schemas.items():
                            branch_additional_schemas_by_key.setdefault(ak, []).extend(as_list)
                        branch_additional_rules.extend(b_add_rules)
                        for k in b_declared | b_additional:
                            if k in candidate_val:
                                _merge_branch_override(branch_normalized_overrides, original_val, k, candidate_val[k])
                    elif isinstance(candidate_val, list):
                        branch_item_schemas.extend(b_item_schemas)
                        if b_unique_items[0]:
                            branch_unique_items = True
                        if isinstance(original_val, list):
                            if not branch_scalar_coerced:
                                current = candidate_val
                        elif not branch_scalar_coerced:
                            current = candidate_val
                            branch_scalar_coerced = True
                    else:
                        if b_unique_items[0]:
                            branch_unique_items = True
                        current, branch_scalar_coerced = _merge_scalar_candidate(
                            original_val, current, branch_scalar_coerced, candidate_val
                        )
                if (
                    branch_scalar_coerced
                    and not any_all_of_issue
                    and not isinstance(original_val, (Mapping, list))
                    and not isinstance(current, (Mapping, list))
                ):
                    for branch in all_of_branches:
                        recheck_issues: list[dict[str, Any]] = []
                        _validate_node(
                            branch,
                            current,
                            path=path,
                            depth=depth,
                            max_depth=max_depth,
                            coerce=False,
                            strip_unknown=strip_unknown,
                            active_payload_ids=active_payload_ids,
                            active_schema_ids=active_schema_ids,
                            issues=recheck_issues,
                        )
                        if recheck_issues:
                            issues.extend(recheck_issues)
            finally:
                if payload_id is not None:
                    active_payload_ids.add(payload_id)

        if "anyOf" in schema:
            any_of_branches = schema["anyOf"]
            if (
                not isinstance(any_of_branches, Sequence)
                or isinstance(any_of_branches, (str, bytes))
                or len(any_of_branches) == 0
                or not all(isinstance(branch, Mapping) for branch in any_of_branches)
            ):
                raise _SchemaBailoutError(
                    "INVALID_SCHEMA",
                    f"anyOf at {path} must be a non-empty list of schema mappings",
                    path,
                )

            matched_any = False
            branch_failures: list[list[dict[str, Any]]] = []
            # Temporarily release current container from active_payload_ids while re-validating same node
            if payload_id is not None:
                active_payload_ids.discard(payload_id)
            try:
                for branch in any_of_branches:
                    candidate_issues: list[dict[str, Any]] = []
                    b_declared: set[str] = set()
                    b_additional: set[str] = set()
                    b_allow_add: list[bool] = [False]
                    b_prop_schemas: dict[str, list[Mapping[str, Any]]] = {}
                    b_add_schemas: dict[str, list[Mapping[str, Any]]] = {}
                    b_add_rules: list[tuple[frozenset[str], Mapping[str, Any]]] = []
                    b_item_schemas: list[Mapping[str, Any]] = []
                    b_unique_items: list[bool] = [False]
                    candidate_val = _validate_node(
                        branch,
                        original_val,
                        path=path,
                        depth=depth,
                        max_depth=max_depth,
                        coerce=coerce,
                        strip_unknown=strip_unknown,
                        active_payload_ids=active_payload_ids,
                        active_schema_ids=active_schema_ids,
                        issues=candidate_issues,
                        _preserve_outer_keys=True,
                        _out_declared_keys=b_declared,
                        _out_additional_keys=b_additional,
                        _out_allow_additional=b_allow_add,
                        _out_prop_schemas=b_prop_schemas,
                        _out_additional_schemas_by_key=b_add_schemas,
                        _out_additional_rules=b_add_rules,
                        _out_item_schemas=b_item_schemas,
                        _out_unique_items=b_unique_items,
                    )
                    if not candidate_issues:
                        combined_ok, combined_issues, merged_scalar, merged_coerced = (
                            _check_branch_combined_constraints(
                                schema=schema,
                                branch=branch,
                                original_val=original_val,
                                candidate_val=candidate_val,
                                current=current,
                                branch_scalar_coerced=branch_scalar_coerced,
                                all_of_branches=all_of_branches_seq,
                                selected_any_of_branch=None,
                                branch_declared_props=branch_declared_props,
                                branch_additional_keys=branch_additional_keys,
                                branch_allow_additional=branch_allow_additional,
                                branch_normalized_overrides=branch_normalized_overrides,
                                branch_prop_schemas=branch_prop_schemas,
                                branch_additional_schemas_by_key=branch_additional_schemas_by_key,
                                branch_additional_rules=branch_additional_rules,
                                branch_item_schemas=branch_item_schemas,
                                branch_unique_items=branch_unique_items,
                                b_declared=b_declared,
                                b_additional=b_additional,
                                b_allow_add=b_allow_add[0],
                                b_prop_schemas=b_prop_schemas,
                                b_add_schemas=b_add_schemas,
                                b_add_rules=b_add_rules,
                                b_item_schemas=b_item_schemas,
                                b_unique_items=b_unique_items[0],
                                enclosing_all_of=_enclosing_all_of,
                                path=path,
                                depth=depth,
                                max_depth=max_depth,
                                coerce=coerce,
                                strip_unknown=strip_unknown,
                                active_payload_ids=active_payload_ids,
                                active_schema_ids=active_schema_ids,
                                preserve_outer_keys=_preserve_outer_keys,
                            )
                        )
                        if not combined_ok:
                            branch_failures.append(combined_issues)
                            continue
                        if isinstance(original_val, Mapping) and isinstance(candidate_val, Mapping):
                            branch_had_object_match = True
                            branch_declared_props.update(b_declared)
                            branch_additional_keys.update(b_additional)
                            if b_allow_add[0]:
                                branch_allow_additional = True
                            for pk, ps_list in b_prop_schemas.items():
                                branch_prop_schemas.setdefault(pk, []).extend(ps_list)
                            for ak, as_list in b_add_schemas.items():
                                branch_additional_schemas_by_key.setdefault(ak, []).extend(as_list)
                            branch_additional_rules.extend(b_add_rules)
                            for k in b_declared | b_additional:
                                if k in candidate_val:
                                    _merge_branch_override(branch_normalized_overrides, original_val, k, candidate_val[k])
                        elif isinstance(candidate_val, (list, tuple)):
                            branch_item_schemas.extend(b_item_schemas)
                            if b_unique_items[0]:
                                branch_unique_items = True
                            if isinstance(candidate_val, list):
                                current = candidate_val
                        else:
                            current = merged_scalar
                            branch_scalar_coerced = merged_coerced
                            selected_any_of_branch = branch
                        matched_any = True
                        break
                    branch_failures.append(candidate_issues)
            finally:
                if payload_id is not None:
                    active_payload_ids.add(payload_id)

            if not matched_any:
                issues.append(
                    {
                        "path": path,
                        "code": "ANY_OF_MISMATCH",
                        "message": f"Value at {path} did not match any branch in anyOf",
                        "branches": branch_failures,
                    }
                )
                return current

        if "oneOf" in schema:
            one_of_branches = schema["oneOf"]
            if (
                not isinstance(one_of_branches, Sequence)
                or isinstance(one_of_branches, (str, bytes, bytearray))
                or len(one_of_branches) == 0
                or not all(isinstance(branch, Mapping) for branch in one_of_branches)
            ):
                raise _SchemaBailoutError(
                    "INVALID_SCHEMA",
                    f"oneOf at {path} must be a non-empty list of schema mappings",
                    path,
                )

            match_count = 0
            matched_one_val: Any = original_val
            matched_one_scalar: Any = current
            matched_one_coerced = branch_scalar_coerced
            matched_one_declared: set[str] = set()
            matched_one_additional: set[str] = set()
            matched_one_allow_add = False
            matched_one_prop_schemas: dict[str, list[Mapping[str, Any]]] = {}
            matched_one_add_schemas: dict[str, list[Mapping[str, Any]]] = {}
            matched_one_add_rules: list[tuple[frozenset[str], Mapping[str, Any]]] = []
            matched_one_item_schemas: list[Mapping[str, Any]] = []
            matched_one_unique_items = False
            one_of_failures: list[list[dict[str, Any]]] = []
            if payload_id is not None:
                active_payload_ids.discard(payload_id)
            try:
                for branch in one_of_branches:
                    candidate_issues = []
                    b_declared = set()
                    b_additional = set()
                    b_allow_add = [False]
                    b_prop_schemas = {}
                    b_add_schemas = {}
                    b_add_rules = []
                    b_item_schemas = []
                    b_unique_items = [False]
                    candidate_val = _validate_node(
                        branch,
                        original_val,
                        path=path,
                        depth=depth,
                        max_depth=max_depth,
                        coerce=coerce,
                        strip_unknown=strip_unknown,
                        active_payload_ids=active_payload_ids,
                        active_schema_ids=active_schema_ids,
                        issues=candidate_issues,
                        _preserve_outer_keys=True,
                        _out_declared_keys=b_declared,
                        _out_additional_keys=b_additional,
                        _out_allow_additional=b_allow_add,
                        _out_prop_schemas=b_prop_schemas,
                        _out_additional_schemas_by_key=b_add_schemas,
                        _out_additional_rules=b_add_rules,
                        _out_item_schemas=b_item_schemas,
                        _out_unique_items=b_unique_items,
                    )
                    if not candidate_issues:
                        combined_ok, combined_issues, merged_scalar, merged_coerced = (
                            _check_branch_combined_constraints(
                                schema=schema,
                                branch=branch,
                                original_val=original_val,
                                candidate_val=candidate_val,
                                current=current,
                                branch_scalar_coerced=branch_scalar_coerced,
                                all_of_branches=all_of_branches_seq,
                                selected_any_of_branch=selected_any_of_branch,
                                branch_declared_props=branch_declared_props,
                                branch_additional_keys=branch_additional_keys,
                                branch_allow_additional=branch_allow_additional,
                                branch_normalized_overrides=branch_normalized_overrides,
                                branch_prop_schemas=branch_prop_schemas,
                                branch_additional_schemas_by_key=branch_additional_schemas_by_key,
                                branch_additional_rules=branch_additional_rules,
                                branch_item_schemas=branch_item_schemas,
                                branch_unique_items=branch_unique_items,
                                b_declared=b_declared,
                                b_additional=b_additional,
                                b_allow_add=b_allow_add[0],
                                b_prop_schemas=b_prop_schemas,
                                b_add_schemas=b_add_schemas,
                                b_add_rules=b_add_rules,
                                b_item_schemas=b_item_schemas,
                                b_unique_items=b_unique_items[0],
                                enclosing_all_of=_enclosing_all_of,
                                path=path,
                                depth=depth,
                                max_depth=max_depth,
                                coerce=coerce,
                                strip_unknown=strip_unknown,
                                active_payload_ids=active_payload_ids,
                                active_schema_ids=active_schema_ids,
                                preserve_outer_keys=_preserve_outer_keys,
                            )
                        )
                        if not combined_ok:
                            one_of_failures.append(combined_issues)
                            continue
                        match_count += 1
                        if match_count == 1:
                            matched_one_val = candidate_val
                            matched_one_scalar = merged_scalar
                            matched_one_coerced = merged_coerced
                            matched_one_declared = b_declared
                            matched_one_additional = b_additional
                            matched_one_allow_add = b_allow_add[0]
                            matched_one_prop_schemas = b_prop_schemas
                            matched_one_add_schemas = b_add_schemas
                            matched_one_add_rules = b_add_rules
                            matched_one_item_schemas = b_item_schemas
                            matched_one_unique_items = b_unique_items[0]
                    else:
                        one_of_failures.append(candidate_issues)
            finally:
                if payload_id is not None:
                    active_payload_ids.add(payload_id)

            if match_count == 0:
                issues.append(
                    {
                        "path": path,
                        "code": "ONE_OF_MISMATCH",
                        "message": f"Value at {path} did not match any branch in oneOf",
                        "branches": one_of_failures,
                    }
                )
                return current
            if match_count > 1:
                issues.append(
                    {
                        "path": path,
                        "code": "ONE_OF_MULTIPLE_MATCHES",
                        "message": f"Value at {path} matched {match_count} branches in oneOf (expected 1)",
                    }
                )
                return current
            if isinstance(original_val, Mapping) and isinstance(matched_one_val, Mapping):
                branch_had_object_match = True
                branch_declared_props.update(matched_one_declared)
                branch_additional_keys.update(matched_one_additional)
                if matched_one_allow_add:
                    branch_allow_additional = True
                for pk, ps_list in matched_one_prop_schemas.items():
                    branch_prop_schemas.setdefault(pk, []).extend(ps_list)
                for ak, as_list in matched_one_add_schemas.items():
                    branch_additional_schemas_by_key.setdefault(ak, []).extend(as_list)
                branch_additional_rules.extend(matched_one_add_rules)
                for k in matched_one_declared | matched_one_additional:
                    if k in matched_one_val:
                        _merge_branch_override(branch_normalized_overrides, original_val, k, matched_one_val[k])
            elif isinstance(matched_one_val, (list, tuple)):
                branch_item_schemas.extend(matched_one_item_schemas)
                if matched_one_unique_items:
                    branch_unique_items = True
                if isinstance(matched_one_val, list):
                    current = matched_one_val
            else:
                current = matched_one_scalar
                branch_scalar_coerced = matched_one_coerced

        if branch_had_object_match and isinstance(original_val, Mapping):
            merged_obj = dict(original_val)
            merged_obj.update(branch_normalized_overrides)
            current = merged_obj

        # 2. `type` validation (single string or list of type strings)
        if "type" in schema:
            raw_type = schema["type"]
            if isinstance(raw_type, str):
                expected_types = [raw_type]
            elif (
                isinstance(raw_type, Sequence)
                and not isinstance(raw_type, (str, bytes))
                and len(raw_type) > 0
                and all(isinstance(t, str) for t in raw_type)
            ):
                expected_types = list(raw_type)
            else:
                raise _SchemaBailoutError(
                    "INVALID_SCHEMA",
                    f"Invalid 'type' specification at {path}",
                    path,
                )

            for expected in expected_types:
                if expected not in _VALID_JSON_TYPES:
                    raise _SchemaBailoutError(
                        "INVALID_SCHEMA",
                        f"Unsupported JSON Schema type '{expected}' at {path}",
                        path,
                    )

            if not any(_matches_single_type(t, current) for t in expected_types) and coerce:
                current = _try_coerce_value(expected_types, current)

            if not any(_matches_single_type(t, current) for t in expected_types):
                expected_label = expected_types[0] if len(expected_types) == 1 else " | ".join(expected_types)
                actual_label = "boolean" if isinstance(current, bool) else type(current).__name__
                if isinstance(current, float) and (math.isnan(current) or math.isinf(current)):
                    actual_label = "non-finite float (NaN/Infinity)"
                issues.append(
                    {
                        "path": path,
                        "code": "INVALID_TYPE",
                        "message": f"Expected {expected_label} at {path}, got {actual_label}",
                    }
                )
                return current

        # 3. `const` & `enum` constraints (bool-safe equality)
        if "const" in schema and not _json_equals(current, schema["const"]):
            issues.append(
                {
                    "path": path,
                    "code": "CONST_MISMATCH",
                    "message": f"Value at {path} must equal constant {schema['const']!r}",
                }
            )

        if "enum" in schema:
            enum_values = schema["enum"]
            if not isinstance(enum_values, Sequence) or isinstance(enum_values, (str, bytes)):
                raise _SchemaBailoutError("INVALID_SCHEMA", f"enum at {path} must be a list", path)
            if not any(_json_equals(current, allowed) for allowed in enum_values):
                issues.append(
                    {
                        "path": path,
                        "code": "ENUM_MISMATCH",
                        "message": f"Value at {path} is not one of allowed enum values",
                    }
                )

        # 4. String constraints
        if isinstance(current, str):
            min_len = schema.get("minLength")
            if _is_valid_json_int(min_len) and len(current) < min_len:
                issues.append(
                    {
                        "path": path,
                        "code": "MIN_LENGTH",
                        "message": f"String at {path} length ({len(current)}) is less than minLength ({min_len})",
                    }
                )
            max_len = schema.get("maxLength")
            if _is_valid_json_int(max_len) and len(current) > max_len:
                issues.append(
                    {
                        "path": path,
                        "code": "MAX_LENGTH",
                        "message": f"String at {path} length ({len(current)}) exceeds maxLength ({max_len})",
                    }
                )
            fmt = schema.get("format")
            if isinstance(fmt, str) and fmt and not _check_format(fmt, current):
                issues.append(
                    {
                        "path": path,
                        "code": "INVALID_FORMAT",
                        "message": f"String at {path} failed '{fmt}' format validation",
                    }
                )
            pattern = schema.get("pattern")
            if isinstance(pattern, str) and re.search(pattern, current) is None:
                issues.append(
                    {
                        "path": path,
                        "code": "PATTERN_MISMATCH",
                        "message": f"String at {path} does not match pattern {pattern!r}",
                    }
                )

        # 5. Numeric constraints
        if _is_valid_json_number(current):
            minimum = schema.get("minimum")
            if _is_valid_json_number(minimum) and current < minimum:
                issues.append(
                    {
                        "path": path,
                        "code": "MINIMUM",
                        "message": f"Number at {path} ({current}) is less than minimum ({minimum})",
                    }
                )
            maximum = schema.get("maximum")
            if _is_valid_json_number(maximum) and current > maximum:
                issues.append(
                    {
                        "path": path,
                        "code": "MAXIMUM",
                        "message": f"Number at {path} ({current}) exceeds maximum ({maximum})",
                    }
                )
            excl_min = schema.get("exclusiveMinimum")
            if _is_valid_json_number(excl_min) and current <= excl_min:
                issues.append(
                    {
                        "path": path,
                        "code": "EXCLUSIVE_MINIMUM",
                        "message": f"Number at {path} ({current}) must be greater than {excl_min}",
                    }
                )
            excl_max = schema.get("exclusiveMaximum")
            if _is_valid_json_number(excl_max) and current >= excl_max:
                issues.append(
                    {
                        "path": path,
                        "code": "EXCLUSIVE_MAXIMUM",
                        "message": f"Number at {path} ({current}) must be less than {excl_max}",
                    }
                )
            multiple_of = schema.get("multipleOf")
            if _is_valid_json_number(multiple_of) and multiple_of > 0:
                if not _is_exact_multiple(current, multiple_of):
                    issues.append(
                        {
                            "path": path,
                            "code": "MULTIPLE_OF",
                            "message": f"Number at {path} ({current}) must be a multiple of {multiple_of}",
                        }
                    )

        # 6. Array constraints
        if isinstance(current, list):
            min_items = schema.get("minItems")
            if _is_valid_json_int(min_items) and len(current) < min_items:
                issues.append(
                    {
                        "path": path,
                        "code": "MIN_ITEMS",
                        "message": f"Array at {path} length ({len(current)}) is less than minItems ({min_items})",
                    }
                )
            max_items = schema.get("maxItems")
            if _is_valid_json_int(max_items) and len(current) > max_items:
                issues.append(
                    {
                        "path": path,
                        "code": "MAX_ITEMS",
                        "message": f"Array at {path} length ({len(current)}) exceeds maxItems ({max_items})",
                    }
                )

            item_schema = schema.get("items")
            all_item_schemas: list[Mapping[str, Any]] = []
            if isinstance(item_schema, Mapping):
                all_item_schemas.append(item_schema)
            all_item_schemas.extend(branch_item_schemas)
            if _out_item_schemas is not None:
                _out_item_schemas.extend(all_item_schemas)
            effective_unique_items = schema.get("uniqueItems") is True or branch_unique_items
            if _out_unique_items is not None and effective_unique_items:
                _out_unique_items[0] = True
            out_items: list[Any] = []
            if len(all_item_schemas) > 1:
                combined_item_schema: Mapping[str, Any] = {"allOf": all_item_schemas}
                for idx, item in enumerate(current):
                    raw_item = (
                        original_val[idx]
                        if isinstance(original_val, (list, tuple)) and idx < len(original_val)
                        else item
                    )
                    out_items.append(
                        _validate_node(
                            combined_item_schema,
                            raw_item,
                            path=f"{path}[{idx}]",
                            depth=depth + 1,
                            max_depth=max_depth,
                            coerce=coerce,
                            strip_unknown=strip_unknown,
                            active_payload_ids=active_payload_ids,
                            active_schema_ids=active_schema_ids,
                            issues=issues,
                            _preserve_outer_keys=_preserve_outer_keys,
                        )
                    )
            elif len(all_item_schemas) == 1:
                single_item_schema = all_item_schemas[0]
                for idx, item in enumerate(current):
                    raw_item = (
                        original_val[idx]
                        if isinstance(original_val, (list, tuple)) and idx < len(original_val)
                        else item
                    )
                    out_items.append(
                        _validate_node(
                            single_item_schema,
                            raw_item,
                            path=f"{path}[{idx}]",
                            depth=depth + 1,
                            max_depth=max_depth,
                            coerce=coerce,
                            strip_unknown=strip_unknown,
                            active_payload_ids=active_payload_ids,
                            active_schema_ids=active_schema_ids,
                            issues=issues,
                            _preserve_outer_keys=_preserve_outer_keys,
                        )
                    )
            else:
                for idx, item in enumerate(current):
                    out_items.append(
                        _sanitize_untyped_value(
                            item,
                            f"{path}[{idx}]",
                            depth + 1,
                            max_depth,
                            active_payload_ids,
                        )
                    )

            if effective_unique_items:
                seen_items: list[Any] = []
                for idx, item in enumerate(out_items):
                    if any(_json_equals(item, prev) for prev in seen_items):
                        issues.append(
                            {
                                "path": f"{path}[{idx}]",
                                "code": "UNIQUE_ITEMS",
                                "message": f"Duplicate array item at {path}[{idx}] violates uniqueItems",
                            }
                        )
                        break
                    seen_items.append(item)

            return out_items

        # 7. Object constraints & prototype-key sanitization
        if isinstance(current, Mapping):
            clean_in: dict[str, Any] = {}
            for raw_k, raw_v in current.items():
                if not isinstance(raw_k, str):
                    if coerce:
                        key_str = str(raw_k)
                    else:
                        issues.append(
                            {
                                "path": path,
                                "code": "INVALID_KEY",
                                "message": f"Object key {raw_k!r} at {path} must be a string",
                            }
                        )
                        continue
                else:
                    key_str = raw_k

                if key_str in _FORBIDDEN_OBJECT_KEYS:
                    continue
                clean_in[key_str] = raw_v

            has_properties = isinstance(schema.get("properties"), Mapping)
            properties: Mapping[str, Any] = schema["properties"] if has_properties else {}
            declared_here = {k for k in properties if k not in _FORBIDDEN_OBJECT_KEYS}
            combined_declared = declared_here | branch_declared_props

            if _out_declared_keys is not None:
                _out_declared_keys.update(combined_declared)
            if _out_prop_schemas is not None:
                for prop_name, prop_schema in properties.items():
                    if prop_name in _FORBIDDEN_OBJECT_KEYS or not isinstance(prop_schema, Mapping):
                        continue
                    _out_prop_schemas.setdefault(prop_name, []).append(prop_schema)
                for prop_name, ps_list in branch_prop_schemas.items():
                    if prop_name in _FORBIDDEN_OBJECT_KEYS:
                        continue
                    _out_prop_schemas.setdefault(prop_name, []).extend(ps_list)

            # Populate missing property defaults before checking `required` and `minProperties`/`maxProperties`
            for prop_name, prop_schema in properties.items():
                if prop_name in _FORBIDDEN_OBJECT_KEYS:
                    continue
                if prop_name not in clean_in and isinstance(prop_schema, Mapping) and "default" in prop_schema:
                    clean_in[prop_name] = copy.deepcopy(prop_schema["default"])

            required_keys = schema.get("required")
            if isinstance(required_keys, Sequence) and not isinstance(required_keys, (str, bytes)):
                for req_key in required_keys:
                    if isinstance(req_key, str) and req_key not in clean_in:
                        issues.append(
                            {
                                "path": f"{path}.{req_key}",
                                "code": "REQUIRED",
                                "message": f"Missing required property '{req_key}' at {path}",
                            }
                        )

            additional_props = schema.get("additionalProperties")
            if _out_allow_additional is not None and (
                additional_props is True or isinstance(additional_props, Mapping) or branch_allow_additional
            ):
                _out_allow_additional[0] = True
            if _out_additional_schemas_by_key is not None:
                for ak, as_list in branch_additional_schemas_by_key.items():
                    if ak in _FORBIDDEN_OBJECT_KEYS:
                        continue
                    _out_additional_schemas_by_key.setdefault(ak, []).extend(as_list)
            if _out_additional_rules is not None:
                if isinstance(additional_props, Mapping):
                    _out_additional_rules.append(
                        (frozenset(clean_in.keys()) | frozenset(declared_here), additional_props)
                    )
                _out_additional_rules.extend(branch_additional_rules)
            if _out_additional_keys is not None:
                _out_additional_keys.update(branch_additional_keys)

            has_any_declared_props = has_properties or bool(branch_declared_props)
            out_obj: dict[str, Any] = {}
            own_prop_count = 0

            for key, item_val in clean_in.items():
                prop_path = f"{path}.{key}"
                raw_item_val = (
                    original_val[key]
                    if isinstance(original_val, Mapping) and key in original_val
                    else item_val
                )
                extra_branch_schemas = branch_prop_schemas.get(key, [])
                branch_add_schemas_for_key = _resolve_branch_additional_schemas(
                    key, branch_additional_schemas_by_key, branch_additional_rules
                )
                if key in properties:
                    prop_schema = properties[key]
                    if not isinstance(prop_schema, Mapping):
                        raise _SchemaBailoutError(
                            "INVALID_SCHEMA",
                            f"Property schema for '{key}' at {path} must be a dict",
                            prop_path,
                        )
                    applicable_schemas: list[Mapping[str, Any]] = [
                        prop_schema,
                        *extra_branch_schemas,
                        *branch_add_schemas_for_key,
                    ]
                    if len(applicable_schemas) > 1:
                        out_obj[key] = _validate_node(
                            {"allOf": applicable_schemas},
                            raw_item_val,
                            path=prop_path,
                            depth=depth + 1,
                            max_depth=max_depth,
                            coerce=coerce,
                            strip_unknown=strip_unknown,
                            active_payload_ids=active_payload_ids,
                            active_schema_ids=active_schema_ids,
                            issues=issues,
                            _preserve_outer_keys=_preserve_outer_keys,
                        )
                    else:
                        out_obj[key] = _validate_node(
                            prop_schema,
                            item_val,
                            path=prop_path,
                            depth=depth + 1,
                            max_depth=max_depth,
                            coerce=coerce,
                            strip_unknown=strip_unknown,
                            active_payload_ids=active_payload_ids,
                            active_schema_ids=active_schema_ids,
                            issues=issues,
                            _preserve_outer_keys=_preserve_outer_keys,
                        )
                    own_prop_count += 1
                elif key in branch_declared_props:
                    applicable_schemas = [
                        *extra_branch_schemas,
                        *branch_add_schemas_for_key,
                    ]
                    if isinstance(additional_props, Mapping):
                        applicable_schemas.append(additional_props)
                    if len(applicable_schemas) > 1:
                        out_obj[key] = _validate_node(
                            {"allOf": applicable_schemas},
                            raw_item_val,
                            path=prop_path,
                            depth=depth + 1,
                            max_depth=max_depth,
                            coerce=coerce,
                            strip_unknown=strip_unknown,
                            active_payload_ids=active_payload_ids,
                            active_schema_ids=active_schema_ids,
                            issues=issues,
                            _preserve_outer_keys=_preserve_outer_keys,
                        )
                    elif len(applicable_schemas) == 1:
                        out_obj[key] = _validate_node(
                            applicable_schemas[0],
                            raw_item_val,
                            path=prop_path,
                            depth=depth + 1,
                            max_depth=max_depth,
                            coerce=coerce,
                            strip_unknown=strip_unknown,
                            active_payload_ids=active_payload_ids,
                            active_schema_ids=active_schema_ids,
                            issues=issues,
                            _preserve_outer_keys=_preserve_outer_keys,
                        )
                    else:
                        out_obj[key] = _sanitize_untyped_value(
                            item_val,
                            prop_path,
                            depth + 1,
                            max_depth,
                            active_payload_ids,
                        )
                    if isinstance(additional_props, Mapping):
                        if _out_additional_keys is not None:
                            _out_additional_keys.add(key)
                        if _out_additional_schemas_by_key is not None:
                            _out_additional_schemas_by_key.setdefault(key, []).append(additional_props)
                    own_prop_count += 1
                elif additional_props is False:
                    issues.append(
                        {
                            "path": prop_path,
                            "code": "UNKNOWN_KEY",
                            "message": f"Unknown property '{key}' is not allowed at {path}",
                        }
                    )
                elif isinstance(additional_props, Mapping):
                    applicable_schemas = [additional_props, *branch_add_schemas_for_key]
                    if len(applicable_schemas) > 1:
                        out_obj[key] = _validate_node(
                            {"allOf": applicable_schemas},
                            raw_item_val,
                            path=prop_path,
                            depth=depth + 1,
                            max_depth=max_depth,
                            coerce=coerce,
                            strip_unknown=strip_unknown,
                            active_payload_ids=active_payload_ids,
                            active_schema_ids=active_schema_ids,
                            issues=issues,
                            _preserve_outer_keys=_preserve_outer_keys,
                        )
                    else:
                        out_obj[key] = _validate_node(
                            additional_props,
                            item_val,
                            path=prop_path,
                            depth=depth + 1,
                            max_depth=max_depth,
                            coerce=coerce,
                            strip_unknown=strip_unknown,
                            active_payload_ids=active_payload_ids,
                            active_schema_ids=active_schema_ids,
                            issues=issues,
                            _preserve_outer_keys=_preserve_outer_keys,
                        )
                    if _out_additional_keys is not None:
                        _out_additional_keys.add(key)
                    if _out_additional_schemas_by_key is not None:
                        _out_additional_schemas_by_key.setdefault(key, []).append(additional_props)
                    own_prop_count += 1
                elif (
                    key in branch_additional_keys
                    or additional_props is True
                    or branch_allow_additional
                    or not (has_any_declared_props and strip_unknown)
                ):
                    if len(branch_add_schemas_for_key) > 1 and key in branch_additional_keys:
                        out_obj[key] = _validate_node(
                            {"allOf": branch_add_schemas_for_key},
                            raw_item_val,
                            path=prop_path,
                            depth=depth + 1,
                            max_depth=max_depth,
                            coerce=coerce,
                            strip_unknown=strip_unknown,
                            active_payload_ids=active_payload_ids,
                            active_schema_ids=active_schema_ids,
                            issues=issues,
                            _preserve_outer_keys=_preserve_outer_keys,
                        )
                    elif len(branch_add_schemas_for_key) == 1 and key in branch_additional_keys:
                        out_obj[key] = _validate_node(
                            branch_add_schemas_for_key[0],
                            raw_item_val,
                            path=prop_path,
                            depth=depth + 1,
                            max_depth=max_depth,
                            coerce=coerce,
                            strip_unknown=strip_unknown,
                            active_payload_ids=active_payload_ids,
                            active_schema_ids=active_schema_ids,
                            issues=issues,
                            _preserve_outer_keys=_preserve_outer_keys,
                        )
                    else:
                        out_obj[key] = _sanitize_untyped_value(
                            item_val,
                            prop_path,
                            depth + 1,
                            max_depth,
                            active_payload_ids,
                        )
                    own_prop_count += 1
                elif _preserve_outer_keys:
                    # Keep temporarily for outer parent combinator merging, but exclude from
                    # this branch's minProperties/maxProperties cardinality checks.
                    out_obj[key] = _sanitize_untyped_value(
                        item_val,
                        prop_path,
                        depth + 1,
                        max_depth,
                        active_payload_ids,
                    )
                # Else (`has_any_declared_props and strip_unknown and additional_props is None`): strip undeclared key

            min_props = schema.get("minProperties")
            if _is_valid_json_int(min_props) and own_prop_count < min_props:
                issues.append(
                    {
                        "path": path,
                        "code": "MIN_PROPERTIES",
                        "message": f"Object at {path} property count ({own_prop_count}) is less than minProperties ({min_props})",
                    }
                )
            max_props = schema.get("maxProperties")
            if _is_valid_json_int(max_props) and own_prop_count > max_props:
                issues.append(
                    {
                        "path": path,
                        "code": "MAX_PROPERTIES",
                        "message": f"Object at {path} property count ({own_prop_count}) exceeds maxProperties ({max_props})",
                    }
                )

            return out_obj

        if isinstance(current, float) and (math.isnan(current) or math.isinf(current)):
            issues.append(
                {
                    "path": path,
                    "code": "INVALID_TYPE",
                    "message": f"Number at {path} must be finite (not NaN or Infinity)",
                }
            )
            return current

        if isinstance(current, (tuple, set, frozenset)):
            if _out_unique_items is not None and (schema.get("uniqueItems") is True or branch_unique_items):
                _out_unique_items[0] = True
            if payload_id is not None:
                active_payload_ids.discard(payload_id)
                payload_id = None
            return _sanitize_untyped_value(
                current,
                path,
                depth,
                max_depth,
                active_payload_ids,
            )

        return current
    finally:
        active_schema_ids.discard(schema_id)
        if payload_id is not None:
            active_payload_ids.discard(payload_id)


_NON_NEG_INT_SCHEMA_KEYWORDS: frozenset[str] = frozenset(
    {"minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"}
)
_FINITE_NUM_SCHEMA_KEYWORDS: frozenset[str] = frozenset(
    {"minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"}
)


def _validate_schema_keywords_recursive(
    schema: Any,
    *,
    path: str,
    active_schema_ids: set[int],
    depth: int,
    max_depth: int,
) -> None:
    if depth > max(64, max_depth):
        raise _SchemaBailoutError(
            "SCHEMA_MAX_DEPTH",
            f"Schema definition exceeded maximum recursion depth at {path}",
            path,
        )

    if not isinstance(schema, Mapping):
        raise _SchemaBailoutError(
            "INVALID_SCHEMA",
            f"Schema at {path} must be a JSON Schema dictionary",
            path,
        )

    schema_id = id(schema)
    if schema_id in active_schema_ids:
        raise _SchemaBailoutError(
            "SCHEMA_CIRCULAR_REF",
            f"Circular reference detected in schema definition at {path}",
            path,
        )

    active_schema_ids.add(schema_id)
    try:
        for own_key, own_val in schema.items():
            if not isinstance(own_key, str):
                raise _SchemaBailoutError(
                    "INVALID_SCHEMA",
                    f"Schema keyword at {path} must be a string",
                    path,
                )
            if own_key in _FORBIDDEN_OBJECT_KEYS:
                continue
            if callable(own_val) or (
                own_val is not None
                and not isinstance(own_val, (str, bytes, int, float, bool, Mapping, Sequence))
                and (
                    callable(getattr(own_val, "model_validate", None))
                    or callable(getattr(own_val, "parse_obj", None))
                )
            ):
                raise _SchemaBailoutError(
                    "INVALID_SCHEMA",
                    f"Schema property '{own_key}' at {path} contains uncompiled callable/model object",
                    f"{path}.{own_key}",
                )

        if "type" in schema:
            raw_type = schema["type"]
            if isinstance(raw_type, str):
                type_list = [raw_type]
            elif (
                isinstance(raw_type, Sequence)
                and not isinstance(raw_type, (str, bytes, bytearray))
                and len(raw_type) > 0
                and all(isinstance(t, str) for t in raw_type)
            ):
                type_list = list(raw_type)
            else:
                raise _SchemaBailoutError(
                    "INVALID_SCHEMA",
                    f"Invalid 'type' specification at {path}",
                    path,
                )
            for expected in type_list:
                if expected not in _VALID_JSON_TYPES:
                    raise _SchemaBailoutError(
                        "INVALID_SCHEMA",
                        f"Unsupported JSON Schema type '{expected}' at {path}",
                        path,
                    )

        for combinator in ("allOf", "anyOf", "oneOf"):
            if combinator in schema:
                branches = schema[combinator]
                if (
                    not isinstance(branches, Sequence)
                    or isinstance(branches, (str, bytes, bytearray))
                    or len(branches) == 0
                ):
                    raise _SchemaBailoutError(
                        "INVALID_SCHEMA",
                        f"{combinator} at {path} must be a non-empty list of schema mappings",
                        path,
                    )
                for idx, branch in enumerate(branches):
                    _validate_schema_keywords_recursive(
                        branch,
                        path=f"{path}.{combinator}[{idx}]",
                        active_schema_ids=active_schema_ids,
                        depth=depth + 1,
                        max_depth=max_depth,
                    )

        if "enum" in schema:
            enum_values = schema["enum"]
            if not isinstance(enum_values, Sequence) or isinstance(enum_values, (str, bytes, bytearray)):
                raise _SchemaBailoutError("INVALID_SCHEMA", f"enum at {path} must be a list", path)

        if "properties" in schema:
            props = schema["properties"]
            if not isinstance(props, Mapping):
                raise _SchemaBailoutError(
                    "INVALID_SCHEMA",
                    f"properties at {path} must be a dictionary",
                    path,
                )
            for prop_key, prop_schema in props.items():
                if not isinstance(prop_key, str):
                    raise _SchemaBailoutError(
                        "INVALID_SCHEMA",
                        f"Property name at {path} must be a string",
                        path,
                    )
                if prop_key in _FORBIDDEN_OBJECT_KEYS:
                    continue
                _validate_schema_keywords_recursive(
                    prop_schema,
                    path=f"{path}.{prop_key}",
                    active_schema_ids=active_schema_ids,
                    depth=depth + 1,
                    max_depth=max_depth,
                )

        if "required" in schema:
            req = schema["required"]
            if (
                not isinstance(req, Sequence)
                or isinstance(req, (str, bytes, bytearray))
                or not all(isinstance(k, str) for k in req)
            ):
                raise _SchemaBailoutError(
                    "INVALID_SCHEMA",
                    f"required at {path} must be a list of property name strings",
                    path,
                )

        if "items" in schema:
            items_schema = schema["items"]
            if not isinstance(items_schema, Mapping):
                raise _SchemaBailoutError(
                    "INVALID_SCHEMA",
                    f"items at {path} must be a schema dictionary",
                    path,
                )
            _validate_schema_keywords_recursive(
                items_schema,
                path=f"{path}.items",
                active_schema_ids=active_schema_ids,
                depth=depth + 1,
                max_depth=max_depth,
            )

        if "additionalProperties" in schema:
            add_props = schema["additionalProperties"]
            if not isinstance(add_props, bool):
                if not isinstance(add_props, Mapping):
                    raise _SchemaBailoutError(
                        "INVALID_SCHEMA",
                        f"additionalProperties at {path} must be a boolean or schema dictionary",
                        path,
                    )
                _validate_schema_keywords_recursive(
                    add_props,
                    path=f"{path}.additionalProperties",
                    active_schema_ids=active_schema_ids,
                    depth=depth + 1,
                    max_depth=max_depth,
                )

        for num_kw in _FINITE_NUM_SCHEMA_KEYWORDS:
            if num_kw in schema and not _is_valid_json_number(schema[num_kw]):
                raise _SchemaBailoutError(
                    "INVALID_SCHEMA",
                    f"{num_kw} at {path} must be a finite number",
                    path,
                )

        for int_kw in _NON_NEG_INT_SCHEMA_KEYWORDS:
            if int_kw in schema and (not _is_valid_json_int(schema[int_kw]) or schema[int_kw] < 0):
                raise _SchemaBailoutError(
                    "INVALID_SCHEMA",
                    f"{int_kw} at {path} must be a non-negative integer",
                    path,
                )

        if "uniqueItems" in schema and not isinstance(schema["uniqueItems"], bool):
            raise _SchemaBailoutError(
                "INVALID_SCHEMA",
                f"uniqueItems at {path} must be a boolean",
                path,
            )

        if "format" in schema and not isinstance(schema["format"], str):
            raise _SchemaBailoutError(
                "INVALID_SCHEMA",
                f"format at {path} must be a string",
                path,
            )

        if "pattern" in schema:
            raw_pat = schema["pattern"]
            if not isinstance(raw_pat, str):
                raise _SchemaBailoutError(
                    "INVALID_SCHEMA",
                    f"pattern at {path} must be a string",
                    path,
                )
            try:
                re.compile(raw_pat)
            except re.error as exc:
                raise _SchemaBailoutError(
                    "INVALID_SCHEMA",
                    f"Invalid regex pattern at {path}: {exc}",
                    path,
                ) from exc

        if "multipleOf" in schema:
            raw_mult = schema["multipleOf"]
            if not _is_valid_json_number(raw_mult) or raw_mult <= 0:
                raise _SchemaBailoutError(
                    "INVALID_SCHEMA",
                    f"multipleOf at {path} must be a positive finite number",
                    path,
                )
    finally:
        active_schema_ids.discard(schema_id)


def validate_json_schema(
    schema: dict[str, Any],
    payload: Any,
    *,
    coerce: bool = False,
    strip_unknown: bool = True,
    max_depth: int = 16,
    tool: str = "schema.validate",
) -> dict[str, Any]:
    """
    Validate an untrusted payload against a JSON Schema dict (`INV-LEGO-01`, `INV-LEGO-20`).

    Never raises on untrusted payloads. Rejects `bool` for `integer`/`number` and `NaN`/`Infinity`,
    guards against circular references (`SCHEMA_CIRCULAR_REF`) and excessive nesting (`SCHEMA_MAX_DEPTH`),
    and strips prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
    """
    safe_tool = tool.strip() if isinstance(tool, str) and tool.strip() else "schema.validate"

    if not isinstance(schema, Mapping):
        return error_envelope(
            "INVALID_SCHEMA",
            "Schema must be a JSON Schema dictionary",
            {"issues": [{"path": "$", "code": "INVALID_SCHEMA", "message": "Schema must be a dict"}]},
            safe_tool,
        )

    if not _is_valid_json_int(max_depth) or max_depth < 1:
        return error_envelope(
            "INVALID_SCHEMA",
            "max_depth must be an integer >= 1",
            {"issues": [{"path": "$", "code": "INVALID_SCHEMA", "message": "max_depth must be >= 1"}]},
            safe_tool,
        )

    issues: list[dict[str, Any]] = []
    try:
        _validate_schema_keywords_recursive(
            schema,
            path="$",
            active_schema_ids=set(),
            depth=0,
            max_depth=max_depth,
        )
        validated = _validate_node(
            schema,
            payload,
            path="$",
            depth=0,
            max_depth=max_depth,
            coerce=bool(coerce),
            strip_unknown=bool(strip_unknown),
            active_payload_ids=set(),
            active_schema_ids=set(),
            issues=issues,
        )
    except _SchemaBailoutError as bail:
        return error_envelope(
            bail.code,
            bail.message,
            {"issues": [{"path": bail.path, "code": bail.code, "message": bail.message}]},
            safe_tool,
        )
    except Exception as exc:  # pragma: no cover - defensive fail-closed guard
        return error_envelope(
            "VALIDATION_ERROR",
            str(exc) or "Schema validation failed",
            {"issues": [{"path": "$", "code": "VALIDATION_ERROR", "message": str(exc)}]},
            safe_tool,
        )

    if issues:
        first_msg = issues[0].get("message") or "Schema validation failed"
        summary = first_msg if len(issues) == 1 else f"{first_msg} (+{len(issues) - 1} more issues)"
        return error_envelope("VALIDATION_ERROR", summary, {"issues": issues}, safe_tool)

    if validated is None:
        return {
            "ok": True,
            "tool": safe_tool,
            "summary": "Schema validation passed",
            "data": None,
        }
    return ok_envelope(safe_tool, "Schema validation passed", validated)


def _extract_model_issues(exc: BaseException) -> list[dict[str, Any]]:
    errors_fn = getattr(exc, "errors", None)
    if callable(errors_fn):
        try:
            raw_errors = errors_fn()
            if isinstance(raw_errors, Sequence):
                formatted: list[dict[str, Any]] = []
                for item in raw_errors:
                    if isinstance(item, Mapping):
                        loc = item.get("loc", ())
                        loc_parts = [str(part) for part in loc] if isinstance(loc, Sequence) else [str(loc)]
                        path = "$." + ".".join(loc_parts) if loc_parts else "$"
                        formatted.append(
                            {
                                "path": path,
                                "code": str(item.get("type") or "MODEL_ERROR"),
                                "message": str(item.get("msg") or exc),
                            }
                        )
                if formatted:
                    return formatted
        except Exception:
            pass
    return [{"path": "$", "code": "MODEL_VALIDATION_ERROR", "message": str(exc) or "Model validation failed"}]


def _dump_model_instance(instance: Any, max_depth: int) -> Any:
    model_dump_fn = getattr(instance, "model_dump", None)
    if callable(model_dump_fn):
        dumped = model_dump_fn()
    else:
        dict_fn = getattr(instance, "dict", None)
        dumped = dict_fn() if callable(dict_fn) else instance
    return _sanitize_untyped_value(dumped, "$", 0, max_depth, set())


def _resolve_local_json_ref(
    node: Mapping[str, Any],
    root_schema: Mapping[str, Any],
    seen_refs: set[str],
) -> Mapping[str, Any]:
    ref = node.get("$ref")
    while isinstance(ref, str) and ref.startswith("#/"):
        if ref in seen_refs:
            break
        seen_refs.add(ref)
        parts = ref[2:].split("/")
        cur: Any = root_schema
        for part in parts:
            if isinstance(cur, Mapping) and part in cur:
                cur = cur[part]
            else:
                cur = None
                break
        if not isinstance(cur, Mapping):
            break
        node = cur
        ref = node.get("$ref")
    return node


def _schema_node_allows_boolean(
    node: Mapping[str, Any],
    root_schema: Mapping[str, Any],
    seen_refs: set[str] | None = None,
) -> bool:
    resolved = _resolve_local_json_ref(node, root_schema, set(seen_refs or ()))
    raw_type = resolved.get("type")
    if raw_type == "boolean":
        return True
    if isinstance(raw_type, Sequence) and not isinstance(raw_type, str) and "boolean" in raw_type:
        return True
    for union_key in ("anyOf", "oneOf"):
        branches = resolved.get(union_key)
        if isinstance(branches, Sequence) and not isinstance(branches, (str, bytes)):
            for branch in branches:
                if isinstance(branch, Mapping) and _schema_node_allows_boolean(
                    branch, root_schema, set(seen_refs or ())
                ):
                    return True
    return False


def _schema_node_expects_numeric(
    node: Mapping[str, Any],
    root_schema: Mapping[str, Any],
    seen_refs: set[str] | None = None,
) -> bool:
    resolved = _resolve_local_json_ref(node, root_schema, set(seen_refs or ()))
    raw_type = resolved.get("type")
    if raw_type in ("integer", "number"):
        return True
    if (
        isinstance(raw_type, Sequence)
        and not isinstance(raw_type, str)
        and any(t in ("integer", "number") for t in raw_type)
    ):
        return True
    for union_key in ("anyOf", "oneOf"):
        branches = resolved.get(union_key)
        if isinstance(branches, Sequence) and not isinstance(branches, (str, bytes)):
            for branch in branches:
                if isinstance(branch, Mapping) and _schema_node_expects_numeric(
                    branch, root_schema, set(seen_refs or ())
                ):
                    return True
    return False


def _walk_model_bool_numeric_guard(
    node: Mapping[str, Any],
    val: Any,
    root_schema: Mapping[str, Any],
    path: str,
    depth: int,
    max_depth: int,
) -> None:
    if depth > max_depth:
        return
    resolved = _resolve_local_json_ref(node, root_schema, set())

    if isinstance(val, bool):
        if not _schema_node_allows_boolean(resolved, root_schema) and _schema_node_expects_numeric(
            resolved, root_schema
        ):
            raise _SchemaBailoutError(
                "VALIDATION_ERROR",
                f"Boolean is not valid for numeric field at {path}",
                path,
            )
        return

    if isinstance(val, Mapping):
        props = resolved.get("properties")
        addl = resolved.get("additionalProperties")
        if isinstance(props, Mapping):
            for key, item in val.items():
                if key in props and isinstance(props[key], Mapping):
                    _walk_model_bool_numeric_guard(
                        props[key], item, root_schema, f"{path}.{key}", depth + 1, max_depth
                    )
                elif isinstance(addl, Mapping):
                    _walk_model_bool_numeric_guard(
                        addl, item, root_schema, f"{path}.{key}", depth + 1, max_depth
                    )
        elif isinstance(addl, Mapping):
            for key, item in val.items():
                _walk_model_bool_numeric_guard(
                    addl, item, root_schema, f"{path}.{key}", depth + 1, max_depth
                )
        for union_key in ("anyOf", "oneOf"):
            branches = resolved.get(union_key)
            if isinstance(branches, Sequence) and not isinstance(branches, (str, bytes)):
                obj_branches = [
                    _resolve_local_json_ref(b, root_schema, set())
                    for b in branches
                    if isinstance(b, Mapping)
                ]
                obj_branches = [
                    b
                    for b in obj_branches
                    if isinstance(b.get("properties"), Mapping)
                    or isinstance(b.get("additionalProperties"), Mapping)
                ]
                if len(obj_branches) == 1:
                    _walk_model_bool_numeric_guard(
                        obj_branches[0], val, root_schema, path, depth + 1, max_depth
                    )
        return

    if isinstance(val, (list, tuple)):
        prefix_items = resolved.get("prefixItems")
        items_schema = resolved.get("items")
        if isinstance(prefix_items, Sequence) and not isinstance(prefix_items, (str, bytes)):
            for idx, item in enumerate(val):
                if idx < len(prefix_items) and isinstance(prefix_items[idx], Mapping):
                    _walk_model_bool_numeric_guard(
                        prefix_items[idx], item, root_schema, f"{path}[{idx}]", depth + 1, max_depth
                    )
                elif isinstance(items_schema, Mapping):
                    _walk_model_bool_numeric_guard(
                        items_schema, item, root_schema, f"{path}[{idx}]", depth + 1, max_depth
                    )
        elif isinstance(items_schema, Mapping):
            for idx, item in enumerate(val):
                _walk_model_bool_numeric_guard(
                    items_schema, item, root_schema, f"{path}[{idx}]", depth + 1, max_depth
                )
        for union_key in ("anyOf", "oneOf"):
            branches = resolved.get(union_key)
            if isinstance(branches, Sequence) and not isinstance(branches, (str, bytes)):
                arr_branches = [
                    _resolve_local_json_ref(b, root_schema, set())
                    for b in branches
                    if isinstance(b, Mapping)
                ]
                arr_branches = [
                    b
                    for b in arr_branches
                    if isinstance(b.get("items"), Mapping)
                    or isinstance(b.get("prefixItems"), Sequence)
                ]
                if len(arr_branches) == 1:
                    _walk_model_bool_numeric_guard(
                        arr_branches[0], val, root_schema, path, depth + 1, max_depth
                    )


def _is_non_string_sequence(val: Any) -> bool:
    return isinstance(val, Sequence) and not isinstance(val, (str, bytes, bytearray))


def _iter_matching_alias_inputs(
    raw_map: Mapping[str, Any],
    candidate: Any,
    base_path: str,
) -> list[tuple[Any, str]]:
    """Resolve matching `(raw_subvalue, sub_path)` entries for a string alias, `AliasPath`, or `AliasChoices`."""
    if candidate is None:
        return []
    if isinstance(candidate, str):
        if candidate in raw_map:
            return [(raw_map[candidate], f"{base_path}.{candidate}")]
        return []
    steps = getattr(candidate, "path", None)
    if _is_non_string_sequence(steps) and len(steps) > 0:
        cur: Any = raw_map
        cur_path = base_path
        for step in steps:
            if isinstance(step, str) and isinstance(cur, Mapping) and step in cur:
                cur = cur[step]
                cur_path = f"{cur_path}.{step}"
            elif (
                not isinstance(step, bool)
                and isinstance(step, int)
                and _is_non_string_sequence(cur)
                and 0 <= step < len(cur)
            ):
                cur = cur[step]
                cur_path = f"{cur_path}[{step}]"
            else:
                return []
        return [(cur, cur_path)]
    choices = getattr(candidate, "choices", None)
    if _is_non_string_sequence(choices):
        matches: list[tuple[Any, str]] = []
        for choice in choices:
            matches.extend(_iter_matching_alias_inputs(raw_map, choice, base_path))
        return matches
    return []


def _reject_coerced_booleans(
    raw_val: Any,
    target_val: Any,
    path: str = "$",
    depth: int = 0,
    max_depth: int = 16,
) -> None:
    """Reject any input `bool` that was coerced into a non-bool numeric value across models, aliases, or containers."""
    if depth > max_depth:
        return

    # Unwrap Pydantic v2 RootModel / v1 __root__ wrappers when raw_val is the unwrapped root payload
    target_cls = type(target_val)
    v2_fields = getattr(target_cls, "model_fields", None)
    if (
        isinstance(v2_fields, Mapping)
        and set(v2_fields.keys()) == {"root"}
        and hasattr(target_val, "root")
        and not (isinstance(raw_val, Mapping) and "root" in raw_val)
    ):
        target_val = target_val.root
        target_cls = type(target_val)
        v2_fields = getattr(target_cls, "model_fields", None)

    if isinstance(raw_val, bool):
        if not isinstance(target_val, bool) and (
            isinstance(target_val, (int, float)) or type(target_val).__name__ == "Decimal"
        ):
            raise _SchemaBailoutError(
                "VALIDATION_ERROR",
                f"Boolean is not valid for numeric field at {path}",
                path,
            )
        return

    # Inspect live Pydantic v2 (`model_fields`) or v1 (`__fields__`) model instances including aliases
    model_fields = v2_fields if isinstance(v2_fields, Mapping) else getattr(target_cls, "__fields__", None)
    if isinstance(raw_val, Mapping) and isinstance(model_fields, Mapping) and not isinstance(target_val, Mapping):
        for field_name, field_info in model_fields.items():
            if not hasattr(target_val, field_name):
                continue
            field_val = getattr(target_val, field_name)
            seen_paths: set[str] = set()
            for candidate in (
                getattr(field_info, "validation_alias", None),
                getattr(field_info, "alias", None),
                field_name,
            ):
                for matched_raw, matched_path in _iter_matching_alias_inputs(raw_val, candidate, path):
                    if matched_path in seen_paths:
                        continue
                    seen_paths.add(matched_path)
                    _reject_coerced_booleans(
                        matched_raw,
                        field_val,
                        matched_path,
                        depth + 1,
                        max_depth,
                    )
        model_extra = getattr(target_val, "model_extra", None)
        if isinstance(model_extra, Mapping):
            for extra_key, extra_val in model_extra.items():
                if extra_key in raw_val:
                    _reject_coerced_booleans(
                        raw_val[extra_key],
                        extra_val,
                        f"{path}.{extra_key}",
                        depth + 1,
                        max_depth,
                    )
        return

    if isinstance(raw_val, Mapping) and isinstance(target_val, Mapping):
        for key, raw_item in raw_val.items():
            if key in target_val:
                _reject_coerced_booleans(
                    raw_item, target_val[key], f"{path}.{key}", depth + 1, max_depth
                )
        return

    raw_is_set = isinstance(raw_val, (set, frozenset))
    target_is_set = isinstance(target_val, (set, frozenset))
    raw_is_seq = _is_non_string_sequence(raw_val)
    target_is_seq = _is_non_string_sequence(target_val)

    if (raw_is_set and (target_is_set or target_is_seq)) or (
        target_is_set and (raw_is_set or raw_is_seq)
    ):
        raw_bool_count = sum(1 for x in raw_val if isinstance(x, bool))
        if raw_bool_count > 0:
            out_bool_count = sum(1 for y in target_val if isinstance(y, bool))
            out_num_count = sum(
                1
                for y in target_val
                if not isinstance(y, bool)
                and (isinstance(y, (int, float)) or type(y).__name__ == "Decimal")
            )
            if out_bool_count < raw_bool_count and out_num_count > 0:
                raise _SchemaBailoutError(
                    "VALIDATION_ERROR",
                    f"Boolean is not valid for numeric element at {path}",
                    path,
                )
        return

    if raw_is_seq and target_is_seq:
        for idx in range(min(len(raw_val), len(target_val))):
            _reject_coerced_booleans(
                raw_val[idx], target_val[idx], f"{path}[{idx}]", depth + 1, max_depth
            )
        return


def _guard_model_bool_numeric_coercion(
    schema_or_model: Any,
    sanitized_input: Any,
    max_depth: int,
) -> None:
    schema_fn = getattr(schema_or_model, "model_json_schema", None) or getattr(
        schema_or_model, "schema", None
    )
    if not callable(schema_fn):
        return
    try:
        model_schema = schema_fn()
    except Exception:
        return
    if isinstance(model_schema, Mapping):
        _walk_model_bool_numeric_guard(
            model_schema, sanitized_input, model_schema, "$", 0, max_depth
        )


def _invoke_model_validator(
    model_validate_fn: Any,
    parse_obj_fn: Any,
    sanitized_input: Any,
    *,
    coerce: bool,
) -> Any:
    if callable(model_validate_fn):
        if not coerce:
            supports_strict = False
            try:
                sig = inspect.signature(model_validate_fn)
                params = sig.parameters
                supports_strict = "strict" in params or any(
                    p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
                )
            except (TypeError, ValueError):
                supports_strict = False
            if supports_strict:
                return model_validate_fn(sanitized_input, strict=True)
        return model_validate_fn(sanitized_input)
    return parse_obj_fn(sanitized_input)


def validate_payload(
    schema_or_model: Any,
    payload: Any,
    *,
    coerce: bool = False,
    strip_unknown: bool = True,
    max_depth: int = 16,
    tool: str = "schema.validate",
) -> dict[str, Any]:
    """
    Validate a payload against a JSON Schema dict, Pydantic v2 model (`model_validate`),
    or Pydantic v1 model (`parse_obj`), returning an `INV-LEGO-01` envelope without raising.
    """
    safe_tool = tool.strip() if isinstance(tool, str) and tool.strip() else "schema.validate"

    if isinstance(schema_or_model, Mapping):
        try:
            schema_dict = dict(schema_or_model)
        except Exception as exc:
            msg = str(exc) or "Invalid JSON Schema mapping"
            return error_envelope(
                "INVALID_SCHEMA",
                msg,
                {"issues": [{"path": "$", "code": "INVALID_SCHEMA", "message": msg}]},
                safe_tool,
            )
        return validate_json_schema(
            schema_dict,
            payload,
            coerce=coerce,
            strip_unknown=strip_unknown,
            max_depth=max_depth,
            tool=safe_tool,
        )

    if not _is_valid_json_int(max_depth) or max_depth < 1:
        return error_envelope(
            "INVALID_SCHEMA",
            "max_depth must be an integer >= 1",
            {"issues": [{"path": "$", "code": "INVALID_SCHEMA", "message": "max_depth must be >= 1"}]},
            safe_tool,
        )

    try:
        model_validate_fn = getattr(schema_or_model, "model_validate", None)
        parse_obj_fn = getattr(schema_or_model, "parse_obj", None)
    except Exception as exc:
        msg = str(exc) or "Unsupported schema_or_model"
        return error_envelope(
            "INVALID_SCHEMA",
            msg,
            {"issues": [{"path": "$", "code": "INVALID_SCHEMA", "message": msg}]},
            safe_tool,
        )

    if not callable(model_validate_fn) and not callable(parse_obj_fn):
        return error_envelope(
            "INVALID_SCHEMA",
            "Expected JSON Schema dict or model exposing model_validate / parse_obj",
            {"issues": [{"path": "$", "code": "INVALID_SCHEMA", "message": "Unsupported schema_or_model"}]},
            safe_tool,
        )

    try:
        sanitized_input = _sanitize_untyped_value(payload, "$", 0, max_depth, set())
        _guard_model_bool_numeric_coercion(schema_or_model, sanitized_input, max_depth)
    except _SchemaBailoutError as bail:
        return error_envelope(
            bail.code,
            bail.message,
            {"issues": [{"path": bail.path, "code": bail.code, "message": bail.message}]},
            safe_tool,
        )
    except Exception as exc:
        msg = str(exc) or "Payload validation failed"
        return error_envelope(
            "VALIDATION_ERROR",
            msg,
            {"issues": [{"path": "$", "code": "VALIDATION_ERROR", "message": msg}]},
            safe_tool,
        )

    try:
        instance = _invoke_model_validator(
            model_validate_fn,
            parse_obj_fn,
            sanitized_input,
            coerce=bool(coerce),
        )
        _reject_coerced_booleans(sanitized_input, instance, "$", 0, max_depth)
        dumped = _dump_model_instance(instance, max_depth)
        _reject_coerced_booleans(sanitized_input, dumped, "$", 0, max_depth)
        return ok_envelope(safe_tool, "Schema validation passed", dumped)
    except _SchemaBailoutError as bail:
        return error_envelope(
            bail.code,
            bail.message,
            {"issues": [{"path": bail.path, "code": bail.code, "message": bail.message}]},
            safe_tool,
        )
    except Exception as exc:
        issues = _extract_model_issues(exc)
        return error_envelope(
            "VALIDATION_ERROR",
            issues[0]["message"],
            {"issues": issues},
            safe_tool,
        )
