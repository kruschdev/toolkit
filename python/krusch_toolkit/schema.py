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


_EXACT_INT_STR_RE = re.compile(r"^[+-]?[0-9]+\Z")


def _parse_exact_int_str(val: Any) -> int | None:
    if not isinstance(val, str):
        return None
    stripped = val.strip()
    if not stripped or _EXACT_INT_STR_RE.match(stripped) is None:
        return None
    try:
        return int(stripped)
    except (ValueError, OverflowError):
        return None


def _float_matches_exact_int(float_val: float, int_val: int, original_val: Any) -> bool:
    """Return True if `int_val` is the exact integer form of `float_val` from `original_val`."""
    if not _is_valid_json_int(int_val) or not isinstance(float_val, float):
        return False
    if math.isnan(float_val) or math.isinf(float_val):
        return False
    if float_val == int_val:
        return True
    exact_int = _parse_exact_int_str(original_val)
    if exact_int is not None:
        try:
            return exact_int == int_val and float(exact_int) == float_val
        except OverflowError:
            return False
    return False


def _schema_requests_integer(
    schema: Mapping[str, Any],
    _seen_ids: set[int] | None = None,
) -> bool:
    if _seen_ids is None:
        _seen_ids = set()
    schema_id = id(schema)
    if schema_id in _seen_ids:
        return False
    _seen_ids.add(schema_id)
    try:
        raw_type = schema.get("type")
        if raw_type == "integer":
            return True
        if (
            isinstance(raw_type, Sequence)
            and not isinstance(raw_type, (str, bytes, bytearray))
            and "integer" in raw_type
        ):
            return True
        all_of = schema.get("allOf")
        if isinstance(all_of, Sequence) and not isinstance(all_of, (str, bytes, bytearray)):
            return any(
                isinstance(branch, Mapping) and _schema_requests_integer(branch, _seen_ids)
                for branch in all_of
            )
        return False
    finally:
        _seen_ids.discard(schema_id)


def _collect_flattened_all_of_schemas(
    schemas: Sequence[Mapping[str, Any]],
    *,
    _depth: int = 0,
    _max_depth: int = 32,
    _seen_ids: set[int] | None = None,
) -> list[Mapping[str, Any]]:
    """Flatten direct schemas and nested allOf lists with depth and cycle guards."""
    if _depth > _max_depth:
        return []
    if _seen_ids is None:
        _seen_ids = set()
    out: list[Mapping[str, Any]] = []
    for s in schemas:
        if not isinstance(s, Mapping):
            continue
        sid = id(s)
        if sid in _seen_ids:
            continue
        _seen_ids.add(sid)
        try:
            out.append(s)
            nested = s.get("allOf")
            if isinstance(nested, Sequence) and not isinstance(nested, (str, bytes, bytearray)):
                out.extend(
                    _collect_flattened_all_of_schemas(
                        [b for b in nested if isinstance(b, Mapping)],
                        _depth=_depth + 1,
                        _max_depth=_max_depth,
                        _seen_ids=_seen_ids,
                    )
                )
        finally:
            _seen_ids.discard(sid)
    return out


def _coerce_nested_exact_ints(
    val: Any,
    parent_schema: Mapping[str, Any],
    all_of_branches: Sequence[Mapping[str, Any]],
    *,
    _depth: int = 0,
    _max_depth: int = 32,
    _seen_val_ids: set[int] | None = None,
) -> tuple[Any, bool]:
    """Coerce nested exact-integer strings when parent or sibling allOf schemas request integer."""
    if _depth > _max_depth or not isinstance(val, (Mapping, list)):
        return val, False
    if _seen_val_ids is None:
        _seen_val_ids = set()
    val_id = id(val)
    if val_id in _seen_val_ids:
        return val, False
    _seen_val_ids.add(val_id)
    try:
        flat_schemas = _collect_flattened_all_of_schemas([parent_schema, *all_of_branches], _max_depth=_max_depth)
        if isinstance(val, Mapping):
            new_obj: dict[str, Any] | None = None
            for k, v in val.items():
                sub_schemas: list[Mapping[str, Any]] = []
                for s in flat_schemas:
                    props = s.get("properties")
                    if isinstance(props, Mapping) and isinstance(props.get(k), Mapping):
                        sub_schemas.append(props[k])
                    elif isinstance(s.get("additionalProperties"), Mapping):
                        sub_schemas.append(s["additionalProperties"])
                if not sub_schemas:
                    continue
                if isinstance(v, str) and any(_schema_requests_integer(s) for s in sub_schemas):
                    parsed = _parse_exact_int_str(v)
                    if parsed is not None:
                        if new_obj is None:
                            new_obj = dict(val)
                        new_obj[k] = parsed
                elif isinstance(v, (Mapping, list)):
                    updated, changed = _coerce_nested_exact_ints(
                        v,
                        sub_schemas[0],
                        sub_schemas[1:],
                        _depth=_depth + 1,
                        _max_depth=_max_depth,
                        _seen_val_ids=_seen_val_ids,
                    )
                    if changed:
                        if new_obj is None:
                            new_obj = dict(val)
                        new_obj[k] = updated
            if new_obj is not None:
                return new_obj, True
            return val, False

        item_schemas: list[Mapping[str, Any]] = [
            s["items"] for s in flat_schemas if isinstance(s.get("items"), Mapping)
        ]
        if not item_schemas:
            return val, False
        req_int = any(_schema_requests_integer(s) for s in item_schemas)
        new_list: list[Any] | None = None
        for idx, item in enumerate(val):
            if isinstance(item, str) and req_int:
                parsed = _parse_exact_int_str(item)
                if parsed is not None:
                    if new_list is None:
                        new_list = list(val)
                    new_list[idx] = parsed
            elif isinstance(item, (Mapping, list)):
                updated, changed = _coerce_nested_exact_ints(
                    item,
                    item_schemas[0],
                    item_schemas[1:],
                    _depth=_depth + 1,
                    _max_depth=_max_depth,
                    _seen_val_ids=_seen_val_ids,
                )
                if changed:
                    if new_list is None:
                        new_list = list(val)
                    new_list[idx] = updated
        if new_list is not None:
            return new_list, True
        return val, False
    finally:
        _seen_val_ids.discard(val_id)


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


def _find_first_branching_site(
    schema: Mapping[str, Any],
    seen_ids: set[int],
    path: str,
) -> tuple[tuple[int, ...], str, Sequence[Mapping[str, Any]]] | None:
    schema_id = id(schema)
    if schema_id in seen_ids:
        raise _SchemaBailoutError(
            "SCHEMA_CIRCULAR_REF",
            f"Circular reference detected in schema definition at {path}",
            path,
        )
    seen_ids.add(schema_id)
    try:
        for combinator in ("anyOf", "oneOf"):
            if combinator in schema:
                branches = schema[combinator]
                if (
                    not isinstance(branches, Sequence)
                    or isinstance(branches, (str, bytes, bytearray))
                    or len(branches) == 0
                    or not all(isinstance(branch, Mapping) for branch in branches)
                ):
                    raise _SchemaBailoutError(
                        "INVALID_SCHEMA",
                        f"{combinator} at {path} must be a non-empty list of schema mappings",
                        path,
                    )
                return ((), combinator, branches)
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
            for idx, branch in enumerate(all_of_branches):
                found = _find_first_branching_site(branch, seen_ids, f"{path}.allOf[{idx}]")
                if found is not None:
                    sub_site, combinator, branches = found
                    return ((idx, *sub_site), combinator, branches)
        return None
    finally:
        seen_ids.discard(schema_id)


def _substitute_branch(
    schema: Mapping[str, Any],
    site: tuple[int, ...],
    combinator: str,
    chosen_branch: Mapping[str, Any],
) -> dict[str, Any]:
    copied = dict(schema)
    if not site:
        copied.pop(combinator, None)
        existing_all_of = copied.get("allOf")
        if existing_all_of is None:
            copied["allOf"] = [chosen_branch]
        else:
            copied["allOf"] = [*existing_all_of, chosen_branch]
        return copied
    idx = site[0]
    all_of_list = list(copied["allOf"])
    all_of_list[idx] = _substitute_branch(all_of_list[idx], site[1:], combinator, chosen_branch)
    copied["allOf"] = all_of_list
    return copied


def _consume_branch_budget(branch_budget: list[int] | None, path: str) -> None:
    if branch_budget is None:
        return
    branch_budget[0] -= 1
    if branch_budget[0] < 0:
        raise _SchemaBailoutError(
            "SCHEMA_BRANCH_LIMIT",
            f"Maximum combinator branch expansion limit exceeded at {path}",
            path,
        )


def _merge_out_accumulators(
    *,
    src_declared: set[str],
    src_additional: set[str],
    src_allow_add: list[bool],
    src_prop_schemas: dict[str, list[Mapping[str, Any]]],
    src_add_schemas: dict[str, list[Mapping[str, Any]]],
    src_add_rules: list[tuple[frozenset[str], Mapping[str, Any]]],
    src_item_schemas: list[Mapping[str, Any]],
    src_unique_items: list[bool],
    dst_declared: set[str] | None,
    dst_additional: set[str] | None,
    dst_allow_add: list[bool] | None,
    dst_prop_schemas: dict[str, list[Mapping[str, Any]]] | None,
    dst_add_schemas: dict[str, list[Mapping[str, Any]]] | None,
    dst_add_rules: list[tuple[frozenset[str], Mapping[str, Any]]] | None,
    dst_item_schemas: list[Mapping[str, Any]] | None,
    dst_unique_items: list[bool] | None,
    src_min_items: list[int | None] | None = None,
    src_max_items: list[int | None] | None = None,
    dst_min_items: list[int | None] | None = None,
    dst_max_items: list[int | None] | None = None,
) -> None:
    if dst_declared is not None:
        dst_declared.update(src_declared)
    if dst_additional is not None:
        dst_additional.update(src_additional)
    if dst_allow_add is not None and src_allow_add[0]:
        dst_allow_add[0] = True
    if dst_prop_schemas is not None:
        for pk, ps_list in src_prop_schemas.items():
            dst_prop_schemas.setdefault(pk, []).extend(ps_list)
    if dst_add_schemas is not None:
        for ak, as_list in src_add_schemas.items():
            dst_add_schemas.setdefault(ak, []).extend(as_list)
    if dst_add_rules is not None:
        dst_add_rules.extend(src_add_rules)
    if dst_item_schemas is not None:
        dst_item_schemas.extend(src_item_schemas)
    if dst_unique_items is not None and src_unique_items[0]:
        dst_unique_items[0] = True
    if dst_min_items is not None and src_min_items is not None and src_min_items[0] is not None:
        dst_min_items[0] = (
            src_min_items[0] if dst_min_items[0] is None else max(dst_min_items[0], src_min_items[0])
        )
    if dst_max_items is not None and src_max_items is not None and src_max_items[0] is not None:
        dst_max_items[0] = (
            src_max_items[0] if dst_max_items[0] is None else min(dst_max_items[0], src_max_items[0])
        )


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
    _branch_budget: list[int] | None = None,
    _out_declared_keys: set[str] | None = None,
    _out_additional_keys: set[str] | None = None,
    _out_allow_additional: list[bool] | None = None,
    _out_prop_schemas: dict[str, list[Mapping[str, Any]]] | None = None,
    _out_additional_schemas_by_key: dict[str, list[Mapping[str, Any]]] | None = None,
    _out_additional_rules: list[tuple[frozenset[str], Mapping[str, Any]]] | None = None,
    _out_item_schemas: list[Mapping[str, Any]] | None = None,
    _out_unique_items: list[bool] | None = None,
    _out_min_items: list[int | None] | None = None,
    _out_max_items: list[int | None] | None = None,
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

        # 0. Exact recursive `anyOf` / `oneOf` combinator branch substitution
        branch_site = _find_first_branching_site(schema, set(), path)
        if branch_site is not None:
            site, combinator, branches = branch_site
            if payload_id is not None:
                active_payload_ids.discard(payload_id)
            try:
                if combinator == "anyOf":
                    branch_failures: list[list[dict[str, Any]]] = []
                    for branch in branches:
                        _consume_branch_budget(_branch_budget, path)
                        substituted = _substitute_branch(schema, site, combinator, branch)
                        trial_issues: list[dict[str, Any]] = []
                        t_declared: set[str] = set()
                        t_additional: set[str] = set()
                        t_allow_add: list[bool] = [False]
                        t_prop_schemas: dict[str, list[Mapping[str, Any]]] = {}
                        t_add_schemas: dict[str, list[Mapping[str, Any]]] = {}
                        t_add_rules: list[tuple[frozenset[str], Mapping[str, Any]]] = []
                        t_item_schemas: list[Mapping[str, Any]] = []
                        t_unique_items: list[bool] = [False]
                        t_min_items: list[int | None] = [None]
                        t_max_items: list[int | None] = [None]
                        trial_val = _validate_node(
                            substituted,
                            original_val,
                            path=path,
                            depth=depth,
                            max_depth=max_depth,
                            coerce=coerce,
                            strip_unknown=strip_unknown,
                            active_payload_ids=active_payload_ids,
                            active_schema_ids=active_schema_ids,
                            issues=trial_issues,
                            _preserve_outer_keys=_preserve_outer_keys,
                            _branch_budget=_branch_budget,
                            _out_declared_keys=t_declared,
                            _out_additional_keys=t_additional,
                            _out_allow_additional=t_allow_add,
                            _out_prop_schemas=t_prop_schemas,
                            _out_additional_schemas_by_key=t_add_schemas,
                            _out_additional_rules=t_add_rules,
                            _out_item_schemas=t_item_schemas,
                            _out_unique_items=t_unique_items,
                            _out_min_items=t_min_items,
                            _out_max_items=t_max_items,
                        )
                        if not trial_issues:
                            _merge_out_accumulators(
                                src_declared=t_declared,
                                src_additional=t_additional,
                                src_allow_add=t_allow_add,
                                src_prop_schemas=t_prop_schemas,
                                src_add_schemas=t_add_schemas,
                                src_add_rules=t_add_rules,
                                src_item_schemas=t_item_schemas,
                                src_unique_items=t_unique_items,
                                src_min_items=t_min_items,
                                src_max_items=t_max_items,
                                dst_declared=_out_declared_keys,
                                dst_additional=_out_additional_keys,
                                dst_allow_add=_out_allow_additional,
                                dst_prop_schemas=_out_prop_schemas,
                                dst_add_schemas=_out_additional_schemas_by_key,
                                dst_add_rules=_out_additional_rules,
                                dst_item_schemas=_out_item_schemas,
                                dst_unique_items=_out_unique_items,
                                dst_min_items=_out_min_items,
                                dst_max_items=_out_max_items,
                            )
                            return trial_val
                        branch_failures.append(trial_issues)
                    issues.append(
                        {
                            "path": path,
                            "code": "ANY_OF_MISMATCH",
                            "message": f"Value at {path} did not match any branch in anyOf",
                            "branches": branch_failures,
                        }
                    )
                    return current

                match_count = 0
                winning_val: Any = current
                winning_outs: tuple[
                    set[str],
                    set[str],
                    list[bool],
                    dict[str, list[Mapping[str, Any]]],
                    dict[str, list[Mapping[str, Any]]],
                    list[tuple[frozenset[str], Mapping[str, Any]]],
                    list[Mapping[str, Any]],
                    list[bool],
                    list[int | None],
                    list[int | None],
                ] | None = None
                one_of_failures: list[list[dict[str, Any]]] = []
                for branch in branches:
                    _consume_branch_budget(_branch_budget, path)
                    substituted = _substitute_branch(schema, site, combinator, branch)
                    trial_issues = []
                    t_declared = set()
                    t_additional = set()
                    t_allow_add = [False]
                    t_prop_schemas = {}
                    t_add_schemas = {}
                    t_add_rules = []
                    t_item_schemas = []
                    t_unique_items = [False]
                    t_min_items = [None]
                    t_max_items = [None]
                    trial_val = _validate_node(
                        substituted,
                        original_val,
                        path=path,
                        depth=depth,
                        max_depth=max_depth,
                        coerce=coerce,
                        strip_unknown=strip_unknown,
                        active_payload_ids=active_payload_ids,
                        active_schema_ids=active_schema_ids,
                        issues=trial_issues,
                        _preserve_outer_keys=_preserve_outer_keys,
                        _branch_budget=_branch_budget,
                        _out_declared_keys=t_declared,
                        _out_additional_keys=t_additional,
                        _out_allow_additional=t_allow_add,
                        _out_prop_schemas=t_prop_schemas,
                        _out_additional_schemas_by_key=t_add_schemas,
                        _out_additional_rules=t_add_rules,
                        _out_item_schemas=t_item_schemas,
                        _out_unique_items=t_unique_items,
                        _out_min_items=t_min_items,
                        _out_max_items=t_max_items,
                    )
                    if not trial_issues:
                        match_count += 1
                        if match_count == 1:
                            winning_val = trial_val
                            winning_outs = (
                                t_declared,
                                t_additional,
                                t_allow_add,
                                t_prop_schemas,
                                t_add_schemas,
                                t_add_rules,
                                t_item_schemas,
                                t_unique_items,
                                t_min_items,
                                t_max_items,
                            )
                    else:
                        one_of_failures.append(trial_issues)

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
                if winning_outs is not None:
                    (
                        w_declared,
                        w_additional,
                        w_allow_add,
                        w_prop_schemas,
                        w_add_schemas,
                        w_add_rules,
                        w_item_schemas,
                        w_unique_items,
                        w_min_items,
                        w_max_items,
                    ) = winning_outs
                    _merge_out_accumulators(
                        src_declared=w_declared,
                        src_additional=w_additional,
                        src_allow_add=w_allow_add,
                        src_prop_schemas=w_prop_schemas,
                        src_add_schemas=w_add_schemas,
                        src_add_rules=w_add_rules,
                        src_item_schemas=w_item_schemas,
                        src_unique_items=w_unique_items,
                        src_min_items=w_min_items,
                        src_max_items=w_max_items,
                        dst_declared=_out_declared_keys,
                        dst_additional=_out_additional_keys,
                        dst_allow_add=_out_allow_additional,
                        dst_prop_schemas=_out_prop_schemas,
                        dst_add_schemas=_out_additional_schemas_by_key,
                        dst_add_rules=_out_additional_rules,
                        dst_item_schemas=_out_item_schemas,
                        dst_unique_items=_out_unique_items,
                        dst_min_items=_out_min_items,
                        dst_max_items=_out_max_items,
                    )
                return winning_val
            finally:
                if payload_id is not None:
                    active_payload_ids.add(payload_id)

        branch_declared_props: set[str] = set()
        branch_additional_keys: set[str] = set()
        branch_normalized_overrides: dict[str, Any] = {}
        branch_prop_schemas: dict[str, list[Mapping[str, Any]]] = {}
        branch_additional_schemas_by_key: dict[str, list[Mapping[str, Any]]] = {}
        branch_additional_rules: list[tuple[frozenset[str], Mapping[str, Any]]] = []
        branch_item_schemas: list[Mapping[str, Any]] = []
        branch_item_validated_val: list[Any] | None = None
        branch_unique_items = False
        branch_min_items: int | None = None
        branch_max_items: int | None = None
        branch_allow_additional = False
        branch_had_object_match = False
        branch_scalar_coerced = False
        any_all_of_issue = False
        all_of_branches: Sequence[Mapping[str, Any]] = ()

        # 1. Branchless `allOf` evaluation against original input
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

            exact_int = (
                _parse_exact_int_str(original_val)
                if coerce and _schema_requests_integer(schema)
                else None
            )
            any_all_of_issue = False
            if payload_id is not None:
                active_payload_ids.discard(payload_id)
            try:
                for branch in all_of_branches:
                    b_declared: set[str] = set()
                    b_additional: set[str] = set()
                    b_allow_add: list[bool] = [False]
                    b_prop_schemas: dict[str, list[Mapping[str, Any]]] = {}
                    b_add_schemas: dict[str, list[Mapping[str, Any]]] = {}
                    b_add_rules: list[tuple[frozenset[str], Mapping[str, Any]]] = []
                    b_item_schemas: list[Mapping[str, Any]] = []
                    b_unique_items: list[bool] = [False]
                    b_min_items: list[int | None] = [None]
                    b_max_items: list[int | None] = [None]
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
                        _branch_budget=_branch_budget,
                        _out_declared_keys=b_declared,
                        _out_additional_keys=b_additional,
                        _out_allow_additional=b_allow_add,
                        _out_prop_schemas=b_prop_schemas,
                        _out_additional_schemas_by_key=b_add_schemas,
                        _out_additional_rules=b_add_rules,
                        _out_item_schemas=b_item_schemas,
                        _out_unique_items=b_unique_items,
                        _out_min_items=b_min_items,
                        _out_max_items=b_max_items,
                    )
                    if b_issues and exact_int is not None:
                        retry_issues: list[dict[str, Any]] = []
                        retry_val = _validate_node(
                            branch,
                            exact_int,
                            path=path,
                            depth=depth,
                            max_depth=max_depth,
                            coerce=False,
                            strip_unknown=strip_unknown,
                            active_payload_ids=active_payload_ids,
                            active_schema_ids=active_schema_ids,
                            issues=retry_issues,
                            _preserve_outer_keys=True,
                            _branch_budget=_branch_budget,
                        )
                        if not retry_issues:
                            b_issues = []
                            candidate_val = retry_val
                            current = exact_int
                            branch_scalar_coerced = True
                    elif b_issues and coerce and isinstance(original_val, (Mapping, list)):
                        nested_retry_input, nested_changed = _coerce_nested_exact_ints(
                            original_val, schema, all_of_branches
                        )
                        if nested_changed:
                            r_declared: set[str] = set()
                            r_additional: set[str] = set()
                            r_allow_add: list[bool] = [False]
                            r_prop_schemas: dict[str, list[Mapping[str, Any]]] = {}
                            r_add_schemas: dict[str, list[Mapping[str, Any]]] = {}
                            r_add_rules: list[tuple[frozenset[str], Mapping[str, Any]]] = []
                            r_item_schemas: list[Mapping[str, Any]] = []
                            r_unique_items: list[bool] = [False]
                            r_min_items: list[int | None] = [None]
                            r_max_items: list[int | None] = [None]
                            retry_issues = []
                            retry_val = _validate_node(
                                branch,
                                nested_retry_input,
                                path=path,
                                depth=depth,
                                max_depth=max_depth,
                                coerce=True,
                                strip_unknown=strip_unknown,
                                active_payload_ids=active_payload_ids,
                                active_schema_ids=active_schema_ids,
                                issues=retry_issues,
                                _preserve_outer_keys=True,
                                _branch_budget=_branch_budget,
                                _out_declared_keys=r_declared,
                                _out_additional_keys=r_additional,
                                _out_allow_additional=r_allow_add,
                                _out_prop_schemas=r_prop_schemas,
                                _out_additional_schemas_by_key=r_add_schemas,
                                _out_additional_rules=r_add_rules,
                                _out_item_schemas=r_item_schemas,
                                _out_unique_items=r_unique_items,
                                _out_min_items=r_min_items,
                                _out_max_items=r_max_items,
                            )
                            if not retry_issues:
                                b_issues = []
                                b_declared = r_declared
                                b_additional = r_additional
                                b_allow_add = r_allow_add
                                b_prop_schemas = r_prop_schemas
                                b_add_schemas = r_add_schemas
                                b_add_rules = r_add_rules
                                b_item_schemas = r_item_schemas
                                b_unique_items = r_unique_items
                                b_min_items = r_min_items
                                b_max_items = r_max_items
                                candidate_val = retry_val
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
                        if b_item_schemas:
                            branch_item_schemas.extend(b_item_schemas)
                            if isinstance(original_val, list):
                                branch_item_validated_val = candidate_val
                        if b_unique_items[0]:
                            branch_unique_items = True
                        if b_min_items[0] is not None:
                            branch_min_items = (
                                b_min_items[0] if branch_min_items is None else max(branch_min_items, b_min_items[0])
                            )
                        if b_max_items[0] is not None:
                            branch_max_items = (
                                b_max_items[0] if branch_max_items is None else min(branch_max_items, b_max_items[0])
                            )
                        if isinstance(original_val, list):
                            if not branch_scalar_coerced:
                                current = candidate_val
                        elif not branch_scalar_coerced:
                            current = candidate_val
                            branch_scalar_coerced = True
                    else:
                        if b_item_schemas:
                            branch_item_schemas.extend(b_item_schemas)
                        if b_unique_items[0]:
                            branch_unique_items = True
                        if b_min_items[0] is not None:
                            branch_min_items = (
                                b_min_items[0] if branch_min_items is None else max(branch_min_items, b_min_items[0])
                            )
                        if b_max_items[0] is not None:
                            branch_max_items = (
                                b_max_items[0] if branch_max_items is None else min(branch_max_items, b_max_items[0])
                            )
                        current, branch_scalar_coerced = _merge_scalar_candidate(
                            original_val, current, branch_scalar_coerced, candidate_val
                        )
                if (
                    exact_int is not None
                    and not any_all_of_issue
                    and branch_scalar_coerced
                    and isinstance(current, float)
                    and _float_matches_exact_int(current, exact_int, original_val)
                ):
                    current = exact_int
                    branch_scalar_coerced = True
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
                            _branch_budget=_branch_budget,
                        )
                        if recheck_issues:
                            issues.extend(recheck_issues)
            finally:
                if payload_id is not None:
                    active_payload_ids.add(payload_id)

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

            pre_coerce = current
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

            if (
                all_of_branches
                and not any_all_of_issue
                and (current != pre_coerce or type(current) is not type(pre_coerce))
                and not isinstance(pre_coerce, (Mapping, list, tuple, set, frozenset))
                and not isinstance(current, (Mapping, list, tuple, set, frozenset))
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
                        _branch_budget=_branch_budget,
                    )
                    if recheck_issues:
                        issues.extend(recheck_issues)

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
            effective_min_items = min_items if _is_valid_json_int(min_items) else None
            if branch_min_items is not None:
                effective_min_items = (
                    branch_min_items
                    if effective_min_items is None
                    else max(effective_min_items, branch_min_items)
                )
            if _out_min_items is not None and effective_min_items is not None:
                _out_min_items[0] = (
                    effective_min_items
                    if _out_min_items[0] is None
                    else max(_out_min_items[0], effective_min_items)
                )
            if effective_min_items is not None and len(current) < effective_min_items:
                issues.append(
                    {
                        "path": path,
                        "code": "MIN_ITEMS",
                        "message": f"Array at {path} length ({len(current)}) is less than minItems ({effective_min_items})",
                    }
                )
            max_items = schema.get("maxItems")
            effective_max_items = max_items if _is_valid_json_int(max_items) else None
            if branch_max_items is not None:
                effective_max_items = (
                    branch_max_items
                    if effective_max_items is None
                    else min(effective_max_items, branch_max_items)
                )
            if _out_max_items is not None and effective_max_items is not None:
                _out_max_items[0] = (
                    effective_max_items
                    if _out_max_items[0] is None
                    else min(_out_max_items[0], effective_max_items)
                )
            if effective_max_items is not None and len(current) > effective_max_items:
                issues.append(
                    {
                        "path": path,
                        "code": "MAX_ITEMS",
                        "message": f"Array at {path} length ({len(current)}) exceeds maxItems ({effective_max_items})",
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
                            _branch_budget=_branch_budget,
                        )
                    )
            elif len(all_item_schemas) == 1:
                if (
                    isinstance(original_val, list)
                    and not isinstance(item_schema, Mapping)
                    and branch_item_validated_val is not None
                    and not any_all_of_issue
                    and (
                        _preserve_outer_keys
                        or not strip_unknown
                        or not any(
                            isinstance(el, (Mapping, list, tuple, set, frozenset))
                            for el in branch_item_validated_val
                        )
                    )
                ):
                    out_items = list(branch_item_validated_val)
                else:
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
                                _branch_budget=_branch_budget,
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
                            _branch_budget=_branch_budget,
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
                            _branch_budget=_branch_budget,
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
                            _branch_budget=_branch_budget,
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
                            _branch_budget=_branch_budget,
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
                            _branch_budget=_branch_budget,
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
                            _branch_budget=_branch_budget,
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
                            _branch_budget=_branch_budget,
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
                            _branch_budget=_branch_budget,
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
            if _out_item_schemas is not None:
                if isinstance(schema.get("items"), Mapping):
                    _out_item_schemas.append(schema["items"])
                _out_item_schemas.extend(branch_item_schemas)
            local_min = schema.get("minItems")
            eff_min = local_min if _is_valid_json_int(local_min) else None
            if branch_min_items is not None:
                eff_min = branch_min_items if eff_min is None else max(eff_min, branch_min_items)
            if _out_min_items is not None and eff_min is not None:
                _out_min_items[0] = eff_min if _out_min_items[0] is None else max(_out_min_items[0], eff_min)
            local_max = schema.get("maxItems")
            eff_max = local_max if _is_valid_json_int(local_max) else None
            if branch_max_items is not None:
                eff_max = branch_max_items if eff_max is None else min(eff_max, branch_max_items)
            if _out_max_items is not None and eff_max is not None:
                _out_max_items[0] = eff_max if _out_max_items[0] is None else min(_out_max_items[0], eff_max)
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
            _branch_budget=[256],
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
