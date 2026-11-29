"""
Architectural & Performance Quality Gates — stdlib-only Python parity for
MutinyBIM (Apache-2.0) harvested patterns:

1. Shrink-only import-layer & runtime cycle ratchet (Tarjan SCC, comment/string/
   docstring/regex-aware import extraction, realpath root containment, smallest-
   baseline & cycle-split enforcement).
2. Static agent script pre-flight linter with closest-name suggestions (zero execution,
   template `${...}` & regex-literal aware lexer, hardened forbidden/import guards).
3. Noisy-run-aware Median-of-N performance budget gate (nearest-rank p50/p95,
   half-up decimal rounding parity, Linux `/proc/cpuinfo` hardware_class parity,
   absolute vs. relative CI mode, dual absFloor + rel regression rule, structural
   invariants, shrink-only known failures).
"""

from __future__ import annotations

import bisect
import math
import os
import platform as _platform
import re
import sys
from collections.abc import Callable, Iterable, Mapping, Sequence
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path
from types import MappingProxyType
from typing import Any

__all__ = [
    # Pattern 2: Shrink-only import-layer & runtime cycle ratchet
    "extract_runtime_imports",
    "find_runtime_cycle_groups",
    "evaluate_layer_rules",
    "evaluate_import_ratchet",
    "scan_directory_import_graph",
    # Pattern 3: Static script pre-flight linter with closest-name hints
    "suggest_closest_names",
    "lint_agent_script_preflight",
    # Pattern 4: Noisy-run-aware Median-of-N perf budget gate
    "PERF_TIMING_UNITS",
    "PERF_STRUCTURAL_UNITS",
    "PERF_BUDGET_DEFAULTS",
    "compute_nearest_rank_percentile",
    "summarize_perf_samples",
    "combine_perf_runs",
    "detect_noisy_perf_host",
    "evaluate_perf_regression",
    "evaluate_perf_budget_gate",
]

_REGEX_PREFIX_KEYWORDS = frozenset(
    {
        "return", "throw", "case", "in", "of", "typeof", "void", "delete",
        "await", "yield", "else", "do", "new", "instanceof",
    }
)


def _is_finite_number(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val)


def _build_newline_offsets(source: str) -> list[int]:
    offsets = [0]
    idx = source.find("\n")
    while idx != -1:
        offsets.append(idx + 1)
        idx = source.find("\n", idx + 1)
    return offsets


def _offset_to_line_binary(newline_offsets: list[int], offset: int) -> int:
    if offset <= 0 or len(newline_offsets) <= 1:
        return 1
    return max(1, bisect.bisect_right(newline_offsets, offset))


def _mask_source_preserve_offsets(source: str, *, language: str = "ts") -> str:
    """
    1:1 offset-preserving lexer masking comments, string/docstring/regex interiors
    to spaces (preserving outer quotes & newlines) while keeping JS template `${...}`
    expressions unmasked code.
    """
    n = len(source)
    out = [""] * n

    if language == "python":
        i = 0
        while i < n:
            ch = source[i]
            if ch == "#":
                while i < n and source[i] != "\n":
                    out[i] = " "
                    i += 1
                continue
            if ch in ('"', "'"):
                pref_idx = i - 1
                while pref_idx >= 0 and source[pref_idx].isalpha():
                    pref_idx -= 1
                prefix_str = (
                    source[pref_idx + 1 : i].lower()
                    if pref_idx < 0 or not (source[pref_idx].isalnum() or source[pref_idx] in ("_", "$"))
                    else ""
                )
                is_fstring = re.fullmatch(r"[rbu]*f[rbu]*", prefix_str) is not None
                if i + 2 < n and source[i + 1] == ch and source[i + 2] == ch:
                    out[i] = out[i + 1] = out[i + 2] = ch
                    i += 3
                    while i < n:
                        if source[i] == "\\" and i + 1 < n:
                            out[i] = " "
                            out[i + 1] = "\n" if source[i + 1] == "\n" else " "
                            i += 2
                            continue
                        if i + 2 < n and source[i] == ch and source[i + 1] == ch and source[i + 2] == ch:
                            out[i] = out[i + 1] = out[i + 2] = ch
                            i += 3
                            break
                        out[i] = "\n" if source[i] == "\n" else " "
                        i += 1
                    continue
                out[i] = ch
                i += 1
                expr_brace_depth = 0
                while i < n:
                    if source[i] == "\\" and i + 1 < n:
                        out[i] = " "
                        out[i + 1] = "\n" if source[i + 1] == "\n" else " "
                        i += 2
                        continue
                    if is_fstring:
                        if source[i] == "{" and i + 1 < n and source[i + 1] == "{":
                            out[i] = out[i + 1] = " "
                            i += 2
                            continue
                        if source[i] == "}" and i + 1 < n and source[i + 1] == "}" and expr_brace_depth == 0:
                            out[i] = out[i + 1] = " "
                            i += 2
                            continue
                        if source[i] == "{":
                            expr_brace_depth += 1
                            out[i] = " "
                            i += 1
                            continue
                        if source[i] == "}" and expr_brace_depth > 0:
                            expr_brace_depth -= 1
                            out[i] = " "
                            i += 1
                            continue
                    if source[i] == ch and expr_brace_depth == 0:
                        out[i] = ch
                        i += 1
                        break
                    if source[i] == "\n":
                        out[i] = "\n"
                        i += 1
                        if expr_brace_depth == 0:
                            break
                        continue
                    out[i] = " "
                    i += 1
                continue
            out[i] = ch
            i += 1
        return "".join(out)

    # JS / TS lexer with comments, strings, regex literals, and template `${...}` depth tracking
    i = 0
    prev_token = "expr"
    template_brace_depths: list[int] = []

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""

        if ch == "/" and nxt == "/":
            out[i] = out[i + 1] = " "
            i += 2
            while i < n and source[i] != "\n":
                out[i] = " "
                i += 1
            continue

        if ch == "/" and nxt == "*":
            out[i] = out[i + 1] = " "
            i += 2
            while i < n:
                if source[i] == "*" and i + 1 < n and source[i + 1] == "/":
                    out[i] = out[i + 1] = " "
                    i += 2
                    break
                out[i] = "\n" if source[i] == "\n" else " "
                i += 1
            continue

        if ch in ('"', "'"):
            out[i] = ch
            i += 1
            while i < n:
                if source[i] == "\\" and i + 1 < n:
                    out[i] = " "
                    out[i + 1] = "\n" if source[i + 1] == "\n" else " "
                    i += 2
                    continue
                if source[i] == ch:
                    out[i] = ch
                    i += 1
                    break
                if source[i] == "\n":
                    out[i] = "\n"
                    i += 1
                    break
                out[i] = " "
                i += 1
            prev_token = "value"
            continue

        if ch == "`":
            out[i] = "`"
            i += 1
            while i < n:
                if source[i] == "\\" and i + 1 < n:
                    out[i] = " "
                    out[i + 1] = "\n" if source[i + 1] == "\n" else " "
                    i += 2
                    continue
                if source[i] == "`":
                    out[i] = "`"
                    i += 1
                    prev_token = "value"
                    break
                if source[i] == "$" and i + 1 < n and source[i + 1] == "{":
                    out[i] = "$"
                    out[i + 1] = "{"
                    i += 2
                    template_brace_depths.append(0)
                    prev_token = "expr"
                    break
                out[i] = "\n" if source[i] == "\n" else " "
                i += 1
            continue

        if ch == "}" and template_brace_depths:
            top = template_brace_depths[-1]
            if top == 0:
                template_brace_depths.pop()
                out[i] = "}"
                i += 1
                while i < n:
                    if source[i] == "\\" and i + 1 < n:
                        out[i] = " "
                        out[i + 1] = "\n" if source[i + 1] == "\n" else " "
                        i += 2
                        continue
                    if source[i] == "`":
                        out[i] = "`"
                        i += 1
                        prev_token = "value"
                        break
                    if source[i] == "$" and i + 1 < n and source[i + 1] == "{":
                        out[i] = "$"
                        out[i + 1] = "{"
                        i += 2
                        template_brace_depths.append(0)
                        prev_token = "expr"
                        break
                    out[i] = "\n" if source[i] == "\n" else " "
                    i += 1
                continue
            template_brace_depths[-1] = top - 1
            out[i] = "}"
            i += 1
            prev_token = "expr"
            continue

        if ch == "{" and template_brace_depths:
            template_brace_depths[-1] += 1
            out[i] = "{"
            i += 1
            prev_token = "expr"
            continue

        if ch == "/" and prev_token == "expr":
            out[i] = "/"
            i += 1
            in_char_class = False
            while i < n:
                rc = source[i]
                if rc == "\\" and i + 1 < n:
                    out[i] = " "
                    out[i + 1] = "\n" if source[i + 1] == "\n" else " "
                    i += 2
                    continue
                if rc == "\n":
                    out[i] = "\n"
                    i += 1
                    break
                if rc == "[":
                    in_char_class = True
                    out[i] = " "
                    i += 1
                    continue
                if rc == "]" and in_char_class:
                    in_char_class = False
                    out[i] = " "
                    i += 1
                    continue
                if rc == "/" and not in_char_class:
                    out[i] = "/"
                    i += 1
                    while i < n and source[i].isalpha():
                        out[i] = source[i]
                        i += 1
                    break
                out[i] = " "
                i += 1
            prev_token = "value"
            continue

        if ch.isalpha() or ch in ("_", "$"):
            start = i
            while i < n and (source[i].isalnum() or source[i] in ("_", "$")):
                out[i] = source[i]
                i += 1
            word = source[start:i]
            prev_token = "expr" if word in _REGEX_PREFIX_KEYWORDS else "value"
            continue

        if ch.isdigit():
            while i < n and (source[i].isalnum() or source[i] in (".", "_")):
                out[i] = source[i]
                i += 1
            prev_token = "value"
            continue

        if ch in (" ", "\t", "\r", "\n"):
            out[i] = ch
            i += 1
            continue

        out[i] = ch
        i += 1
        prev_token = "value" if ch in (")", "]") else "expr"

    return "".join(out)


# ---------------------------------------------------------------------------
# Pattern 2: Shrink-Only Import-Layer & Runtime Cycle Ratchet
# ---------------------------------------------------------------------------

def _is_type_only_import_clause(clause: str) -> bool:
    trimmed = re.sub(r"\s+", " ", clause or "").strip()
    if not trimmed:
        return False
    if re.match(r"^type(?:\s+\*|\s+\{|\s+[A-Za-z_$])", trimmed):
        return True
    m = re.match(r"^\{([\s\S]*)\}$", trimmed)
    if not m:
        return False
    inner = m.group(1).strip()
    if not inner:
        return False
    names = [s.strip() for s in inner.split(",") if s.strip()]
    return len(names) > 0 and all(re.match(r"^type\s+", item) is not None for item in names)


_ESM_CLAUSE_RE = (
    r"(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?"
    r"|[A-Za-z_$][\w$]*(?:\s*,\s*(?:\{[^};]{0,4000}\}|\*\s+as\s+[A-Za-z_$][\w$]*))?"
    r"|\{[^};]{0,4000}\})"
)


def extract_runtime_imports(
    source: str,
    *,
    language: str = "ts",
    include_require: bool = True,
) -> list[dict[str, Any]]:
    """
    Extract runtime import/re-export specifiers from TS/JS or Python source,
    skipping comments, string/docstring/regex bodies, and TS type-only imports
    (`import type`, `export type`, `import { type X }`, `import type X = require(...)`).
    """
    if not isinstance(source, str) or not source:
        return []
    newline_offsets = _build_newline_offsets(source)

    if language == "python":
        masked = _mask_source_preserve_offsets(source, language="python")
        out: list[dict[str, Any]] = []
        seen: set[tuple[str, str]] = set()

        def add_py(spec: str, kind: str, idx: int) -> None:
            key = (spec, kind)
            if not spec or key in seen:
                return
            seen.add(key)
            out.append(
                {
                    "specifier": spec,
                    "kind": kind,
                    "is_relative": spec.startswith("."),
                    "line": _offset_to_line_binary(newline_offsets, idx),
                }
            )

        # Bare-dot relative imports: `from . import foo, bar as b` or parenthesized
        for m in re.finditer(
            r"(?:^|;)[ \t]*from[ \t]+(\.+)[ \t]+import[ \t]+(?:\(([\s\S]*?)\)|([^\n;]+))",
            masked,
            re.MULTILINE,
        ):
            dots = m.group(1)
            names_body = (m.group(2) if m.group(2) is not None else (m.group(3) or "")).replace("\\\n", " ")
            added_any = False
            for part in names_body.split(","):
                sym = re.split(r"\s+as\s+", part.strip())[0].strip()
                if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", sym):
                    add_py(f"{dots}{sym}", "import", m.start())
                    added_any = True
            if not added_any:
                add_py(dots, "import", m.start())

        for m in re.finditer(
            r"(?:^|;)[ \t]*from[ \t]+(\.+[A-Za-z_][A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)[ \t]+import\b",
            masked,
            re.MULTILINE,
        ):
            add_py(m.group(1), "import", m.start())

        for m in re.finditer(
            r"(?:^|;)[ \t]*import[ \t]+([A-Za-z_][A-Za-z0-9_.]*(?:[ \t]*,[ \t]*[A-Za-z_][A-Za-z0-9_.]*(?:[ \t]+as[ \t]+[A-Za-z_][A-Za-z0-9_]*)?)*)",
            masked,
            re.MULTILINE,
        ):
            for part in m.group(1).split(","):
                mod = re.split(r"\s+as\s+", part.strip())[0].strip()
                if mod:
                    add_py(mod, "import", m.start())

        out.sort(key=lambda item: (item["line"], item["specifier"]))
        return out

    masked = _mask_source_preserve_offsets(source, language="ts")
    out = []
    seen_specs: set[str] = set()

    def add(specifier: str, kind: str, idx: int) -> None:
        if not specifier or specifier in seen_specs:
            return
        seen_specs.add(specifier)
        out.append(
            {
                "specifier": specifier,
                "kind": kind,
                "is_relative": specifier.startswith("."),
                "line": _offset_to_line_binary(newline_offsets, idx),
            }
        )

    def read_spec_raw(q_start: int, q_len: int) -> str:
        return source[q_start + 1 : q_start + q_len - 1] if q_len >= 2 else ""

    import_export_re = re.compile(
        rf"(?:^|[;\n}}])\s*(import|export)\s+({_ESM_CLAUSE_RE})\s*from\s*([\"'][^\"'\n]*[\"'])"
    )
    for m in import_export_re.finditer(masked):
        stmt, clause, quoted = m.group(1), m.group(2), m.group(3)
        if not _is_type_only_import_clause(clause):
            raw_m = m.group(0)
            lead = len(raw_m) - len(raw_m.lstrip(" \t\r\n;}"))
            q_off = m.start() + raw_m.rfind(quoted)
            add(read_spec_raw(q_off, len(quoted)), "export" if stmt == "export" else "import", m.start() + lead)

    for m in re.finditer(r"(?:^|[;\n}])\s*import\s*([\"'][^\"'\n]*[\"'])", masked):
        quoted = m.group(1)
        raw_m = m.group(0)
        lead = len(raw_m) - len(raw_m.lstrip(" \t\r\n;}"))
        q_off = m.start() + raw_m.rfind(quoted)
        add(read_spec_raw(q_off, len(quoted)), "side-effect", m.start() + lead)

    if include_require:
        masked_for_req = re.sub(
            r"\b(?:import|export)\s+type\s+[A-Za-z_$][\w$]*\s*=\s*require\s*\(\s*[\"'][^\"'\n]*[\"']\s*\)",
            lambda mt: re.sub(r"[^\n]", " ", mt.group(0)),
            masked,
        )
        for m in re.finditer(r"(?<![.\w$])require\s*\(\s*([\"'][^\"'\n]*[\"'])\s*\)", masked_for_req):
            quoted = m.group(1)
            q_off = m.start() + m.group(0).rfind(quoted)
            add(read_spec_raw(q_off, len(quoted)), "require", m.start())

    out.sort(key=lambda item: (item["line"], item["specifier"]))
    return out


def _normalize_graph(graph: Mapping[str, Iterable[str]] | None) -> dict[str, list[str]]:
    adj: dict[str, list[str]] = {}
    if not isinstance(graph, Mapping):
        return adj
    for raw_from, raw_targets in graph.items():
        node = str(raw_from)
        targets = sorted({str(t) for t in (raw_targets or ())})
        adj[node] = targets
    return adj


def find_runtime_cycle_groups(
    graph: Mapping[str, Iterable[str]],
    *,
    include_self_loops: bool = True,
) -> list[list[str]]:
    """Iterative Tarjan's SCC algorithm returning deterministically sorted cycle groups."""
    adj = _normalize_graph(graph)
    nodes = sorted(adj.keys())

    next_index = 0
    index_map: dict[str, int] = {}
    lowlink: dict[str, int] = {}
    on_stack: set[str] = set()
    tarjan_stack: list[str] = []
    groups: list[list[str]] = []

    for start_node in nodes:
        if start_node in index_map:
            continue

        call_stack: list[list[Any]] = [[start_node, adj.get(start_node, []), 0]]
        index_map[start_node] = next_index
        lowlink[start_node] = next_index
        next_index += 1
        tarjan_stack.append(start_node)
        on_stack.add(start_node)

        while call_stack:
            frame = call_stack[-1]
            curr_node: str = frame[0]
            neighbors: list[str] = frame[1]
            edge_idx: int = frame[2]

            if edge_idx < len(neighbors):
                nxt = neighbors[edge_idx]
                frame[2] = edge_idx + 1
                if nxt not in adj:
                    continue
                if nxt not in index_map:
                    index_map[nxt] = next_index
                    lowlink[nxt] = next_index
                    next_index += 1
                    tarjan_stack.append(nxt)
                    on_stack.add(nxt)
                    call_stack.append([nxt, adj.get(nxt, []), 0])
                elif nxt in on_stack:
                    lowlink[curr_node] = min(lowlink[curr_node], index_map[nxt])
            else:
                call_stack.pop()
                if call_stack:
                    parent = call_stack[-1][0]
                    lowlink[parent] = min(lowlink[parent], lowlink[curr_node])

                if lowlink[curr_node] == index_map[curr_node]:
                    component: list[str] = []
                    while tarjan_stack:
                        member = tarjan_stack.pop()
                        on_stack.discard(member)
                        component.append(member)
                        if member == curr_node:
                            break
                    component.sort()
                    if len(component) > 1:
                        groups.append(component)
                    elif include_self_loops and curr_node in adj.get(curr_node, []):
                        groups.append(component)

    groups.sort(key=lambda g: (g[0], len(g)))
    return groups


def _compile_node_matcher(matcher: Any) -> Callable[[str, bool], bool]:
    if callable(matcher):
        def _call(node: str, is_rel: bool) -> bool:
            try:
                return bool(matcher(node, is_rel))
            except TypeError:
                return bool(matcher(node))
        return _call
    if isinstance(matcher, re.Pattern):
        return lambda node, _rel: matcher.search(node) is not None
    if isinstance(matcher, str):
        return lambda node, _rel: node.startswith(matcher)
    if isinstance(matcher, (list, tuple, set)):
        compiled = [_compile_node_matcher(m) for m in matcher]
        return lambda node, is_rel: any(fn(node, is_rel) for fn in compiled)
    return lambda _node, _rel: False


def evaluate_layer_rules(
    graph: Mapping[str, Iterable[str]],
    rules: Sequence[Mapping[str, Any]] = (),
    *,
    relative_edges: Iterable[str] = (),
) -> dict[str, list[str]]:
    """Evaluate architectural import-layer rules against a dependency graph."""
    adj = _normalize_graph(graph)
    rel_set = set(relative_edges or ())
    out: dict[str, list[str]] = {}

    for rule in rules:
        rule_id = rule.get("id") if isinstance(rule, Mapping) else None
        if not isinstance(rule_id, str) or not rule_id.strip():
            continue
        from_match = _compile_node_matcher(rule.get("from"))
        to_match = _compile_node_matcher(rule.get("to"))
        require_rel = bool(rule.get("require_relative", rule.get("requireRelative", False)))
        forbid_rel = bool(rule.get("forbid_relative", rule.get("forbidRelative", False)))
        allow_self = bool(rule.get("allow_self_edge", rule.get("allowSelfEdge", False)))

        found: list[str] = []
        for frm, targets in adj.items():
            if not from_match(frm, False):
                continue
            for to in targets:
                if to == frm and not allow_self:
                    continue
                edge_key = f"{frm} -> {to}"
                is_rel = edge_key in rel_set
                if require_rel and not is_rel:
                    continue
                if forbid_rel and is_rel:
                    continue
                if to_match(to, is_rel):
                    found.append(edge_key)
        found.sort()
        out[rule_id] = found

    return out


def evaluate_import_ratchet(
    *,
    graph: Mapping[str, Iterable[str]],
    relative_edges: Iterable[str] = (),
    rules: Sequence[Mapping[str, Any]] = (),
    baseline: Mapping[str, Any] | None = None,
    include_self_loops: bool = True,
    strict_stale: bool = False,
) -> dict[str, Any]:
    """Evaluate a shrink-only import-layer and runtime-cycle ratchet against a baseline."""
    cycle_groups = find_runtime_cycle_groups(graph, include_self_loops=include_self_loops)
    layer_violations = evaluate_layer_rules(graph, rules, relative_edges=relative_edges)

    base = baseline if isinstance(baseline, Mapping) else {}
    raw_cycles = base.get("runtime_cycle_groups", base.get("runtimeCycleGroups", ()))
    baseline_cycles = [sorted({str(x) for x in g}) for g in raw_cycles if isinstance(g, (list, tuple))]
    baseline_order = sorted(
        [(idx, b, set(b)) for idx, b in enumerate(baseline_cycles)],
        key=lambda item: (len(item[1]), item[0]),
    )
    raw_layers = base.get("layer_violations", base.get("layerViolations", {}))
    baseline_layers = raw_layers if isinstance(raw_layers, Mapping) else {}

    failures: list[str] = []
    stale: list[str] = []
    matched_groups_by_baseline: dict[int, list[list[str]]] = {}

    for group in cycle_groups:
        hit_idx = -1
        for idx, _b, b_set in baseline_order:
            if all(f in b_set for f in group):
                hit_idx = idx
                break
        if hit_idx < 0:
            failures.append(f"New or grown runtime import cycle ({len(group)} files): {', '.join(group)}")
        else:
            matched_groups_by_baseline.setdefault(hit_idx, []).append(group)

    for idx, b in enumerate(baseline_cycles):
        matched = matched_groups_by_baseline.get(idx)
        if not matched:
            stale.append(
                f"Baseline cycle group {idx} ({len(b)} files) is gone: remove it from baseline ({', '.join(b)})"
            )
        elif len(matched) > 1:
            desc = "; ".join(f"[{', '.join(g)}]" for g in matched)
            stale.append(f"Baseline cycle group {idx} split into {len(matched)} smaller cycles ({desc}): update baseline")
        elif len(matched[0]) < len(b):
            stale.append(
                f"Baseline cycle group {idx} shrank from {len(b)} to {len(matched[0])} files: tighten baseline"
            )

    for rule in rules:
        rule_id = rule.get("id") if isinstance(rule, Mapping) else None
        if not isinstance(rule_id, str) or not rule_id.strip():
            continue
        allowed = set(baseline_layers.get(rule_id, ()) or ())
        now = set(layer_violations.get(rule_id, ()) or ())
        why = rule.get("why")
        why_suffix = f" ({why})" if why else ""
        for edge in sorted(now):
            if edge not in allowed:
                failures.append(f"{rule_id}{why_suffix}: {edge}")
        for edge in sorted(allowed):
            if edge not in now:
                stale.append(f'{rule_id}: "{edge}" no longer occurs: remove it from baseline')

    ok = len(failures) == 0 and (not strict_stale or len(stale) == 0)
    return {
        "ok": ok,
        "cycle_groups": cycle_groups,
        "layer_violations": layer_violations,
        "failures": failures,
        "stale": stale,
    }


def _is_within_root(target: Path, real_root: Path) -> bool:
    try:
        target.relative_to(real_root)
        return True
    except ValueError:
        return False


def scan_directory_import_graph(
    root_dir: str | os.PathLike[str],
    *,
    dirs: Sequence[str] = (".",),
    extensions: Sequence[str] = (".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"),
    ignore_dirs: Sequence[str] = ("node_modules", "__tests__", "__pycache__", "dist", "build", ".git", ".next"),
    include_tests: bool = False,
    resolve_package: Callable[[str, str, str], str | None] | None = None,
) -> dict[str, Any]:
    """Scan directories and build a normalized runtime import graph with realpath root containment."""
    raw_root = os.fspath(root_dir) if isinstance(root_dir, (str, os.PathLike)) else ""
    if not isinstance(raw_root, str) or not raw_root.strip():
        raise ValueError('[scan_directory_import_graph] "root_dir" must be a non-empty path.')
    real_root = Path(raw_root).resolve()
    ext_set = {e.lower() if e.startswith(".") else f".{e.lower()}" for e in extensions}
    ignore_set = set(ignore_dirs)
    files: list[Path] = []
    seen_real_files: set[Path] = set()
    visited_real_dirs: set[Path] = set()

    def walk_contained(start_dir: Path) -> None:
        try:
            real_dir = start_dir.resolve()
        except OSError:
            return
        if not real_dir.exists() or not _is_within_root(real_dir, real_root) or real_dir in visited_real_dirs:
            return
        visited_real_dirs.add(real_dir)
        try:
            entries = sorted(real_dir.iterdir(), key=lambda p: p.name)
        except OSError:
            return
        for entry in entries:
            if entry.name in ignore_set:
                continue
            try:
                real_entry = entry.resolve()
            except OSError:
                continue
            if not _is_within_root(real_entry, real_root):
                continue
            if real_entry.is_dir():
                walk_contained(real_entry)
            elif real_entry.is_file():
                lower = entry.name.lower()
                if lower.endswith(".d.ts"):
                    continue
                if not include_tests and (
                    re.search(r"\.(?:test|spec)\.[a-z]+$", lower) or re.match(r"^test[_-]", lower)
                ):
                    continue
                if real_entry.suffix.lower() in ext_set and real_entry not in seen_real_files:
                    seen_real_files.add(real_entry)
                    files.append(real_entry)

    for rel_dir in dirs:
        candidate = (real_root / rel_dir).resolve()
        if not candidate.exists():
            continue
        if not _is_within_root(candidate, real_root):
            raise ValueError(f'[scan_directory_import_graph] Directory "{rel_dir}" escapes root_dir.')
        walk_contained(candidate)

    files.sort()

    def contained_file(candidate: Path) -> Path | None:
        try:
            real_cand = candidate.resolve()
            if not _is_within_root(real_cand, real_root):
                return None
            return real_cand if real_cand.is_file() else None
        except OSError:
            return None

    def try_resolve(base_path: Path) -> Path | None:
        direct = contained_file(base_path)
        if direct is not None:
            return direct
        stem = re.sub(r"\.(?:js|mjs|cjs|jsx|ts|tsx|py)$", "", str(base_path), flags=re.IGNORECASE)
        for ext in sorted(ext_set):
            hit = contained_file(Path(f"{stem}{ext}"))
            if hit is not None:
                return hit
        for ext in sorted(ext_set):
            idx_name = "__init__.py" if ext == ".py" else f"index{ext}"
            hit = contained_file(base_path / idx_name)
            if hit is not None:
                return hit
        return None

    def to_rel(p: Path) -> str:
        return p.relative_to(real_root).as_posix()

    graph: dict[str, list[str]] = {}
    relative_edges: set[str] = set()

    for fpath in files:
        from_rel = to_rel(fpath)
        lang = "python" if fpath.suffix.lower() == ".py" else "ts"
        source = fpath.read_text(encoding="utf-8", errors="replace")
        imports = extract_runtime_imports(source, language=lang)
        targets: set[str] = set()

        for imp in imports:
            spec = imp["specifier"]
            resolved: Path | None = None
            if imp["is_relative"]:
                if lang == "python":
                    dots = len(spec) - len(spec.lstrip("."))
                    mod_tail = spec[dots:].replace(".", "/")
                    anchor = fpath.parent
                    for _ in range(max(0, dots - 1)):
                        anchor = anchor.parent
                    cand = anchor / mod_tail if mod_tail else anchor
                    resolved = try_resolve(cand)
                else:
                    resolved = try_resolve(fpath.parent / spec)
            elif callable(resolve_package):
                pkg_target = resolve_package(spec, str(fpath), str(real_root))
                if isinstance(pkg_target, str) and pkg_target:
                    cand = Path(pkg_target) if Path(pkg_target).is_absolute() else (real_root / pkg_target)
                    resolved = try_resolve(cand)

            if resolved is not None:
                to_rel_path = to_rel(resolved)
                targets.add(to_rel_path)
                if imp["is_relative"]:
                    relative_edges.add(f"{from_rel} -> {to_rel_path}")

        graph[from_rel] = sorted(targets)

    return {
        "graph": graph,
        "relative_edges": sorted(relative_edges),
        "files": [to_rel(p) for p in files],
    }


# ---------------------------------------------------------------------------
# Pattern 3: Static Agent Script Pre-Flight Linter with Closest-Name Hints
# ---------------------------------------------------------------------------

def _bounded_edit_distance(a: str, b: str, max_dist: int = 3) -> int:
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


def suggest_closest_names(
    want: str,
    candidates: Iterable[str],
    *,
    limit: int = 4,
) -> list[str]:
    """Suggest up to `limit` real candidate names closest to a mistyped identifier."""
    cap_limit = limit if isinstance(limit, int) and not isinstance(limit, bool) and limit > 0 else 4
    clean_want = want.strip()[:64] if isinstance(want, str) else ""
    unique = list(dict.fromkeys(c for c in candidates if isinstance(c, str) and c.strip()))
    if not clean_want:
        return unique[:cap_limit]

    w = clean_want.lower()
    within = sorted(
        (h for h in unique if w in h.lower() or h.lower() in w),
        key=lambda h: (abs(len(h) - len(clean_want)), h),
    )
    within_set = set(within)
    prefix_len = min(4, len(w))
    same_start = sorted(
        h for h in unique if h not in within_set and len(w) >= 2 and h.lower()[:prefix_len] == w[:prefix_len]
    )
    taken = within_set | set(same_start)

    fuzzy_scored: list[tuple[int, str]] = []
    for h in unique:
        if h in taken:
            continue
        hl = h.lower()
        cap = min(16, max(2, int(max(len(w), len(hl)) * 0.4)))
        dist = _bounded_edit_distance(w, hl, cap)
        if dist <= cap:
            fuzzy_scored.append((dist, h))
    fuzzy_scored.sort(key=lambda pair: (pair[0], pair[1]))

    return (within + same_start + [h for _, h in fuzzy_scored])[:cap_limit]


def _script_declares_own_binding(masked_code: str, name: str) -> bool:
    esc = re.escape(name)
    patterns = (
        rf"\b(?:const|let|var|function|class)\s+{esc}\b",
        rf"\b(?:const|let|var)\s+[^;\n]*,\s*{esc}\b",
        rf"\b(?:const|let|var)\s*[\[\{{][^;\n]*\b{esc}\b",
        rf"\bcatch\s*\(\s*{esc}\b",
        rf"\b{esc}\s*=>",
        rf"(?:\bfunction\s*[A-Za-z_$]*\s*|\basync\s+)?\([^)\n]*\b{esc}\b[^)\n]*\)\s*(?:=>|\{{)",
    )
    return any(re.search(p, masked_code) is not None for p in patterns)


_DEFAULT_FORBIDDEN_SCRIPT_PATTERNS: tuple[dict[str, Any], ...] = (
    {"id": "eval", "pattern": re.compile(r"(?<![.\w$])eval\b"), "message": "Dynamic eval() is forbidden in deterministic scripts."},
    {"id": "function-ctor", "pattern": re.compile(r"(?<![.\w$])Function\b"), "message": "Function() constructor is forbidden in deterministic scripts."},
    {"id": "constructor-escape", "pattern": re.compile(r"(?:\.constructor\b|\bconstructor\s*[:=}\]])"), "message": ".constructor reflection is forbidden in deterministic scripts."},
    {"id": "reflect-construct", "pattern": re.compile(r"\bReflect\.construct\b"), "message": "Reflect.construct() is forbidden in deterministic scripts."},
    {"id": "global-escape", "pattern": re.compile(r"(?<![.\w$])(?:globalThis|window|global|self)\b"), "message": "Global object access (globalThis/window/global/self) is forbidden in deterministic scripts."},
    {"id": "process-global", "pattern": re.compile(r"(?<![.\w$])process\b"), "message": "Direct process access is forbidden in deterministic scripts."},
    {"id": "network-fetch", "pattern": re.compile(r"(?<![.\w$])(?:fetch|XMLHttpRequest|WebSocket)\b"), "message": "Network I/O is forbidden in deterministic scripts."},
    {"id": "timers", "pattern": re.compile(r"(?<![.\w$])(?:setTimeout|setInterval|setImmediate)\b"), "message": "Timers are forbidden in deterministic scripts."},
    {"id": "nondeterministic-random", "pattern": re.compile(r"\bMath\.random\b"), "message": "Math.random() is non-deterministic; use a seeded RNG from the script context."},
    {"id": "nondeterministic-clock", "pattern": re.compile(r"\bDate\.now\b|\bnew\s+Date\b|\bperformance\.now\b"), "message": "Wall-clock Date/performance.now access is non-deterministic in scripts."},
)

_FORBIDDEN_BRACKET_KEYS = frozenset(
    {"constructor", "__proto__", "prototype", "eval", "Function", "process", "globalThis"}
)

_JS_ARRAY_PROTO_METHODS = frozenset(
    {
        "at", "concat", "copyWithin", "entries", "every", "fill", "filter", "find",
        "findIndex", "findLast", "findLastIndex", "flat", "flatMap", "forEach",
        "includes", "indexOf", "join", "keys", "lastIndexOf", "length", "map",
        "pop", "push", "reduce", "reduceRight", "reverse", "shift", "slice",
        "some", "sort", "splice", "toLocaleString", "toReversed", "toSorted",
        "toSpliced", "toString", "unshift", "values", "with",
    }
)


def lint_agent_script_preflight(
    source: str,
    *,
    allowed_imports: Sequence[str | re.Pattern[str]] | None = None,
    check_default_forbidden: bool = True,
    forbidden_patterns: Sequence[Mapping[str, Any]] = (),
    required_export_pattern: re.Pattern[str] | None = None,
    required_export_message: str | None = None,
    required_import_from: str | None = None,
    required_import_symbol: str | None = None,
    allowed_kinds: Sequence[str] | None = None,
    kit_namespaces: Mapping[str, Sequence[str] | Mapping[str, Any]] | None = None,
    kit_module: str | None = None,
    require_kit_import: bool = True,
    skip_array_prototype: bool = True,
    reference_hint: str | None = None,
    valid_commands: Sequence[str] | None = None,
    command_call_pattern: re.Pattern[str] | None = None,
    reads: Mapping[str, Any] | None = None,
    read_requirements: Sequence[Mapping[str, Any]] = (),
) -> dict[str, Any]:
    """Static zero-execution pre-flight linter for agent-authored scripts."""
    raw = source if isinstance(source, str) else ""
    findings: list[dict[str, Any]] = []

    if not raw.strip():
        findings.append({"line": 1, "rule": "shape", "severity": "error", "message": "Script source is empty."})
        return {
            "ok": False,
            "errors": findings,
            "warnings": [],
            "findings": findings,
            "summary": "Preflight failed: 1 error(s), 0 warning(s).",
        }

    code_only = _mask_source_preserve_offsets(raw, language="ts")
    newline_offsets = _build_newline_offsets(raw)
    masked_lines = code_only.split("\n")

    def read_raw_string(q_start: int, q_len: int) -> str:
        return raw[q_start + 1 : q_start + q_len - 1] if q_len >= 2 else ""

    esm_re = re.compile(
        rf"(?:^|[;\n}}])\s*(?:import|export)\s*(?:{_ESM_CLAUSE_RE}\s*from\s*)?([\"'][^\"'\n]*[\"'])"
    )

    if allowed_imports is not None:
        allowed_desc = (
            ", ".join(x.pattern if isinstance(x, re.Pattern) else str(x) for x in allowed_imports)
            or "(none)"
        )

        def check_spec(spec: str, offset: int) -> None:
            ok_imp = any(
                (entry.search(spec) is not None if isinstance(entry, re.Pattern) else spec == str(entry))
                for entry in allowed_imports
            )
            if not ok_imp:
                line = _offset_to_line_binary(newline_offsets, offset)
                findings.append(
                    {
                        "line": line,
                        "rule": "source",
                        "severity": "error",
                        "message": f'Line {line} imports disallowed module "{spec}". Allowed: {allowed_desc}.',
                    }
                )

        for m in esm_re.finditer(code_only):
            quoted = m.group(1)
            raw_m = m.group(0)
            lead = len(raw_m) - len(raw_m.lstrip(" \t\r\n;}"))
            q_off = m.start() + raw_m.rfind(quoted)
            check_spec(read_raw_string(q_off, len(quoted)), m.start() + lead)

        for m in re.finditer(r"\bimport\s*\(\s*([^)]*)\)", code_only):
            inner = m.group(1).strip()
            lit_m = re.fullmatch(r"([\"'][^\"'\n]*[\"'])\s*(?:,[\s\S]*)?", inner)
            if lit_m:
                q_off = m.start() + m.group(0).find(lit_m.group(1))
                check_spec(read_raw_string(q_off, len(lit_m.group(1))), m.start())
            else:
                line = _offset_to_line_binary(newline_offsets, m.start())
                findings.append(
                    {
                        "line": line,
                        "rule": "source",
                        "severity": "error",
                        "message": f"Line {line} uses dynamic import() with a non-literal specifier, which is forbidden when allowed_imports is enforced.",
                    }
                )

        for m in re.finditer(r"(?<![.\w$])require\s*\(\s*([^)]*)\)", code_only):
            inner = m.group(1).strip()
            lit_m = re.fullmatch(r"([\"'][^\"'\n]*[\"'])", inner)
            if lit_m:
                q_off = m.start() + m.group(0).find(lit_m.group(1))
                check_spec(read_raw_string(q_off, len(lit_m.group(1))), m.start())
            else:
                line = _offset_to_line_binary(newline_offsets, m.start())
                findings.append(
                    {
                        "line": line,
                        "rule": "source",
                        "severity": "error",
                        "message": f"Line {line} uses require() with a non-literal specifier, which is forbidden when allowed_imports is enforced.",
                    }
                )

    combined_forbidden = list(_DEFAULT_FORBIDDEN_SCRIPT_PATTERNS) if check_default_forbidden else []
    combined_forbidden.extend(forbidden_patterns)
    for rule in combined_forbidden:
        pat = rule.get("pattern") if isinstance(rule, Mapping) else None
        if isinstance(pat, str):
            pat = re.compile(pat)
        if not isinstance(pat, re.Pattern):
            continue
        for m in pat.finditer(code_only):
            line = _offset_to_line_binary(newline_offsets, m.start())
            findings.append(
                {
                    "line": line,
                    "rule": "source",
                    "severity": "warning" if rule.get("severity") == "warning" else "error",
                    "message": f"Line {line}: {rule.get('message') or 'Forbidden pattern detected.'}",
                }
            )
    if check_default_forbidden:
        for m in re.finditer(r"\[\s*([\"'][^\"'\n]*[\"'])\s*\]", code_only):
            quoted = m.group(1)
            q_off = m.start() + m.group(0).find(quoted)
            prop_key = read_raw_string(q_off, len(quoted))
            if prop_key in _FORBIDDEN_BRACKET_KEYS:
                line = _offset_to_line_binary(newline_offsets, m.start())
                findings.append(
                    {
                        "line": line,
                        "rule": "source",
                        "severity": "error",
                        "message": f"Line {line}: Bracket property access ['{prop_key}'] is forbidden in deterministic scripts.",
                    }
                )

    if required_export_pattern is not None:
        export_idx = next((idx for idx, ln in enumerate(masked_lines) if re.match(r"^\s*export\s+default\b", ln)), -1)
        if export_idx < 0:
            findings.append(
                {
                    "line": 1,
                    "rule": "shape",
                    "severity": "error",
                    "message": required_export_message or "Script is missing a default export.",
                }
            )
        elif required_export_pattern.search(masked_lines[export_idx]) is None and required_export_pattern.search(code_only) is None:
            findings.append(
                {
                    "line": export_idx + 1,
                    "rule": "shape",
                    "severity": "error",
                    "message": required_export_message or f"Line {export_idx + 1}: default export does not match expected shape.",
                }
            )

    if required_import_from and required_import_symbol:
        sym_re = re.compile(rf"\b{re.escape(required_import_symbol)}\b")
        found_req = False
        for m in re.finditer(r"\bimport\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^};]{0,4000})\}\s*from\s*([\"'][^\"'\n]*[\"'])", code_only):
            quoted = m.group(2)
            q_off = m.start() + m.group(0).rfind(quoted)
            if read_raw_string(q_off, len(quoted)) == required_import_from and sym_re.search(m.group(1)):
                found_req = True
                break
        if not found_req:
            findings.append(
                {
                    "line": 1,
                    "rule": "shape",
                    "severity": "error",
                    "message": f'Script does not import {required_import_symbol} from "{required_import_from}".',
                }
            )

    if allowed_kinds:
        exp_m = re.search(r"\bexport\s+default\b", code_only)
        search_start = exp_m.start() if exp_m else 0
        kind_m = re.search(r"\bkind\s*:\s*([\"'][^\"'\n]*[\"'])", code_only[search_start:])
        if kind_m is None:
            allowed_kinds_display = '" | "'.join(allowed_kinds)
            findings.append(
                {
                    "line": 1,
                    "rule": "shape",
                    "severity": "error",
                    "message": f'Script does not declare kind: "{allowed_kinds_display}".',
                }
            )
        else:
            abs_idx = search_start + kind_m.start()
            q_off = abs_idx + kind_m.group(0).rfind(kind_m.group(1))
            declared_kind = read_raw_string(q_off, len(kind_m.group(1)))
            if declared_kind not in allowed_kinds:
                line = _offset_to_line_binary(newline_offsets, abs_idx)
                near = suggest_closest_names(declared_kind, allowed_kinds)
                near_part = f" Near: {', '.join(near)}." if near else ""
                findings.append(
                    {
                        "line": line,
                        "rule": "shape",
                        "severity": "error",
                        "message": f'Line {line} declares unknown kind "{declared_kind}".{near_part} Allowed: {", ".join(allowed_kinds)}.',
                    }
                )

    if kit_namespaces:
        local_to_canonical: dict[str, str] = {}
        body_for_shadow = re.sub(
            rf"(?:^|[;\n}}])\s*import\s*(?:{_ESM_CLAUSE_RE}\s*from\s*)?[\"'][^\"'\n]*[\"']\s*;?",
            lambda mt: re.sub(r"[^\n]", " ", mt.group(0)),
            code_only,
        )

        if kit_module and kit_module.strip() and require_kit_import:
            target_mod = kit_module.strip()
            for m in re.finditer(r"\bimport\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^};]{0,4000})\}\s*from\s*([\"'][^\"'\n]*[\"'])", code_only):
                quoted = m.group(2)
                q_off = m.start() + m.group(0).rfind(quoted)
                if read_raw_string(q_off, len(quoted)) != target_mod:
                    continue
                for part in m.group(1).split(","):
                    clean = re.sub(r"^type\s+", "", part.strip())
                    if not clean:
                        continue
                    as_m = re.fullmatch(r"([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)", clean)
                    if as_m:
                        if as_m.group(1) in kit_namespaces:
                            local_to_canonical[as_m.group(2)] = as_m.group(1)
                    elif clean in kit_namespaces:
                        local_to_canonical[clean] = clean
        else:
            for k in kit_namespaces.keys():
                if isinstance(k, str) and k:
                    local_to_canonical[k] = k

        if local_to_canonical:
            alt = "|".join(re.escape(n) for n in local_to_canonical.keys())
            call_re = re.compile(rf"(?<![.\w$\"'`])({alt})\.([A-Za-z_$][\w$]*)")
            seen_kit: set[str] = set()
            for m in call_re.finditer(code_only):
                local_ns, member = m.group(1), m.group(2)
                canonical_ns = local_to_canonical[local_ns]
                raw_spec = kit_namespaces[canonical_ns]
                members = list(raw_spec.keys()) if isinstance(raw_spec, Mapping) else list(raw_spec)
                if member in members:
                    continue
                if skip_array_prototype and member in _JS_ARRAY_PROTO_METHODS:
                    continue
                if _script_declares_own_binding(body_for_shadow, local_ns):
                    continue
                dedup = f"{local_ns}.{member}"
                if dedup in seen_kit:
                    continue
                seen_kit.add(dedup)
                line = _offset_to_line_binary(newline_offsets, m.start())
                near = suggest_closest_names(member, members)
                near_part = f" Near: {', '.join(f'{canonical_ns}.{n}' for n in near)}." if near else ""
                hint_part = f" {reference_hint}" if reference_hint else ""
                findings.append(
                    {
                        "line": line,
                        "rule": "kit",
                        "severity": "warning",
                        "namespace": canonical_ns,
                        "member": member,
                        "suggestions": [f"{canonical_ns}.{n}" for n in near],
                        "message": f"Line {line} calls {local_ns}.{member}, which does not exist on {canonical_ns}.{near_part}{hint_part}",
                    }
                )

    if valid_commands:
        valid_set = set(valid_commands)
        uses_default = command_call_pattern is None
        cmd_re = command_call_pattern or re.compile(
            r"\b(?:ctx\.edit|emit)\(\s*\{\s*type\s*:\s*([\"'][^\"'\n]*[\"'])"
        )
        seen_cmd: set[str] = set()
        for m in cmd_re.finditer(code_only):
            cmd_type = m.group(1) or ""
            if uses_default or (len(cmd_type) >= 2 and cmd_type[0] in ('"', "'")):
                q_off = m.start() + m.group(0).rfind(m.group(1))
                cmd_type = read_raw_string(q_off, len(m.group(1)))
            if not cmd_type or cmd_type in valid_set or cmd_type in seen_cmd:
                continue
            seen_cmd.add(cmd_type)
            line = _offset_to_line_binary(newline_offsets, m.start())
            near = suggest_closest_names(cmd_type, valid_commands)
            near_part = f" Near: {', '.join(near)}." if near else ""
            findings.append(
                {
                    "line": line,
                    "rule": "command",
                    "severity": "warning",
                    "command": cmd_type,
                    "suggestions": near,
                    "message": f'Line {line} emits unknown command "{cmd_type}".{near_part}',
                }
            )

    if read_requirements:
        reads_map = dict(reads) if isinstance(reads, Mapping) else {}
        for req in read_requirements:
            call_pat = req.get("call_pattern", req.get("callPattern"))
            if isinstance(call_pat, str):
                call_pat = re.compile(call_pat)
            if not isinstance(call_pat, re.Pattern):
                continue
            call_m = call_pat.search(code_only)
            if call_m is None:
                continue
            req_fn = req.get("requires_read", req.get("requiresRead"))
            satisfied = bool(req_fn(reads_map)) if callable(req_fn) else False
            unless_pat = req.get("unless_pattern", req.get("unlessPattern"))
            if isinstance(unless_pat, str):
                unless_pat = re.compile(unless_pat)
            drawn = isinstance(unless_pat, re.Pattern) and unless_pat.search(code_only) is not None
            if not satisfied and not drawn:
                line = _offset_to_line_binary(newline_offsets, call_m.start())
                msg = req.get("message")
                rendered = msg(line) if callable(msg) else (msg or f"Line {line} requires undeclared read slice data.")
                findings.append(
                    {
                        "line": line,
                        "rule": "reads",
                        "severity": "warning",
                        "requirement_id": req.get("id"),
                        "message": rendered,
                    }
                )

    findings.sort(key=lambda f: (f["line"], f["rule"], f["message"]))
    errors = [f for f in findings if f["severity"] == "error"]
    warnings = [f for f in findings if f["severity"] != "error"]
    status = "passed" if not errors else "failed"
    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "warnings": warnings,
        "findings": findings,
        "summary": f"Preflight {status}: {len(errors)} error(s), {len(warnings)} warning(s).",
    }


# ---------------------------------------------------------------------------
# Pattern 4: Noisy-Run-Aware Median-of-N Perf Budget Gate
# ---------------------------------------------------------------------------

PERF_TIMING_UNITS = ("ms", "us", "ns", "frameMs")
PERF_STRUCTURAL_UNITS = ("MB", "KB", "count", "ratio")

PERF_BUDGET_DEFAULTS = MappingProxyType(
    {
        "noisy_load_ratio": 0.75,
        "noisy_min_free_mem_gb": 4.0,
        "tolerances": MappingProxyType(
            {
                "ms": MappingProxyType({"rel": MappingProxyType({"p50": 0.25, "p95": 0.5}), "abs_floor": 5.0}),
                "frameMs": MappingProxyType({"rel": MappingProxyType({"p50": 0.15, "p95": 0.3}), "abs_floor": 1.5}),
                "us": MappingProxyType({"rel": MappingProxyType({"p50": 0.25, "p95": 0.5}), "abs_floor": 1.0}),
                "ns": MappingProxyType({"rel": MappingProxyType({"p50": 0.25, "p95": 0.5}), "abs_floor": 200.0}),
                "MB": MappingProxyType({"rel": MappingProxyType({"p50": 0.1, "p95": 0.15}), "abs_floor": 32.0}),
                "KB": MappingProxyType({"rel": MappingProxyType({"p50": 0.1, "p95": 0.15}), "abs_floor": 4.0}),
                "count": MappingProxyType({"rel": MappingProxyType({"p50": 0.0, "p95": 0.0}), "abs_floor": 0.0}),
                "ratio": MappingProxyType({"rel": MappingProxyType({"p50": 0.05, "p95": 0.1}), "abs_floor": 0.02}),
            }
        ),
    }
)


def _round_digits(val: float, digits: int = 2) -> float:
    """Deterministic decimal half-up rounding matching JS `roundDigits` without `-0.0`."""
    q = Decimal(1) if digits <= 0 else Decimal("1e-" + str(digits))
    rounded = float(Decimal(str(float(val))).quantize(q, rounding=ROUND_HALF_UP))
    return 0.0 if rounded == 0.0 else rounded


def compute_nearest_rank_percentile(values: Sequence[float | int], p: float) -> float | None:
    """Deterministic nearest-rank percentile over finite numeric samples."""
    if not _is_finite_number(p) or p < 0 or p > 1:
        raise ValueError("[compute_nearest_rank_percentile] Percentile p must be a finite number in [0, 1].")
    if not isinstance(values, Sequence) or isinstance(values, (str, bytes, bytearray)):
        return None
    finite = sorted(float(v) for v in values if _is_finite_number(v))
    if not finite:
        return None
    rank = min(len(finite) - 1, max(0, math.ceil(p * len(finite)) - 1))
    return finite[rank]


def summarize_perf_samples(values: Sequence[float | int], *, digits: int = 2) -> dict[str, Any] | None:
    """Summarize numeric samples into `{p50, p95, n}` in a single sort pass."""
    if not isinstance(values, Sequence) or isinstance(values, (str, bytes, bytearray)):
        return None
    sorted_vals = sorted(float(v) for v in values if _is_finite_number(v))
    if not sorted_vals:
        return None
    idx50 = min(len(sorted_vals) - 1, max(0, math.ceil(0.5 * len(sorted_vals)) - 1))
    idx95 = min(len(sorted_vals) - 1, max(0, math.ceil(0.95 * len(sorted_vals)) - 1))
    return {
        "p50": _round_digits(sorted_vals[idx50], digits),
        "p95": _round_digits(sorted_vals[idx95], digits),
        "n": len(sorted_vals),
    }


def _is_valid_perf_summary(s: Any) -> bool:
    if not isinstance(s, Mapping):
        return False
    p50, p95, n = s.get("p50"), s.get("p95"), s.get("n")
    return (
        _is_finite_number(p50)
        and _is_finite_number(p95)
        and float(p95) >= float(p50)
        and isinstance(n, int)
        and not isinstance(n, bool)
        and n >= 1
    )


def combine_perf_runs(per_run: Sequence[Mapping[str, Any]], *, digits: int = 2) -> dict[str, Any] | None:
    """Combine independent benchmark runs via Median-of-N aggregation."""
    if not isinstance(per_run, Sequence) or isinstance(per_run, (str, bytes, bytearray)):
        return None
    valid = [
        {"p50": float(s["p50"]), "p95": float(s["p95"]), "n": int(s["n"])}
        for s in per_run
        if _is_valid_perf_summary(s)
    ]
    if not valid:
        return None
    if all(s["n"] == 1 for s in valid):
        return summarize_perf_samples([s["p50"] for s in valid], digits=digits)
    p50 = compute_nearest_rank_percentile([s["p50"] for s in valid], 0.5)
    p95 = compute_nearest_rank_percentile([s["p95"] for s in valid], 0.5)
    if p50 is None or p95 is None:
        return None
    return {
        "p50": _round_digits(p50, digits),
        "p95": _round_digits(p95, digits),
        "n": sum(s["n"] for s in valid),
    }


def _read_host_cpu_model() -> str:
    if sys.platform.startswith("linux"):
        try:
            text = Path("/proc/cpuinfo").read_text(encoding="utf-8", errors="replace")
            m = re.search(r"^model name\s*:\s*(.+)$", text, re.MULTILINE)
            if m and m.group(1).strip():
                return m.group(1).strip()
        except OSError:
            pass
    return (_platform.processor() or _platform.machine() or "unknown").strip()


def _read_host_mem_gb() -> tuple[float | None, float | None]:
    if sys.platform.startswith("linux"):
        try:
            text = Path("/proc/meminfo").read_text(encoding="utf-8")
            tot_m = re.search(r"^MemTotal:\s+(\d+)\s+kB", text, re.MULTILINE)
            avail_m = re.search(r"^MemAvailable:\s+(\d+)\s+kB", text, re.MULTILINE)
            tot = int(tot_m.group(1)) / (1024.0 * 1024.0) if tot_m else None
            avail = int(avail_m.group(1)) / (1024.0 * 1024.0) if avail_m else None
            return tot, avail
        except OSError:
            pass
    # POSIX sysconf fallback for total RAM on macOS/BSD (free RAM remains None if unavailable)
    try:
        if hasattr(os, "sysconf"):
            pages = os.sysconf("SC_PHYS_PAGES")
            page_size = os.sysconf("SC_PAGE_SIZE")
            if isinstance(pages, int) and pages > 0 and isinstance(page_size, int) and page_size > 0:
                return (pages * page_size) / float(2**30), None
    except (OSError, ValueError):
        pass
    return None, None


def detect_noisy_perf_host(
    snapshot: Mapping[str, Any] | None = None,
    *,
    noisy_load_ratio: float | None = None,
    noisy_min_free_mem_gb: float | None = None,
    runner_prefix: str | None = None,
) -> dict[str, Any]:
    """Inspect host hardware class and flag noisy benchmark conditions."""
    snap = dict(snapshot) if isinstance(snapshot, Mapping) else {}
    load_ratio = (
        float(noisy_load_ratio)
        if _is_finite_number(noisy_load_ratio) and float(noisy_load_ratio) > 0
        else float(PERF_BUDGET_DEFAULTS["noisy_load_ratio"])
    )
    min_free_gb = (
        float(noisy_min_free_mem_gb)
        if _is_finite_number(noisy_min_free_mem_gb) and float(noisy_min_free_mem_gb) >= 0
        else float(PERF_BUDGET_DEFAULTS["noisy_min_free_mem_gb"])
    )

    cpu_raw = snap.get("cpu")
    cpu = cpu_raw.strip() if isinstance(cpu_raw, str) and cpu_raw.strip() else _read_host_cpu_model()
    cores_raw = snap.get("cores")
    cores = int(cores_raw) if _is_finite_number(cores_raw) and float(cores_raw) >= 1 else max(1, os.cpu_count() or 1)

    host_tot_gb, host_free_gb = _read_host_mem_gb()
    mem_gb_raw = snap.get("memory_gb", snap.get("memoryGB"))
    if _is_finite_number(mem_gb_raw) and float(mem_gb_raw) >= 0:
        memory_gb = _round_digits(float(mem_gb_raw), 0)
    elif host_tot_gb is not None:
        memory_gb = _round_digits(host_tot_gb, 0)
    else:
        memory_gb = 0.0

    free_gb_raw = snap.get("free_memory_gb", snap.get("freeMemoryGB"))
    if _is_finite_number(free_gb_raw) and float(free_gb_raw) >= 0:
        free_memory_gb: float | None = _round_digits(float(free_gb_raw), 1)
    elif host_free_gb is not None:
        free_memory_gb = _round_digits(host_free_gb, 1)
    else:
        free_memory_gb = None

    load_raw = snap.get("load_avg_1m", snap.get("loadAvg1m"))
    if _is_finite_number(load_raw) and float(load_raw) >= 0:
        load_avg_1m = _round_digits(float(load_raw), 2)
    else:
        try:
            load_avg_1m = _round_digits(os.getloadavg()[0], 2)
        except OSError:
            load_avg_1m = 0.0

    prefix = (
        runner_prefix
        if runner_prefix is not None
        else (f"gha-{os.environ.get('RUNNER_OS', 'unknown')}-" if os.environ.get("GITHUB_ACTIONS") == "true" else "")
    )
    hw_override = snap.get("hardware_class", snap.get("hardwareClass"))
    if isinstance(hw_override, str) and hw_override.strip():
        hardware_class = hw_override.strip()
    else:
        slug_raw = f"{prefix}{cpu}-{cores}c-{int(memory_gb)}g".lower()
        hardware_class = re.sub(r"[^a-z0-9]+", "-", slug_raw).strip("-")

    noisy_reasons: list[str] = []
    if load_avg_1m > cores * load_ratio:
        noisy_reasons.append(
            f"load_avg_1m={load_avg_1m} > {_round_digits(cores * load_ratio, 2)} ({int(_round_digits(load_ratio * 100, 0))}% of {cores} cores)"
        )
    if free_memory_gb is not None and free_memory_gb < min_free_gb:
        noisy_reasons.append(f"free_memory_gb={free_memory_gb} < {min_free_gb}")

    return {
        "cpu": cpu,
        "cores": cores,
        "memory_gb": memory_gb,
        "free_memory_gb": free_memory_gb,
        "load_avg_1m": load_avg_1m,
        "platform": str(snap.get("platform") or f"{_platform.system().lower()} {_platform.release()} {_platform.machine()}"),
        "runtime": str(snap.get("runtime") or f"python-{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}"),
        "hardware_class": hardware_class,
        "noisy": len(noisy_reasons) > 0,
        "noisy_reasons": noisy_reasons,
    }


def _extract_tolerance_fields(tolerance: Any) -> tuple[float, float, float]:
    if not isinstance(tolerance, Mapping) or not isinstance(tolerance.get("rel"), Mapping):
        raise ValueError("[evaluate_perf_regression] Valid tolerance with {rel: {p50, p95}, abs_floor} is required.")
    abs_floor = tolerance.get("abs_floor", tolerance.get("absFloor"))
    rel_map = tolerance["rel"]
    rel_p50 = rel_map.get("p50")
    rel_p95 = rel_map.get("p95")
    if (
        not _is_finite_number(abs_floor) or float(abs_floor) < 0
        or not _is_finite_number(rel_p50) or float(rel_p50) < 0
        or not _is_finite_number(rel_p95) or float(rel_p95) < 0
    ):
        raise ValueError("[evaluate_perf_regression] Tolerance abs_floor and rel.p50/p95 must be finite numbers >= 0.")
    return float(abs_floor), float(rel_p50), float(rel_p95)


def evaluate_perf_regression(
    current: Mapping[str, Any],
    baseline: Mapping[str, Any] | None,
    tolerance: Mapping[str, Any],
) -> str:
    """Dual-threshold regression check (`abs_floor` AND relative `rel` band)."""
    if (
        not isinstance(current, Mapping)
        or not _is_finite_number(current.get("p50"))
        or not _is_finite_number(current.get("p95"))
    ):
        raise ValueError('[evaluate_perf_regression] "current" requires finite numeric p50 and p95.')
    abs_floor, rel_p50, rel_p95 = _extract_tolerance_fields(tolerance)
    if baseline is None:
        return "NO-BASELINE"
    if (
        not isinstance(baseline, Mapping)
        or not _is_finite_number(baseline.get("p50"))
        or not _is_finite_number(baseline.get("p95"))
    ):
        raise ValueError('[evaluate_perf_regression] "baseline" requires finite numeric p50 and p95.')

    cur_p50, cur_p95 = float(current["p50"]), float(current["p95"])
    base_p50, base_p95 = float(baseline["p50"]), float(baseline["p95"])

    def worse(cur: float, base: float, rel: float) -> bool:
        return (cur - base) > abs_floor and cur > base * (1.0 + rel)

    def better(cur: float, base: float, rel: float) -> bool:
        return (base - cur) > abs_floor and cur < base * (1.0 - rel)

    if worse(cur_p50, base_p50, rel_p50) or worse(cur_p95, base_p95, rel_p95):
        return "REGRESSED"
    if better(cur_p50, base_p50, rel_p50) and not worse(cur_p95, base_p95, rel_p95):
        return "IMPROVED"
    return "OK"


def evaluate_perf_budget_gate(
    *,
    budgets: Mapping[str, Any],
    runs: Mapping[str, Any] = MappingProxyType({}),
    baseline: Mapping[str, Any] | None = None,
    mode: str = "absolute",
    host: Mapping[str, Any] | None = None,
    budget_factor: float = 1.0,
    known_budget_failures: Sequence[str] = (),
    ignore_known_failures: bool = False,
    invariants: Mapping[str, float | int] = MappingProxyType({}),
    use_default_tolerances: bool = False,
) -> dict[str, Any]:
    """Evaluate a standing performance budget gate across Median-of-N runs and invariants."""
    if not isinstance(budgets, Mapping) or not isinstance(budgets.get("metrics"), Mapping):
        raise ValueError('[evaluate_perf_budget_gate] "budgets[\'metrics\']" is required.')
    if not _is_finite_number(budget_factor) or float(budget_factor) <= 0:
        raise ValueError('[evaluate_perf_budget_gate] "budget_factor" must be a finite number > 0.')

    effective_mode = "relative" if mode == "relative" else "absolute"
    effective_factor = float(budget_factor)
    if (
        isinstance(host, Mapping)
        and ("hardware_class" in host or "hardwareClass" in host)
        and "noisy" in host
    ):
        host_info = dict(host)
        host_info["hardware_class"] = host_info.get("hardware_class", host_info.get("hardwareClass"))
        host_info["noisy"] = bool(host_info["noisy"])
    else:
        host_info = detect_noisy_perf_host(host)

    reg_defaults: dict[str, Any] = {}
    if use_default_tolerances:
        reg_defaults.update(PERF_BUDGET_DEFAULTS["tolerances"])
    raw_reg = budgets.get("regression")
    if isinstance(raw_reg, Mapping) and isinstance(raw_reg.get("defaults"), Mapping):
        reg_defaults.update(raw_reg["defaults"])

    missing_tol: list[str] = []
    for metric_id, spec in budgets["metrics"].items():
        if (
            not isinstance(spec, Mapping)
            or not _is_finite_number(spec.get("p50"))
            or float(spec["p50"]) < 0
            or not _is_finite_number(spec.get("p95"))
            or float(spec["p95"]) < 0
            or not isinstance(spec.get("unit"), str)
            or not spec["unit"].strip()
        ):
            raise ValueError(
                f'[evaluate_perf_budget_gate] Metric "{metric_id}" requires finite non-negative p50, p95, and a non-empty unit.'
            )
        tol = spec.get("tolerance") or reg_defaults.get(spec["unit"])
        if not tol:
            missing_tol.append(f"{metric_id} (unit {spec['unit']})")
        else:
            _extract_tolerance_fields(tol)
    if missing_tol:
        raise ValueError(f"[evaluate_perf_budget_gate] Missing regression tolerance for: {', '.join(missing_tol)}.")

    base_hw = baseline.get("hardware_class", baseline.get("hardwareClass")) if isinstance(baseline, Mapping) else None
    baseline_matches = isinstance(baseline, Mapping) and (not base_hw or base_hw == host_info["hardware_class"])
    baseline_metrics = baseline.get("metrics") if (baseline_matches and isinstance(baseline.get("metrics"), Mapping)) else None
    baseline_skipped_reason = (
        f"hardware-class-mismatch (baseline={base_hw}, host={host_info['hardware_class']})"
        if isinstance(baseline, Mapping) and not baseline_matches
        else None
    )

    known_set = set(known_budget_failures or ())
    timing_units = set(PERF_TIMING_UNITS)
    metric_results: dict[str, Any] = {}
    failures: list[str] = []
    stale_known_failures: list[str] = []

    for known_id in sorted(known_set):
        if known_id not in budgets["metrics"]:
            stale_known_failures.append(
                f'Known budget failure "{known_id}" is not present in budgets["metrics"]: remove it from known_budget_failures'
            )

    for metric_id, spec in budgets["metrics"].items():
        tol = spec.get("tolerance") or reg_defaults[spec["unit"]]
        raw_run = runs.get(metric_id)
        if isinstance(raw_run, (list, tuple)) and len(raw_run) > 0:
            has_summary_objs = any(isinstance(item, Mapping) for item in raw_run)
            combined = combine_perf_runs(raw_run) if has_summary_objs else summarize_perf_samples(raw_run)
        elif _is_valid_perf_summary(raw_run):
            combined = {"p50": float(raw_run["p50"]), "p95": float(raw_run["p95"]), "n": int(raw_run["n"])}
        else:
            combined = None

        is_timing = spec["unit"] in timing_units
        ci_factor_override = spec.get("ci_budget_factor", spec.get("ciBudgetFactor"))
        factor = (1.0 if ci_factor_override == 1 else effective_factor) if is_timing else 1.0
        eff_budget = {
            "p50": _round_digits(float(spec["p50"]) * factor, 4),
            "p95": _round_digits(float(spec["p95"]) * factor, 4),
        }

        if combined is None:
            metric_results[metric_id] = {
                "metric": metric_id,
                "unit": spec["unit"],
                "current": None,
                "budget": eff_budget,
                "verdict": "PENDING" if spec.get("status") == "pending" else "NOT-RUN",
                "regression": "NO-BASELINE",
                "baseline": None,
                "blocking": False,
            }
            continue

        is_pending = spec.get("status") == "pending"
        passed_budget = combined["p50"] <= eff_budget["p50"] and combined["p95"] <= eff_budget["p95"]
        verdict = "PENDING" if is_pending else ("PASS" if passed_budget else "FAIL")
        base_summary = baseline_metrics.get(metric_id) if isinstance(baseline_metrics, Mapping) else None
        regression = evaluate_perf_regression(combined, base_summary, tol)
        is_known = (not ignore_known_failures) and (metric_id in known_set)

        if is_known and verdict == "PASS" and regression != "REGRESSED":
            stale_known_failures.append(
                f'Known budget failure "{metric_id}" now passes '
                f"({combined['p50']}/{combined['p95']} <= {eff_budget['p50']}/{eff_budget['p95']} {spec['unit']}): "
                "remove it from known_budget_failures"
            )

        blocks_budget = verdict == "FAIL" and not is_known and (effective_mode == "absolute" or not is_timing)
        blocks_reg = (not is_pending) and regression == "REGRESSED" and not is_known

        if blocks_budget:
            failures.append(
                f"{metric_id} exceeded {effective_mode} budget: "
                f"p50={combined['p50']}/{eff_budget['p50']}, p95={combined['p95']}/{eff_budget['p95']} {spec['unit']}"
            )
        if blocks_reg and isinstance(base_summary, Mapping):
            failures.append(
                f"{metric_id} regressed vs baseline "
                f"({base_summary['p50']}/{base_summary['p95']} -> {combined['p50']}/{combined['p95']} {spec['unit']})"
            )

        metric_results[metric_id] = {
            "metric": metric_id,
            "unit": spec["unit"],
            "current": combined,
            "budget": eff_budget,
            "verdict": verdict,
            "regression": regression,
            "baseline": base_summary,
            "known_failure": is_known,
            "blocking": blocks_budget or blocks_reg,
        }

    invariant_results: dict[str, Any] = {}
    inv_specs = budgets.get("invariants") if isinstance(budgets.get("invariants"), Mapping) else {}
    for inv_id, spec in inv_specs.items():
        if not isinstance(spec, Mapping) or not _is_finite_number(spec.get("max")):
            raise ValueError(f'[evaluate_perf_budget_gate] Invariant "{inv_id}" requires a finite numeric max.')
        val = invariants.get(inv_id)
        if not _is_finite_number(val):
            invariant_results[inv_id] = {
                "id": inv_id,
                "value": None,
                "max": spec["max"],
                "verdict": "NOT-RUN",
                "blocking": False,
            }
            continue
        passed = val <= spec["max"]
        if not passed:
            failures.append(f'Invariant "{inv_id}" violated: {val} > max {spec["max"]}')
        invariant_results[inv_id] = {
            "id": inv_id,
            "label": spec.get("label", inv_id),
            "value": val,
            "max": spec["max"],
            "verdict": "PASS" if passed else "FAIL",
            "blocking": not passed,
        }

    return {
        "ok": len(failures) == 0,
        "blocking": len(failures) > 0,
        "mode": effective_mode,
        "noisy": bool(host_info["noisy"]),
        "hardware": host_info,
        "baseline_skipped_reason": baseline_skipped_reason,
        "metrics": metric_results,
        "invariants": invariant_results,
        "stale_known_failures": stale_known_failures,
        "failures": failures,
    }
