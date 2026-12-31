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

import ast
import bisect
from collections import deque
import math
import os
import platform as _platform
import re
import stat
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
    # EchoMERIT deterministic post-tool output contract validator
    "TOOL_OUTPUT_DEFECT_CODES",
    "validate_tool_output_contract",
    # ChanMeng666/archlang harvested primitives
    "evaluate_snapshot_update_command",
    "inspect_recursive_delete_symlinks",
    "DeterministicStepMeter",
    "create_deterministic_step_meter",
    # Roomsmith architectural pattern harvest
    "SPATIAL_GROUNDING_DEFAULTS",
    "compile_spatial_room_model",
    "project_plan_point_to_svg",
    "audit_spatial_layout_containment",
    "compile_spatial_camera_prompt",
    "DEFAULT_STRUCTURAL_DESIGN_AXES",
    "evaluate_structural_axes_diversity",
    "BATCH_RENDER_GATE_CODES",
    "VALID_BATCH_RENDER_GATES",
    "validate_render_batch_dry_run",
    "PilotSpendBatchGate",
    "create_pilot_spend_batch_gate",
    # Spatial capture geometry, settle gate, motion blur, sampler & suitability gate
    "SPATIAL_CAPTURE_DEFAULTS",
    "INPUT_SUITABILITY_ISSUE_CODES",
    "arkit_world_from_camera_to_opencv",
    "opencv_point_to_y_up_world",
    "opencv_camera_from_world_to_y_up_viewer",
    "project_world_point_to_pixel",
    "validate_camera_trajectory",
    "estimate_motion_blur_pixels",
    "TrackingSettleGate",
    "create_tracking_settle_gate",
    "ContinuousScanSampler",
    "create_continuous_scan_sampler",
    "evaluate_input_suitability_gate",
]

_REGEX_PREFIX_KEYWORDS = frozenset(
    {
        "return", "throw", "case", "in", "of", "typeof", "void", "delete",
        "await", "yield", "else", "do", "new", "instanceof",
    }
)


def _is_finite_number(val: Any) -> bool:
    if isinstance(val, bool):
        return False
    if isinstance(val, int):
        return True
    return isinstance(val, float) and math.isfinite(val)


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
        out: list[dict[str, Any]] = []
        seen: set[tuple[str, str]] = set()

        def add_py_line(spec: str, kind: str, line: int) -> None:
            key = (spec, kind)
            if not spec or key in seen:
                return
            seen.add(key)
            out.append(
                {
                    "specifier": spec,
                    "kind": kind,
                    "is_relative": spec.startswith("."),
                    "line": max(1, int(line)),
                }
            )

        try:
            tree = ast.parse(source)
        except SyntaxError:
            tree = None

        if tree is not None:
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        if alias.name:
                            add_py_line(alias.name, "import", node.lineno)
                elif isinstance(node, ast.ImportFrom):
                    dots = "." * (node.level or 0)
                    if node.module:
                        add_py_line(f"{dots}{node.module}", "import", node.lineno)
                    elif dots:
                        added_any = False
                        for alias in node.names:
                            if alias.name and alias.name != "*":
                                add_py_line(f"{dots}{alias.name}", "import", node.lineno)
                                added_any = True
                        if not added_any:
                            add_py_line(dots, "import", node.lineno)
            out.sort(key=lambda item: (item["line"], item["specifier"]))
            return out

        masked = _mask_source_preserve_offsets(source, language="python")

        def add_py(spec: str, kind: str, idx: int) -> None:
            add_py_line(spec, kind, _offset_to_line_binary(newline_offsets, idx))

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
    materialized_graph = _normalize_graph(graph)
    materialized_relative_edges = tuple(relative_edges or ())
    materialized_rules = tuple(rules or ())
    cycle_groups = find_runtime_cycle_groups(materialized_graph, include_self_loops=include_self_loops)
    layer_violations = evaluate_layer_rules(
        materialized_graph,
        materialized_rules,
        relative_edges=materialized_relative_edges,
    )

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
    rank = min(len(finite) - 1, max(0, math.ceil(Decimal(str(p)) * Decimal(len(finite))) - 1))
    return finite[rank]


def summarize_perf_samples(values: Sequence[float | int], *, digits: int = 2) -> dict[str, Any] | None:
    """Summarize numeric samples into `{p50, p95, n}` in a single sort pass."""
    if not isinstance(values, Sequence) or isinstance(values, (str, bytes, bytearray)):
        return None
    sorted_vals = sorted(float(v) for v in values if _is_finite_number(v))
    if not sorted_vals:
        return None
    idx50 = min(len(sorted_vals) - 1, max(0, math.ceil(Decimal("0.5") * Decimal(len(sorted_vals))) - 1))
    idx95 = min(len(sorted_vals) - 1, max(0, math.ceil(Decimal("0.95") * Decimal(len(sorted_vals))) - 1))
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


# ============================================================================
# EchoMERIT Deterministic Post-Tool Output Contract Validator (arXiv:2611.37877)
# ============================================================================

import json as _json

TOOL_OUTPUT_DEFECT_CODES = MappingProxyType(
    {
        "OUT_OF_SCOPE_QUERY": "OUT_OF_SCOPE_QUERY",
        "MALFORMED_JSON_OUTPUT": "MALFORMED_JSON_OUTPUT",
        "MISSING_REQUIRED_OBJECT": "MISSING_REQUIRED_OBJECT",
        "MISSING_REQUIRED_FIELD": "MISSING_REQUIRED_FIELD",
        "MISSING_NUMERIC_FIELD": "MISSING_NUMERIC_FIELD",
        "NON_FINITE_NUMBER": "NON_FINITE_NUMBER",
        "NON_INTEGER_NUMBER": "NON_INTEGER_NUMBER",
        "NUMERIC_OUT_OF_RANGE": "NUMERIC_OUT_OF_RANGE",
        "UNIT_MISMATCH": "UNIT_MISMATCH",
        "INVALID_CONTRACT_REGEX": "INVALID_CONTRACT_REGEX",
        "MISSING_EVIDENCE_CITATION": "MISSING_EVIDENCE_CITATION",
        "FORMULA_CONSISTENCY_MISMATCH": "FORMULA_CONSISTENCY_MISMATCH",
    }
)

_CONTRACT_FORBIDDEN_DOT_SEGMENTS = frozenset({"__proto__", "prototype", "constructor"})
_CONTRACT_TRIVIAL_REGEX_PATTERNS = frozenset({".*", ".+", "^.*$", "^.+$", "[\\s\\S]*", "[\\s\\S]+"})
_CONTRACT_NESTED_QUANTIFIER_RE = re.compile(
    r"\([^()\\]*(?:\+|\*|\{\d+,?\d*\})[^()\\]*\)\s*(?:\+|\*|\{\d+,?\d*\})"
)
_CONTRACT_BACKREFERENCE_RE = re.compile(r"(?:^|[^\\])(?:\\\\)*\\[1-9]")
_STRICT_NUMERIC_LITERAL_RE = re.compile(r"^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$", re.IGNORECASE)


def _has_forbidden_contract_segment(raw_path: Any) -> bool:
    clean = str("" if raw_path is None else raw_path).strip()
    if not clean:
        return True
    return any((not seg) or (seg in _CONTRACT_FORBIDDEN_DOT_SEGMENTS) for seg in clean.split("."))


def _resolve_contract_dot_path(root_obj: Any, raw_path: Any) -> tuple[bool, Any]:
    if not isinstance(root_obj, Mapping):
        return (False, None)
    clean_path = str("" if raw_path is None else raw_path).strip()
    if not clean_path or _has_forbidden_contract_segment(clean_path):
        return (False, None)
    curr: Any = root_obj
    for seg in clean_path.split("."):
        if curr is None:
            return (False, None)
        if isinstance(curr, Mapping):
            if seg in curr:
                curr = curr[seg]
            else:
                return (False, None)
        elif isinstance(curr, Sequence) and not isinstance(curr, (str, bytes, bytearray)):
            if not seg.isdigit():
                return (False, None)
            idx = int(seg)
            if idx < 0 or idx >= len(curr):
                return (False, None)
            curr = curr[idx]
        else:
            return (False, None)
    return (True, curr)


def _extract_strict_contract_number(val: Any, coerce_numeric_strings: bool = False) -> tuple[bool, int | float]:
    candidate = val["value"] if isinstance(val, Mapping) and "value" in val else val
    if isinstance(candidate, bool):
        return (False, float("nan"))
    if isinstance(candidate, int):
        return (True, candidate)
    if isinstance(candidate, float):
        return (True, candidate) if math.isfinite(candidate) else (False, float("nan"))
    if coerce_numeric_strings and isinstance(candidate, str):
        trimmed = candidate.strip()
        if trimmed and _STRICT_NUMERIC_LITERAL_RE.match(trimmed):
            if re.fullmatch(r"[+-]?\d+", trimmed):
                return (True, int(trimmed))
            try:
                parsed = float(trimmed)
                if math.isfinite(parsed):
                    return (True, parsed)
            except ValueError:
                pass
    return (False, float("nan"))


def _value_matches_contract_units(
    raw_val: Any,
    allowed_units: Sequence[str],
    case_insensitive: bool = False,
) -> bool:
    if isinstance(raw_val, str):
        candidate_str = raw_val.strip()
    elif isinstance(raw_val, Mapping) and isinstance(raw_val.get("unit"), str):
        candidate_str = raw_val["unit"].strip()
    else:
        return False
    if not candidate_str:
        return False
    cmp_str = candidate_str.lower() if case_insensitive else candidate_str
    for raw_allowed in allowed_units:
        clean_allowed = str("" if raw_allowed is None else raw_allowed).strip()
        if not clean_allowed:
            continue
        cmp_allowed = clean_allowed.lower() if case_insensitive else clean_allowed
        if cmp_str == cmp_allowed:
            return True
        if cmp_str.endswith(cmp_allowed):
            prefix = cmp_str[: len(cmp_str) - len(cmp_allowed)].strip()
            if prefix and _STRICT_NUMERIC_LITERAL_RE.match(prefix):
                return True
    return False


def _compile_safe_contract_regex(pattern: Any) -> tuple[bool, re.Pattern[str] | None, str | None]:
    raw = str("" if pattern is None else pattern).strip()
    if len(raw) < 4:
        return (False, None, "Regex pattern too short (< 4 chars).")
    if len(raw) > 256:
        return (False, None, "Regex pattern exceeds 256-char safety bound.")
    if raw in _CONTRACT_TRIVIAL_REGEX_PATTERNS:
        return (False, None, f'Trivial catch-all pattern "{raw}" is forbidden.')
    if _CONTRACT_NESTED_QUANTIFIER_RE.search(raw) or _CONTRACT_BACKREFERENCE_RE.search(raw):
        return (False, None, "Nested quantifier or backreference rejected (ReDoS guard).")
    try:
        return (True, re.compile(raw, re.IGNORECASE), None)
    except re.error as exc:
        return (False, None, f"Invalid RegExp syntax: {exc}")


def _safe_json_preview(val: Any) -> str:
    try:
        return _json.dumps(val)
    except (TypeError, ValueError):
        return repr(val)


def validate_tool_output_contract(
    payload: Any,
    contract: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """
    Asymmetric deterministic post-tool output validator (arXiv:2611.37877 EchoMERIT pattern).
    Audits structured or JSON-serialized tool outputs against required fields, finite numeric
    ranges, unit consistency, citation/provenance presence, conservation/sum formulas, and
    out-of-scope flags in < 0.1ms with 0 LLM calls.
    """
    safe_contract: Mapping[str, Any] = contract if isinstance(contract, Mapping) else {}
    parse_json = safe_contract.get("parse_json", safe_contract.get("parseJson", True)) is not False
    require_json_object = bool(
        safe_contract.get("require_json_object", safe_contract.get("requireJsonObject", False)) is True
    )
    allow_empty_strings = bool(
        safe_contract.get("allow_empty_strings", safe_contract.get("allowEmptyStrings", False)) is True
    )
    coerce_numeric_strings = bool(
        safe_contract.get("coerce_numeric_strings", safe_contract.get("coerceNumericStrings", False)) is True
    )
    case_insensitive_units = bool(
        safe_contract.get("case_insensitive_units", safe_contract.get("caseInsensitiveUnits", False)) is True
    )

    defects: list[dict[str, Any]] = []
    parsed: Any = payload
    json_parse_failed = False

    if isinstance(payload, str) and parse_json:
        trimmed = payload.strip()
        if trimmed.startswith("{") or trimmed.startswith("["):
            try:
                parsed = _json.loads(trimmed)
            except (ValueError, TypeError):
                json_parse_failed = True
        elif require_json_object:
            json_parse_failed = True

    target_obj: Mapping[str, Any] | None = parsed if isinstance(parsed, Mapping) else None

    # 0. Explicit or field-signaled Out-of-Scope refusal gate
    raw_oos_field = safe_contract.get("out_of_scope_field", safe_contract.get("outOfScopeField", ""))
    oos_field = raw_oos_field.strip() if isinstance(raw_oos_field, str) else ""
    field_flagged_oos = False
    if oos_field and not _has_forbidden_contract_segment(oos_field) and target_obj is not None:
        oos_found, oos_val = _resolve_contract_dot_path(target_obj, oos_field)
        field_flagged_oos = bool(oos_found and oos_val is True)

    explicit_oos = bool(safe_contract.get("out_of_scope", safe_contract.get("outOfScope", False)) is True)
    raw_refusal_msg = safe_contract.get("refusal_message", safe_contract.get("refusalMessage"))

    if explicit_oos or field_flagged_oos:
        refusal_message = (
            raw_refusal_msg.strip()
            if isinstance(raw_refusal_msg, str) and raw_refusal_msg.strip()
            else "Refused: requested calculation or query is outside deterministic tool scope or lacks supported evidence."
        )
        return {
            "valid": False,
            "status": "OUT_OF_SCOPE_REFUSED",
            "defects": [
                {
                    "code": TOOL_OUTPUT_DEFECT_CODES["OUT_OF_SCOPE_QUERY"],
                    "field": oos_field or None,
                    "message": refusal_message,
                }
            ],
            "corrective_prompt": None,
            "refusal_message": refusal_message,
        }

    if json_parse_failed:
        defects.append(
            {
                "code": TOOL_OUTPUT_DEFECT_CODES["MALFORMED_JSON_OUTPUT"],
                "field": None,
                "message": "Tool output failed JSON parsing while a structured contract was expected.",
            }
        )
    elif require_json_object and target_obj is None:
        defects.append(
            {
                "code": TOOL_OUTPUT_DEFECT_CODES["MISSING_REQUIRED_OBJECT"],
                "field": None,
                "message": "Tool output must be a plain JSON object.",
            }
        )

    # 1. Required fields (0 and False are valid; None, NaN/Inf, and "" fail)
    raw_req = safe_contract.get("required_fields", safe_contract.get("requiredFields"))
    req_fields = (
        list(raw_req)
        if isinstance(raw_req, Sequence) and not isinstance(raw_req, (str, bytes, bytearray))
        else []
    )
    if req_fields and target_obj is None:
        if not json_parse_failed and not require_json_object:
            req_joined = ", ".join(str(x) for x in req_fields)
            defects.append(
                {
                    "code": TOOL_OUTPUT_DEFECT_CODES["MISSING_REQUIRED_OBJECT"],
                    "field": None,
                    "message": f"Tool output must be a structured object containing required fields: {req_joined}.",
                }
            )
    elif target_obj is not None:
        for raw_field in req_fields:
            field = str("" if raw_field is None else raw_field).strip()
            if not field or _has_forbidden_contract_segment(field):
                continue
            found, val = _resolve_contract_dot_path(target_obj, field)
            if (
                not found
                or val is None
                or (isinstance(val, str) and not allow_empty_strings and val.strip() == "")
            ):
                defects.append(
                    {
                        "code": TOOL_OUTPUT_DEFECT_CODES["MISSING_REQUIRED_FIELD"],
                        "field": field,
                        "message": f'Required output field "{field}" is missing, null, or empty.',
                    }
                )
            elif isinstance(val, float) and not math.isfinite(val):
                defects.append(
                    {
                        "code": TOOL_OUTPUT_DEFECT_CODES["NON_FINITE_NUMBER"],
                        "field": field,
                        "message": f'Output field "{field}" contains non-finite numeric value ({val}).',
                    }
                )

    # 2. Finite numeric & domain range checks
    raw_ranges = safe_contract.get("numeric_ranges", safe_contract.get("numericRanges"))
    if isinstance(raw_ranges, Mapping):
        for raw_field, spec in raw_ranges.items():
            if _has_forbidden_contract_segment(raw_field) or not isinstance(spec, Mapping):
                continue
            found, val = (
                _resolve_contract_dot_path(target_obj, raw_field)
                if target_obj is not None
                else (False, None)
            )
            if not found or val is None:
                if spec.get("optional") is True:
                    continue
                if not any(
                    d["field"] == raw_field and d["code"] == TOOL_OUTPUT_DEFECT_CODES["MISSING_REQUIRED_FIELD"]
                    for d in defects
                ):
                    defects.append(
                        {
                            "code": TOOL_OUTPUT_DEFECT_CODES["MISSING_NUMERIC_FIELD"],
                            "field": raw_field,
                            "message": f'Numeric output field "{raw_field}" is missing or null.',
                        }
                    )
                continue
            num_ok, num = _extract_strict_contract_number(val, coerce_numeric_strings)
            if not num_ok:
                if not any(
                    d["field"] == raw_field and d["code"] == TOOL_OUTPUT_DEFECT_CODES["NON_FINITE_NUMBER"]
                    for d in defects
                ):
                    preview = _safe_json_preview(val)
                    defects.append(
                        {
                            "code": TOOL_OUTPUT_DEFECT_CODES["NON_FINITE_NUMBER"],
                            "field": raw_field,
                            "message": f'Output field "{raw_field}" must be a finite number (received {preview}).',
                        }
                    )
                continue
            if spec.get("integer") is True and not (isinstance(num, int) or num.is_integer()):
                defects.append(
                    {
                        "code": TOOL_OUTPUT_DEFECT_CODES["NON_INTEGER_NUMBER"],
                        "field": raw_field,
                        "message": f'Output field "{raw_field}" must be an integer (received {num}).',
                    }
                )
            min_bound = spec.get("min")
            if _is_finite_number(min_bound) and num < min_bound:
                defects.append(
                    {
                        "code": TOOL_OUTPUT_DEFECT_CODES["NUMERIC_OUT_OF_RANGE"],
                        "field": raw_field,
                        "message": f'Output field "{raw_field}" ({num}) is below minimum bound {min_bound}.',
                    }
                )
            max_bound = spec.get("max")
            if _is_finite_number(max_bound) and num > max_bound:
                defects.append(
                    {
                        "code": TOOL_OUTPUT_DEFECT_CODES["NUMERIC_OUT_OF_RANGE"],
                        "field": raw_field,
                        "message": f'Output field "{raw_field}" ({num}) exceeds maximum bound {max_bound}.',
                    }
                )

    # 3. Unit consistency checks
    raw_units = safe_contract.get("expected_units", safe_contract.get("expectedUnits"))
    if isinstance(raw_units, Mapping):
        for raw_field, raw_allowed in raw_units.items():
            if _has_forbidden_contract_segment(raw_field):
                continue
            allowed_list = (
                list(raw_allowed)
                if isinstance(raw_allowed, Sequence) and not isinstance(raw_allowed, (str, bytes, bytearray))
                else [raw_allowed]
            )
            clean_allowed = [
                str("" if u is None else u).strip()
                for u in allowed_list
                if str("" if u is None else u).strip()
            ]
            if not clean_allowed:
                continue
            found, val = (
                _resolve_contract_dot_path(target_obj, raw_field)
                if target_obj is not None
                else (False, None)
            )
            if not found or not _value_matches_contract_units(val, clean_allowed, case_insensitive_units):
                expected_label = " | ".join(clean_allowed)
                preview = _safe_json_preview(val)
                defects.append(
                    {
                        "code": TOOL_OUTPUT_DEFECT_CODES["UNIT_MISMATCH"],
                        "field": raw_field,
                        "message": f'Output field "{raw_field}" failed unit verification (expected {expected_label}; received {preview}).',
                    }
                )

    # 4. Evidence citation / provenance presence checks
    cite_spec = safe_contract.get("require_citations", safe_contract.get("requireCitations"))
    if cite_spec:
        spec_obj: Mapping[str, Any] = cite_spec if isinstance(cite_spec, Mapping) else {}
        raw_min = spec_obj.get("min_count", spec_obj.get("minCount", 1))
        min_count = max(1, int(raw_min)) if _is_finite_number(raw_min) else 1
        raw_pattern = spec_obj.get("pattern")
        if isinstance(raw_pattern, str) and raw_pattern.strip():
            reg_ok, reg, reg_err = _compile_safe_contract_regex(raw_pattern)
            if not reg_ok or reg is None:
                err_label = reg_err or "rejected"
                defects.append(
                    {
                        "code": TOOL_OUTPUT_DEFECT_CODES["INVALID_CONTRACT_REGEX"],
                        "field": "requireCitations.pattern",
                        "message": f"Invalid citation regex pattern: {err_label}.",
                    }
                )
            else:
                text_surface = payload if isinstance(payload, str) else _safe_json_preview(payload)
                match_count = 0
                for m in reg.finditer(text_surface):
                    if m.group(0):
                        match_count += 1
                        if match_count >= min_count:
                            break
                if match_count < min_count:
                    defects.append(
                        {
                            "code": TOOL_OUTPUT_DEFECT_CODES["MISSING_EVIDENCE_CITATION"],
                            "field": None,
                            "message": f"Tool output lacks required evidence citation matching /{raw_pattern}/ (found {match_count}, minCount={min_count}).",
                        }
                    )
        else:
            raw_cfield = spec_obj.get("field")
            candidate_fields = (
                [raw_cfield.strip()]
                if isinstance(raw_cfield, str) and raw_cfield.strip()
                else ["citations", "provenance", "sources", "evidence_ids"]
            )
            citation_satisfied = False
            if target_obj is not None:
                for cf in candidate_fields:
                    found, val = _resolve_contract_dot_path(target_obj, cf)
                    if not found or val is None:
                        continue
                    if isinstance(val, Sequence) and not isinstance(val, (str, bytes, bytearray)):
                        valid_items = [
                            entry
                            for entry in val
                            if (isinstance(entry, str) and entry.strip())
                            or (isinstance(entry, Mapping) and len(entry) > 0)
                        ]
                        if len(valid_items) >= min_count:
                            citation_satisfied = True
                            break
                    elif min_count == 1:
                        if isinstance(val, str) and val.strip():
                            citation_satisfied = True
                            break
                        if isinstance(val, Mapping) and len(val) > 0:
                            citation_satisfied = True
                            break
            if not citation_satisfied:
                joined_cf = " | ".join(candidate_fields)
                defects.append(
                    {
                        "code": TOOL_OUTPUT_DEFECT_CODES["MISSING_EVIDENCE_CITATION"],
                        "field": candidate_fields[0],
                        "message": f"Tool output is missing required non-empty evidence citations ({joined_cf}, minCount={min_count}).",
                    }
                )

    # 5. Formula / sum conservation consistency checks
    raw_sum_rules = safe_contract.get("sum_consistency", safe_contract.get("sumConsistency"))
    sum_rules = (
        list(raw_sum_rules)
        if isinstance(raw_sum_rules, Sequence) and not isinstance(raw_sum_rules, (str, bytes, bytearray))
        else []
    )
    if sum_rules:
        flagged_codes = {
            TOOL_OUTPUT_DEFECT_CODES["MISSING_REQUIRED_FIELD"],
            TOOL_OUTPUT_DEFECT_CODES["MISSING_NUMERIC_FIELD"],
            TOOL_OUTPUT_DEFECT_CODES["NON_FINITE_NUMBER"],
        }
        for rule in sum_rules:
            if not isinstance(rule, Mapping):
                continue
            raw_parts = rule.get("parts")
            raw_total = rule.get("total")
            if (
                not isinstance(raw_parts, Sequence)
                or isinstance(raw_parts, (str, bytes, bytearray))
                or len(raw_parts) == 0
                or not isinstance(raw_total, str)
                or _has_forbidden_contract_segment(raw_total)
                or any(_has_forbidden_contract_segment(p) for p in raw_parts)
            ):
                continue
            if target_obj is None:
                if (
                    rule.get("optional") is not True
                    and not json_parse_failed
                    and not any(d["code"] == TOOL_OUTPUT_DEFECT_CODES["MISSING_REQUIRED_OBJECT"] for d in defects)
                ):
                    defects.append(
                        {
                            "code": TOOL_OUTPUT_DEFECT_CODES["FORMULA_CONSISTENCY_MISMATCH"],
                            "field": raw_total,
                            "message": f'Sum consistency check for "{raw_total}" requires a structured JSON object.',
                        }
                    )
                continue
            raw_tol = rule.get("tolerance")
            tol = float(raw_tol) if _is_finite_number(raw_tol) and float(raw_tol) >= 0 else 1e-4
            total_found, total_val = _resolve_contract_dot_path(target_obj, raw_total)
            part_resolved = [
                (str(p).strip(), _resolve_contract_dot_path(target_obj, str(p).strip()))
                for p in raw_parts
            ]
            total_absent = (not total_found) or (total_val is None)
            all_parts_absent = all((not fnd) or (pval is None) for _, (fnd, pval) in part_resolved)
            if rule.get("optional") is True and total_absent and all_parts_absent:
                continue
            total_ok, total_num = _extract_strict_contract_number(total_val, coerce_numeric_strings)
            if not total_found or not total_ok:
                if not any(d["field"] == raw_total and d["code"] in flagged_codes for d in defects):
                    preview = _safe_json_preview(total_val)
                    defects.append(
                        {
                            "code": TOOL_OUTPUT_DEFECT_CODES["FORMULA_CONSISTENCY_MISMATCH"],
                            "field": raw_total,
                            "message": f'Sum consistency failed for "{raw_total}": total field is missing or non-finite ({preview}).',
                        }
                    )
                continue

            sum_parts = 0.0
            missing_part: tuple[str, Any] | None = None
            for part_name, (p_found, p_val) in part_resolved:
                p_ok, p_num = _extract_strict_contract_number(p_val, coerce_numeric_strings)
                if not p_found or not p_ok:
                    missing_part = (part_name, p_val)
                    break
                sum_parts += p_num
            if missing_part is not None:
                miss_name, miss_val = missing_part
                if not any(d["field"] == miss_name and d["code"] in flagged_codes for d in defects):
                    preview = _safe_json_preview(miss_val)
                    defects.append(
                        {
                            "code": TOOL_OUTPUT_DEFECT_CODES["FORMULA_CONSISTENCY_MISMATCH"],
                            "field": miss_name,
                            "message": f'Sum consistency failed for "{raw_total}": part field "{miss_name}" is missing or non-finite ({preview}).',
                        }
                    )
                continue
            if abs(sum_parts - total_num) > tol:
                parts_joined = " + ".join(str(p).strip() for p in raw_parts)
                rounded_sum = round(sum_parts, 6)
                defects.append(
                    {
                        "code": TOOL_OUTPUT_DEFECT_CODES["FORMULA_CONSISTENCY_MISMATCH"],
                        "field": raw_total,
                        "message": f'Sum consistency failed for "{raw_total}": sum({parts_joined}) = {rounded_sum} != {total_num} (tol ±{tol}).',
                    }
                )

    if not defects:
        return {
            "valid": True,
            "status": "VALID",
            "defects": [],
            "corrective_prompt": None,
            "refusal_message": None,
        }

    summary_msg = " ".join(f"[{d['code']}] {d['message']}" for d in defects[:3])
    refusal_msg = (
        raw_refusal_msg.strip()
        if isinstance(raw_refusal_msg, str) and raw_refusal_msg.strip()
        else "Cannot provide a verified answer because tool outputs failed deterministic schema/unit/citation checks."
    )
    return {
        "valid": False,
        "status": "OUTPUT_CONTRACT_DEFECT",
        "defects": defects,
        "corrective_prompt": (
            f"Deterministic post-tool output audit rejected the returned payload ({len(defects)} defect(s): {summary_msg}). "
            "Do not rely on or repeat the unverified payload; repair your tool parameters/calculation or explicitly abstain if grounded inputs are unavailable."
        ),
        "refusal_message": refusal_msg,
    }


# ---------------------------------------------------------------------------
# ChanMeng666/archlang Harvested Primitives:
# 1. Filtered Snapshot Update Guard (`evaluate_snapshot_update_command`)
# 2. Symlink / Junction-Safe Recursive Delete Guard (`inspect_recursive_delete_symlinks`)
# 3. Count-Based Pre-Allocation Step & Output Budget Meter (`DeterministicStepMeter`)
# ---------------------------------------------------------------------------

_UNSET = object()
_MAX_SAFE_INTEGER = 9_007_199_254_740_991

_VITEST_JEST_VALUE_FLAGS = frozenset(
    {
        "-c",
        "--config",
        "-r",
        "--root",
        "--dir",
        "--project",
        "--shard",
        "--reporter",
        "--outputFile",
        "--output-file",
        "--environment",
        "--pool",
        "--mode",
        "--exclude",
        "--maxWorkers",
        "--max-workers",
        "--testTimeout",
        "--test-timeout",
        "--timeout",
        "--hookTimeout",
        "--hook-timeout",
        "--seed",
        "--preload",
        "--rerun-each",
    }
)

_PYTEST_VALUE_FLAGS = frozenset(
    {
        "-m",
        "-c",
        "--config-file",
        "-o",
        "--override-ini",
        "--rootdir",
        "--confcutdir",
        "--basetemp",
        "--durations",
        "--durations-min",
        "--maxfail",
        "--tb",
        "--capture",
        "--log-level",
        "--log-cli-level",
        "--junitxml",
        "--cov",
        "--cov-report",
        "--cov-config",
        "--ignore",
        "--ignore-glob",
        "--deselect",
        "-p",
        "-W",
        "--numprocesses",
        "-n",
    }
)

_VITEST_SUBCOMMANDS = frozenset(
    {
        "run",
        "watch",
        "dev",
        "related",
        "bench",
        "typecheck",
        "coverage",
        "list",
        "init",
    }
)

_PWSH_NON_RECURSIVE_LONG_FLAGS = frozenset(
    {
        "-force",
        "-confirm",
        "-whatif",
        "-verbose",
        "-debug",
        "-erroraction",
        "-warningaction",
        "-informationaction",
        "-outvariable",
        "-outbuffer",
        "-pipelinevariable",
    }
)

_PKG_MGR_VALUE_FLAGS = frozenset(
    {
        "--prefix",
        "-C",
        "--dir",
        "--workspace",
        "-F",
        "--filter",
        "--cwd",
        "--script-shell",
        "--env-file",
    }
)

_PKG_MGR_UNAMBIGUOUS_VALUE_FLAGS = frozenset(
    {
        "--prefix",
        "-C",
        "--dir",
        "--workspace",
        "-F",
        "--filter",
        "--cwd",
        "--script-shell",
        "--env-file",
    }
)

_PKG_MGR_BOOL_FLAGS = frozenset(
    {
        "--silent",
        "-s",
        "--quiet",
        "-q",
        "--if-present",
        "--workspaces",
        "-ws",
        "--workspace-root",
        "--include-workspace-root",
        "--stream",
        "--parallel",
        "--recursive",
        "--bun",
        "-b",
    }
)

_PKG_MGR_EQ_PREFIXES = (
    "--prefix=",
    "--dir=",
    "--workspace=",
    "--filter=",
    "--cwd=",
    "--script-shell=",
    "--env-file=",
    "--if-present=",
    "--workspaces=",
)

_JS_UPDATE_TRUE_FLAGS = frozenset(
    {
        "-u",
        "--update",
        "--update=true",
        "--update=1",
        "--updateSnapshot",
        "--updateSnapshot=true",
        "--updateSnapshot=1",
        "--update-snapshot",
        "--update-snapshot=true",
        "--update-snapshot=1",
        "--update-snapshots",
        "--update-snapshots=true",
        "--update-snapshots=1",
        "--updateSnapshots",
        "--updateSnapshots=true",
        "--updateSnapshots=1",
    }
)

_JS_UPDATE_FALSE_FLAGS = frozenset(
    {
        "--update=false",
        "--update=0",
        "--no-update",
        "--updateSnapshot=false",
        "--updateSnapshot=0",
        "--update-snapshot=false",
        "--update-snapshot=0",
        "--update-snapshots=false",
        "--update-snapshots=0",
        "--updateSnapshots=false",
        "--updateSnapshots=0",
    }
)

_SHELL_ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_SHELL_REDIR_TOKEN_RE = re.compile(r"^(?:[0-9]*>>?|[0-9]*<>?|&>>?|[0-9]*>&[0-9-]*|[0-9]*<&[0-9-]*)$")
_SHELL_REDIR_NEEDS_TARGET_RE = re.compile(r"^(?:[0-9]*>>?|[0-9]*<>?|&>>?)$")
_SHELL_VAR_FOLLOW_RE = re.compile(r"[A-Za-z_({0-9#@*?!$-]")


def _normalize_archlang_options(options: Any, fn_name: str) -> Mapping[str, Any]:
    if options is None:
        return {}
    if not isinstance(options, Mapping):
        raise TypeError(f'[{fn_name}] "options" must be a mapping.')
    return options


def _is_powershell_dialect(shell: str) -> bool:
    clean = (shell or "bash").strip().lower()
    return clean in ("powershell", "pwsh", "ps1")


def _scan_dollar_paren_subst(text: str, start_idx: int, pwsh: bool) -> tuple[int, str, str]:
    n = len(text)
    esc_char = "`" if pwsh else "\\"
    depth = 1
    j = start_idx + 2
    sub_single = False
    sub_double = False

    while j < n and depth > 0:
        sc = text[j]
        if sub_single:
            if pwsh and sc == "'" and j + 1 < n and text[j + 1] == "'":
                j += 2
                continue
            if sc == "'":
                sub_single = False
            j += 1
            continue
        if sub_double:
            if sc == esc_char and j + 1 < n:
                j += 2
                continue
            if sc == "$" and j + 1 < n and text[j + 1] == "(":
                end_j, _full, _inner = _scan_dollar_paren_subst(text, j, pwsh)
                j = end_j
                continue
            if not pwsh and sc == "`":
                end_bt, _full_bt, _inner_bt = _scan_backtick_subst(text, j, True)
                j = end_bt
                continue
            if sc == '"':
                sub_double = False
            j += 1
            continue
        if sc == esc_char and j + 1 < n:
            j += 2
            continue
        if sc == "'":
            sub_single = True
            j += 1
            continue
        if sc == '"':
            sub_double = True
            j += 1
            continue
        if sc == "$" and j + 1 < n and text[j + 1] == "(":
            end_j, _full, _inner = _scan_dollar_paren_subst(text, j, pwsh)
            j = end_j
            continue
        if not pwsh and sc == "`":
            end_bt, _full_bt, _inner_bt = _scan_backtick_subst(text, j, False)
            j = end_bt
            continue
        if pwsh and sc == "<" and j + 1 < n and text[j + 1] == "#":
            close_idx = text.find("#>", j + 2)
            if close_idx != -1:
                j = close_idx + 2
                continue
        if sc == "#":
            prev = text[j - 1] if j > start_idx + 2 else ""
            if not prev or prev.isspace() or prev in ";&|()<>":
                while j < n and text[j] != "\n":
                    j += 1
                continue
        if sc == "(":
            depth += 1
        elif sc == ")":
            depth -= 1
        j += 1

    full_subst = text[start_idx:j]
    inner_subst = text[start_idx + 2 : j - 1] if depth == 0 else text[start_idx + 2 :]
    return j, full_subst, inner_subst


def _scan_backtick_subst(text: str, start_idx: int, in_outer_double: bool) -> tuple[int, str, str]:
    n = len(text)
    j = start_idx + 1
    inner_chars: list[str] = []

    while j < n:
        bc = text[j]
        if bc == "\\" and j + 1 < n:
            nxt = text[j + 1]
            if nxt in ("`", "\\", "$") or (in_outer_double and nxt == '"'):
                inner_chars.append(nxt)
            elif nxt == "\n":
                inner_chars.append(" ")
            else:
                inner_chars.append(f"\\{nxt}")
            j += 2
            continue
        if bc == "`":
            return j + 1, text[start_idx : j + 1], "".join(inner_chars)
        inner_chars.append(bc)
        j += 1

    return j, text[start_idx:j], "".join(inner_chars)


def _parse_heredoc_delimiter_token(line: str, start_idx: int) -> tuple[str, bool, int] | None:
    idx = start_idx
    n = len(line)
    strip_tabs = False
    if idx < n and line[idx] == "-":
        strip_tabs = True
        idx += 1
    while idx < n and line[idx] in (" ", "\t"):
        idx += 1
    if idx >= n:
        return None

    delim_chars: list[str] = []
    in_single = False
    in_double = False
    while idx < n:
        ch = line[idx]
        if in_single:
            if ch == "'":
                in_single = False
            else:
                delim_chars.append(ch)
            idx += 1
            continue
        if in_double:
            if ch == '"':
                in_double = False
            elif ch == "\\" and idx + 1 < n and line[idx + 1] in ('"', "\\"):
                delim_chars.append(line[idx + 1])
                idx += 2
                continue
            else:
                delim_chars.append(ch)
            idx += 1
            continue
        if ch == "'":
            in_single = True
            idx += 1
            continue
        if ch == '"':
            in_double = True
            idx += 1
            continue
        if ch == "\\" and idx + 1 < n:
            delim_chars.append(line[idx + 1])
            idx += 2
            continue
        if ch in (" ", "\t", ";", "&", "|", ")", "(", "<", ">"):
            break
        delim_chars.append(ch)
        idx += 1

    delimiter = "".join(delim_chars)
    if not delimiter or in_single or in_double:
        return None
    return delimiter, strip_tabs, idx


def _strip_shell_heredocs_and_comments(raw_command: str, shell: str = "bash") -> str:
    normalized = (raw_command or "").replace("\r\n", "\n")
    if not normalized:
        return ""
    pwsh = _is_powershell_dialect(shell)
    esc_char = "`" if pwsh else "\\"
    n = len(normalized)
    pending_heredocs: deque[tuple[str, bool]] = deque()
    frames: list[dict[str, Any]] = [
        {"subst": False, "in_single": False, "in_double": False, "paren_depth": 0}
    ]
    out_chars: list[str] = []
    i = 0

    def consume_pending_heredocs() -> None:
        nonlocal i
        while pending_heredocs and i < n:
            nl_pos = normalized.find("\n", i)
            raw_line = normalized[i:] if nl_pos == -1 else normalized[i:nl_pos]
            i = n if nl_pos == -1 else nl_pos + 1
            delim, strip_tabs = pending_heredocs[0]
            candidate = raw_line.lstrip("\t") if strip_tabs else raw_line
            if candidate == delim:
                pending_heredocs.popleft()

    while i < n:
        ch = normalized[i]
        frame = frames[-1]

        if ch == "\n" and pending_heredocs:
            out_chars.append("\n")
            i += 1
            consume_pending_heredocs()
            continue

        if frame["in_single"]:
            out_chars.append(ch)
            if pwsh and ch == "'" and i + 1 < n and normalized[i + 1] == "'":
                out_chars.append(normalized[i + 1])
                i += 2
                continue
            if ch == "'":
                frame["in_single"] = False
            i += 1
            continue

        if frame["in_double"]:
            if ch == esc_char and i + 1 < n:
                out_chars.append(ch)
                out_chars.append(normalized[i + 1])
                i += 2
                continue
            if ch == "$" and i + 1 < n and normalized[i + 1] == "(":
                frames.append(
                    {"subst": True, "in_single": False, "in_double": False, "paren_depth": 1}
                )
                out_chars.append("$(")
                i += 2
                continue
            if not pwsh and ch == "`":
                end_bt, full_bt, _inner_bt = _scan_backtick_subst(normalized, i, True)
                out_chars.append(full_bt)
                i = end_bt
                continue
            out_chars.append(ch)
            if ch == '"':
                frame["in_double"] = False
            i += 1
            continue

        if ch == esc_char and i + 1 < n:
            out_chars.append(ch)
            out_chars.append(normalized[i + 1])
            i += 2
            continue

        if ch == "'":
            frame["in_single"] = True
            out_chars.append(ch)
            i += 1
            continue

        if ch == '"':
            frame["in_double"] = True
            out_chars.append(ch)
            i += 1
            continue

        if ch == "$" and i + 1 < n and normalized[i + 1] == "(":
            frames.append(
                {"subst": True, "in_single": False, "in_double": False, "paren_depth": 1}
            )
            out_chars.append("$(")
            i += 2
            continue

        if not pwsh and ch == "`":
            end_bt, full_bt, _inner_bt = _scan_backtick_subst(normalized, i, False)
            out_chars.append(full_bt)
            i = end_bt
            continue

        if pwsh and ch == "<" and i + 1 < n and normalized[i + 1] == "#":
            close_idx = normalized.find("#>", i + 2)
            if close_idx != -1:
                skipped = normalized[i + 2 : close_idx]
                out_chars.append("\n" if "\n" in skipped else " ")
                i = close_idx + 2
                continue

        if ch == "#":
            prev = out_chars[-1][-1] if out_chars else ""
            if not prev or prev.isspace() or prev in ";&|()<>":
                while i < n and normalized[i] != "\n":
                    i += 1
                continue

        if (
            not pwsh
            and ch == "<"
            and i + 1 < n
            and normalized[i + 1] == "<"
            and (i + 2 >= n or normalized[i + 2] != "<")
            and (i == 0 or normalized[i - 1] != "<")
        ):
            line_end = normalized.find("\n", i)
            line_slice = normalized if line_end == -1 else normalized[:line_end]
            parsed = _parse_heredoc_delimiter_token(line_slice, i + 2)
            if parsed is not None:
                delim, strip_tabs, end_idx = parsed
                pending_heredocs.append((delim, strip_tabs))
                out_chars.append(" ")
                i = end_idx
                continue

        if frame["subst"]:
            if ch == "(":
                frame["paren_depth"] += 1
            elif ch == ")":
                frame["paren_depth"] -= 1
                if frame["paren_depth"] == 0:
                    frames.pop()

        out_chars.append(ch)
        i += 1

    return "".join(out_chars)


def _parse_shell_command_items(cleaned_command: str, shell: str = "bash") -> list[dict[str, str]]:
    pwsh = _is_powershell_dialect(shell)
    items: list[dict[str, str]] = []
    extra_inner: list[str] = []
    cur_chars: list[str] = []
    in_single = False
    in_double = False
    n = len(cleaned_command)
    i = 0

    def flush_cur() -> None:
        nonlocal extra_inner
        text = "".join(cur_chars).strip()
        cur_chars.clear()
        if extra_inner:
            pending_inner = extra_inner
            extra_inner = []
            for inner in pending_inner:
                items.append({"type": "subst", "script": inner})
        if text:
            items.append({"type": "cmd", "segment": text})

    while i < n:
        ch = cleaned_command[i]
        if in_single:
            cur_chars.append(ch)
            if pwsh and ch == "'" and i + 1 < n and cleaned_command[i + 1] == "'":
                cur_chars.append(cleaned_command[i + 1])
                i += 2
                continue
            if ch == "'":
                in_single = False
            i += 1
            continue

        if in_double:
            esc_char = "`" if pwsh else "\\"
            if ch == esc_char and i + 1 < n:
                cur_chars.append(ch)
                cur_chars.append(cleaned_command[i + 1])
                i += 2
                continue
            if ch == "$" and i + 1 < n and cleaned_command[i + 1] == "(":
                end_j, full_subst, inner_subst = _scan_dollar_paren_subst(cleaned_command, i, pwsh)
                if inner_subst.strip():
                    extra_inner.append(inner_subst)
                cur_chars.append(full_subst)
                i = end_j
                continue
            if not pwsh and ch == "`":
                end_j, full_subst, inner_subst = _scan_backtick_subst(cleaned_command, i, True)
                if inner_subst.strip():
                    extra_inner.append(inner_subst)
                cur_chars.append(full_subst)
                i = end_j
                continue
            cur_chars.append(ch)
            if ch == '"':
                in_double = False
            i += 1
            continue

        esc_char = "`" if pwsh else "\\"
        if ch == esc_char and i + 1 < n:
            if not pwsh and cleaned_command[i + 1] == "\n":
                cur_chars.append(" ")
                i += 2
                continue
            cur_chars.append(ch)
            cur_chars.append(cleaned_command[i + 1])
            i += 2
            continue

        if ch == "'":
            in_single = True
            cur_chars.append(ch)
            i += 1
            continue
        if ch == '"':
            in_double = True
            cur_chars.append(ch)
            i += 1
            continue
        if not pwsh and ch == "`":
            end_j, full_subst, inner_subst = _scan_backtick_subst(cleaned_command, i, False)
            if inner_subst.strip():
                extra_inner.append(inner_subst)
            cur_chars.append(full_subst)
            i = end_j
            continue

        if ch == "$" and i + 1 < n and cleaned_command[i + 1] == "(":
            end_j, full_subst, inner_subst = _scan_dollar_paren_subst(cleaned_command, i, pwsh)
            if inner_subst.strip():
                extra_inner.append(inner_subst)
            cur_chars.append(full_subst)
            i = end_j
            continue

        if ch == "(":
            flush_cur()
            items.append({"type": "enter_subshell"})
            i += 1
            continue
        if ch == ")":
            flush_cur()
            items.append({"type": "exit_subshell"})
            i += 1
            continue
        if ch in ("\n", ";"):
            flush_cur()
            i += 1
            continue
        if ch == "&":
            prev = cleaned_command[i - 1] if i > 0 else ""
            nxt = cleaned_command[i + 1] if i + 1 < n else ""
            if nxt == "&":
                flush_cur()
                i += 2
                continue
            if prev in (">", "<") or nxt == ">":
                cur_chars.append(ch)
                i += 1
                continue
            flush_cur()
            i += 1
            continue
        if ch == "|":
            flush_cur()
            if i + 1 < n and cleaned_command[i + 1] in ("|", "&"):
                i += 2
            else:
                i += 1
            continue

        cur_chars.append(ch)
        i += 1

    flush_cur()
    return items


def _split_shell_command_segments(cleaned_command: str, shell: str = "bash") -> list[str]:
    items = _parse_shell_command_items(cleaned_command, shell)
    segments: list[str] = []
    for item in items:
        if item["type"] == "cmd":
            segments.append(item["segment"])
        elif item["type"] == "subst":
            inner_cleaned = _strip_shell_heredocs_and_comments(item["script"], shell)
            segments.extend(_split_shell_command_segments(inner_cleaned, shell))
    return segments


def _tokenize_shell_segment(segment: str, shell: str = "bash") -> list[dict[str, Any]]:
    pwsh = _is_powershell_dialect(shell)
    tokens: list[dict[str, Any]] = []
    val_chars: list[str] = []
    raw_chars: list[str] = []
    quoted = False
    single_quoted_only = True
    has_any_part = False
    in_single = False
    in_double = False
    n = len(segment)
    i = 0

    def push_tok() -> None:
        nonlocal quoted, single_quoted_only, has_any_part
        if not has_any_part:
            return
        tokens.append(
            {
                "value": "".join(val_chars),
                "raw": "".join(raw_chars),
                "quoted": quoted,
                "single_quoted": quoted and single_quoted_only,
            }
        )
        val_chars.clear()
        raw_chars.clear()
        quoted = False
        single_quoted_only = True
        has_any_part = False

    while i < n:
        ch = segment[i]
        if in_single:
            if pwsh and ch == "'" and i + 1 < n and segment[i + 1] == "'":
                val_chars.append("'")
                raw_chars.append("''")
                i += 2
                continue
            raw_chars.append(ch)
            if ch == "'":
                in_single = False
            else:
                val_chars.append(ch)
            i += 1
            continue

        if in_double:
            esc_char = "`" if pwsh else "\\"
            if ch == esc_char and i + 1 < n:
                nxt = segment[i + 1]
                raw_chars.append(ch + nxt)
                if pwsh or nxt in ('"', "\\", "$", "`"):
                    val_chars.append(nxt)
                else:
                    val_chars.append(ch + nxt)
                i += 2
                continue
            if ch == "$" and i + 1 < n and segment[i + 1] == "(":
                end_j, full_subst, _inner = _scan_dollar_paren_subst(segment, i, pwsh)
                raw_chars.append(full_subst)
                val_chars.append(full_subst)
                i = end_j
                continue
            if not pwsh and ch == "`":
                end_j, full_subst, _inner = _scan_backtick_subst(segment, i, True)
                raw_chars.append(full_subst)
                val_chars.append(full_subst)
                i = end_j
                continue
            raw_chars.append(ch)
            if ch == '"':
                in_double = False
            else:
                val_chars.append(ch)
            i += 1
            continue

        if ch in (" ", "\t", "\r", "\n"):
            push_tok()
            i += 1
            continue

        esc_char = "`" if pwsh else "\\"
        if ch == esc_char and i + 1 < n:
            has_any_part = True
            single_quoted_only = False
            raw_chars.append(ch + segment[i + 1])
            val_chars.append(segment[i + 1])
            i += 2
            continue

        if ch == "'":
            has_any_part = True
            quoted = True
            raw_chars.append(ch)
            in_single = True
            i += 1
            continue

        if ch == '"':
            has_any_part = True
            quoted = True
            single_quoted_only = False
            raw_chars.append(ch)
            in_double = True
            i += 1
            continue

        if ch == "$" and i + 1 < n and segment[i + 1] == "(":
            end_j, full_subst, _inner = _scan_dollar_paren_subst(segment, i, pwsh)
            has_any_part = True
            single_quoted_only = False
            raw_chars.append(full_subst)
            val_chars.append(full_subst)
            i = end_j
            continue

        if not pwsh and ch == "`":
            end_j, full_subst, _inner = _scan_backtick_subst(segment, i, False)
            has_any_part = True
            single_quoted_only = False
            raw_chars.append(full_subst)
            val_chars.append(full_subst)
            i = end_j
            continue

        has_any_part = True
        single_quoted_only = False
        raw_chars.append(ch)
        val_chars.append(ch)
        i += 1

    push_tok()

    filtered: list[dict[str, Any]] = []
    idx = 0
    while idx < len(tokens):
        tok = tokens[idx]
        val = tok["value"]
        if not tok["quoted"] and _SHELL_REDIR_TOKEN_RE.match(val):
            idx += 2 if _SHELL_REDIR_NEEDS_TARGET_RE.match(val) else 1
            continue
        if not tok["quoted"] and re.match(r"^(?:[0-9]*>>?|[0-9]*<>?|&>>?).+", val):
            idx += 1
            continue
        filtered.append(tok)
        idx += 1
    return filtered


def _has_unescaped_shell_expansion(raw_token: str | None, pwsh: bool = False) -> bool:
    if not isinstance(raw_token, str) or not raw_token:
        return False
    esc_char = "`" if pwsh else "\\"
    in_single = False
    in_double = False
    n = len(raw_token)
    i = 0

    while i < n:
        ch = raw_token[i]
        if in_single:
            if pwsh and ch == "'" and i + 1 < n and raw_token[i + 1] == "'":
                i += 2
                continue
            if ch == "'":
                in_single = False
            i += 1
            continue
        if in_double:
            if ch == esc_char and i + 1 < n:
                i += 2
                continue
            if ch == '"':
                in_double = False
                i += 1
                continue
            if not pwsh and ch == "`":
                return True
            if ch == "$" and i + 1 < n and _SHELL_VAR_FOLLOW_RE.match(raw_token[i + 1]):
                return True
            i += 1
            continue
        if ch == esc_char and i + 1 < n:
            i += 2
            continue
        if ch == "'":
            in_single = True
            i += 1
            continue
        if ch == '"':
            in_double = True
            i += 1
            continue
        if not pwsh and ch == "`":
            return True
        if ch == "$" and i + 1 < n and _SHELL_VAR_FOLLOW_RE.match(raw_token[i + 1]):
            return True
        if ch == "%" and i == 0 and re.match(r"^%[A-Za-z_][A-Za-z0-9_]*%", raw_token):
            return True
        i += 1

    return False


def _has_unquoted_shell_glob(raw_token: str | None, pwsh: bool = False) -> bool:
    if not isinstance(raw_token, str) or not raw_token:
        return False
    esc_char = "`" if pwsh else "\\"
    in_single = False
    in_double = False
    n = len(raw_token)
    i = 0

    while i < n:
        ch = raw_token[i]
        if in_single:
            if pwsh and ch == "'" and i + 1 < n and raw_token[i + 1] == "'":
                i += 2
                continue
            if ch == "'":
                in_single = False
            i += 1
            continue
        if in_double:
            if ch == esc_char and i + 1 < n:
                i += 2
                continue
            if ch == '"':
                in_double = False
            i += 1
            continue
        if ch == esc_char and i + 1 < n:
            i += 2
            continue
        if ch == "'":
            in_single = True
            i += 1
            continue
        if ch == '"':
            in_double = True
            i += 1
            continue
        if ch in ("*", "?"):
            return True
        i += 1

    return False


def _slice_raw_token_after_prefix(tok: Mapping[str, Any], prefix: str) -> str:
    raw = tok.get("raw")
    if not isinstance(raw, str):
        return ""
    if raw.startswith(prefix):
        return raw[len(prefix) :]
    if raw.startswith(f'"{prefix}'):
        return f'"{raw[1 + len(prefix) :]}'
    return raw


def _resolve_shell_dir_change(
    raw_dir_val: str,
    raw_dir_token: str | None,
    current_cwd: str,
    pwsh: bool = False,
    is_literal: bool = False,
) -> str:
    if not isinstance(raw_dir_val, str) or not raw_dir_val.strip():
        return current_cwd
    if not is_literal and _has_unescaped_shell_expansion(
        raw_dir_token if raw_dir_token is not None else raw_dir_val, pwsh
    ):
        return current_cwd
    dir_str = raw_dir_val.strip()
    if pwsh and os.sep == "/":
        dir_str = dir_str.replace("\\", "/")
    if not is_literal:
        if dir_str == "~":
            dir_str = os.path.expanduser("~")
        elif dir_str.startswith("~/") or dir_str.startswith("~\\"):
            dir_str = os.path.join(os.path.expanduser("~"), dir_str[2:])
    return os.path.abspath(os.path.join(current_cwd, dir_str))


def _normalize_binary_name(token_value: str, strip_version: bool = False) -> str:
    clean = (token_value or "").strip().replace("\\", "/")
    base = clean.rsplit("/", 1)[-1] if clean else ""
    if strip_version:
        at_idx = base.find("@", 1)
        if at_idx > 0:
            base = base[:at_idx]
    return re.sub(r"\.(?:cmd|exe|bat|ps1|js|mjs|cjs)$", "", base, flags=re.IGNORECASE).lower()


_SUDO_LONG_VALUE_FLAGS = frozenset(
    {
        "--user",
        "--group",
        "--chdir",
        "--chroot",
        "--host",
        "--prompt",
        "--role",
        "--type",
        "--other-user",
        "--close-from",
        "--command-timeout",
    }
)


def _unwrap_leading_command_wrappers(
    tokens: list[dict[str, Any]], base_cwd: str | None = None, pwsh: bool = False
) -> tuple[list[dict[str, Any]], str | None]:
    idx = 0
    n = len(tokens)
    effective_cwd = base_cwd

    while idx < n:
        tok = tokens[idx]
        if not tok["quoted"] and _SHELL_ENV_ASSIGN_RE.match(tok["value"]):
            idx += 1
            continue
        bin_name = _normalize_binary_name(tok["value"])
        if bin_name == "env":
            idx += 1
            while idx < n:
                sub = tokens[idx]
                sv: str = sub["value"]
                if not sub["quoted"] and _SHELL_ENV_ASSIGN_RE.match(sv):
                    idx += 1
                    continue
                if sv in ("-C", "--chdir"):
                    if idx + 1 < n:
                        if effective_cwd is not None:
                            effective_cwd = _resolve_shell_dir_change(
                                tokens[idx + 1]["value"],
                                tokens[idx + 1]["raw"],
                                effective_cwd,
                                pwsh,
                                bool(tokens[idx + 1]["single_quoted"]),
                            )
                        idx += 2
                    else:
                        idx += 1
                    continue
                if sv.startswith("--chdir="):
                    if effective_cwd is not None:
                        effective_cwd = _resolve_shell_dir_change(
                            sv[len("--chdir=") :],
                            _slice_raw_token_after_prefix(sub, "--chdir="),
                            effective_cwd,
                            pwsh,
                            bool(sub["single_quoted"]),
                        )
                    idx += 1
                    continue
                if sv.startswith("-C") and not sv.startswith("--") and len(sv) > 2:
                    if effective_cwd is not None:
                        effective_cwd = _resolve_shell_dir_change(
                            sv[2:],
                            _slice_raw_token_after_prefix(sub, "-C"),
                            effective_cwd,
                            pwsh,
                            bool(sub["single_quoted"]),
                        )
                    idx += 1
                    continue
                if sv in ("-u", "--unset"):
                    idx += 2 if idx + 1 < n else 1
                    continue
                if sv.startswith("-") and sv != "--":
                    idx += 1
                    continue
                if sv == "--":
                    idx += 1
                break
            continue
        if bin_name == "timeout":
            idx += 1
            while idx < n:
                sv = tokens[idx]["value"]
                if sv == "--":
                    idx += 1
                    break
                if sv in ("-k", "--kill-after", "-s", "--signal"):
                    idx += 2 if idx + 1 < n else 1
                    continue
                if sv.startswith("-"):
                    idx += 1
                    continue
                break
            if idx < n:
                idx += 1
            continue
        if bin_name == "nice":
            idx += 1
            while idx < n and tokens[idx]["value"].startswith("-"):
                sv = tokens[idx]["value"]
                if sv == "--":
                    idx += 1
                    break
                if sv in ("-n", "--adjustment"):
                    idx += 2 if idx + 1 < n else 1
                    continue
                idx += 1
            continue
        if bin_name == "command":
            idx += 1
            query_only = False
            while idx < n and tokens[idx]["value"].startswith("-"):
                sv = tokens[idx]["value"]
                if sv == "--":
                    idx += 1
                    break
                if re.match(r"^-[pVv]+$", sv) and ("v" in sv or "V" in sv):
                    query_only = True
                idx += 1
            if query_only:
                return [], effective_cwd
            continue
        if bin_name in ("exec", "nohup", "time"):
            idx += 1
            while idx < n and tokens[idx]["value"].startswith("-"):
                sv = tokens[idx]["value"]
                if sv == "--":
                    idx += 1
                    break
                if bin_name == "exec" and sv == "-a":
                    idx += 2 if idx + 1 < n else 1
                    continue
                if bin_name == "time" and sv in ("-f", "-o", "--format", "--output"):
                    idx += 2 if idx + 1 < n else 1
                    continue
                idx += 1
            continue
        if bin_name == "sudo":
            idx += 1
            while idx < n and tokens[idx]["value"].startswith("-"):
                sub_tok = tokens[idx]
                flag = sub_tok["value"]
                if flag == "--":
                    idx += 1
                    break
                if flag in _SUDO_LONG_VALUE_FLAGS:
                    if flag == "--chdir" and idx + 1 < n and effective_cwd is not None:
                        effective_cwd = _resolve_shell_dir_change(
                            tokens[idx + 1]["value"],
                            tokens[idx + 1]["raw"],
                            effective_cwd,
                            pwsh,
                            bool(tokens[idx + 1]["single_quoted"]),
                        )
                    idx += 2 if idx + 1 < n else 1
                    continue
                if flag.startswith("--") and "=" in flag:
                    if flag.startswith("--chdir=") and effective_cwd is not None:
                        effective_cwd = _resolve_shell_dir_change(
                            flag[len("--chdir=") :],
                            _slice_raw_token_after_prefix(sub_tok, "--chdir="),
                            effective_cwd,
                            pwsh,
                            bool(sub_tok["single_quoted"]),
                        )
                    idx += 1
                    continue
                short_m = (
                    re.match(r"^-[AbEeHiKklnPSsVv]*([ugCDhprtTUR])(.*)$", flag)
                    if not flag.startswith("--")
                    else None
                )
                if short_m is not None:
                    opt_char = short_m.group(1)
                    tail = short_m.group(2)
                    if not tail:
                        if opt_char == "D" and idx + 1 < n and effective_cwd is not None:
                            effective_cwd = _resolve_shell_dir_change(
                                tokens[idx + 1]["value"],
                                tokens[idx + 1]["raw"],
                                effective_cwd,
                                pwsh,
                                bool(tokens[idx + 1]["single_quoted"]),
                            )
                        idx += 2 if idx + 1 < n else 1
                    else:
                        if opt_char == "D" and effective_cwd is not None:
                            pref = flag[: len(flag) - len(tail)]
                            effective_cwd = _resolve_shell_dir_change(
                                tail,
                                _slice_raw_token_after_prefix(sub_tok, pref),
                                effective_cwd,
                                pwsh,
                                bool(sub_tok["single_quoted"]),
                            )
                        idx += 1
                    continue
                idx += 1
            continue
        break

    return tokens[idx:], effective_cwd


def _strip_leading_command_wrappers(tokens: list[dict[str, Any]]) -> list[dict[str, Any]]:
    unwrapped, _cwd = _unwrap_leading_command_wrappers(tokens, None, False)
    return unwrapped


def _extract_nested_shell_eval_command(
    tokens: list[dict[str, Any]], default_shell: str = "bash"
) -> tuple[str, str] | None:
    if len(tokens) < 2:
        return None
    bin_name = _normalize_binary_name(tokens[0]["value"])

    if bin_name == "eval":
        start = 1
        if start < len(tokens) and not tokens[start]["quoted"] and tokens[start]["value"] == "--":
            start += 1
        if start >= len(tokens):
            return None
        joined = " ".join(t["value"] for t in tokens[start:])
        if not joined.strip():
            return None
        return joined, default_shell or "bash"

    if len(tokens) < 3:
        return None

    if bin_name in ("sh", "bash", "zsh", "dash", "ksh"):
        i = 1
        while i < len(tokens) - 1:
            val = tokens[i]["value"]
            if val == "--":
                break
            if val in ("-o", "+o", "-O", "+O", "--rcfile", "--init-file"):
                i += 2
                continue
            if val == "--command" or re.match(r"^-[A-Za-z]*c[A-Za-z]*$", val):
                if i + 1 < len(tokens):
                    return tokens[i + 1]["value"], "bash"
                break
            if val.startswith("-") or val.startswith("+"):
                i += 1
                continue
            break

    if bin_name in ("pwsh", "powershell"):
        pwsh_shell_value_flags = {
            "-executionpolicy",
            "-ep",
            "-windowstyle",
            "-w",
            "-inputformat",
            "-outputformat",
            "-configurationname",
        }
        i = 1
        while i < len(tokens) - 1:
            lower = tokens[i]["value"].lower()
            if lower in ("-c", "-command"):
                if i + 1 < len(tokens):
                    return tokens[i + 1]["value"], "powershell"
                break
            if lower in pwsh_shell_value_flags:
                i += 2
                continue
            if lower.startswith("-"):
                i += 1
                continue
            break

    return None


def _advance_past_run_post_flags_and_double_dash(
    tokens: list[dict[str, Any]], start_idx: int, first_bin: str = ""
) -> int:
    scan = start_idx
    n = len(tokens)
    while scan < n:
        tok = tokens[scan]
        v: str = tok["value"]
        if not tok["quoted"] and v == "--":
            return scan + 1
        if v in _PKG_MGR_VALUE_FLAGS or (first_bin == "npm" and v == "-w"):
            scan += 2 if scan + 1 < n and not tokens[scan + 1]["value"].startswith("-") else 1
            continue
        if (
            v in _PKG_MGR_BOOL_FLAGS
            or v.startswith(_PKG_MGR_EQ_PREFIXES)
            or (first_bin == "pnpm" and re.match(r"^-[rwsqb]+$", v) is not None)
        ):
            scan += 1
            continue
        break

    pos = start_idx
    while pos < n:
        tok = tokens[pos]
        v = tok["value"]
        if v in _PKG_MGR_UNAMBIGUOUS_VALUE_FLAGS:
            pos += 2 if pos + 1 < n and not tokens[pos + 1]["value"].startswith("-") else 1
            continue
        if v in _PKG_MGR_BOOL_FLAGS or v.startswith(_PKG_MGR_EQ_PREFIXES):
            pos += 1
            continue
        break
    return pos


def _detect_test_runner_invocation(
    raw_tokens: list[dict[str, Any]],
) -> tuple[str, list[dict[str, Any]]] | None:
    tokens = _strip_leading_command_wrappers(raw_tokens)
    if not tokens:
        return None

    first_bin = _normalize_binary_name(tokens[0]["value"])

    def resolve_direct(name: str) -> str | None:
        if name == "vitest":
            return "vitest"
        if name == "jest":
            return "jest"
        if name in ("pytest", "py.test"):
            return "pytest"
        return None

    direct = resolve_direct(_normalize_binary_name(tokens[0]["value"], strip_version=True))
    if direct is not None:
        return direct, tokens[1:]

    if first_bin == "node":
        node_value_flags = {
            "-r",
            "--require",
            "--import",
            "--loader",
            "--experimental-loader",
            "--env-file",
            "-C",
            "--conditions",
        }
        i = 1
        while i < len(tokens):
            v = tokens[i]["value"]
            if v == "--":
                i += 1
                break
            if v in ("-e", "--eval", "-p", "--print"):
                return None
            if v in node_value_flags:
                i += 2 if i + 1 < len(tokens) and not tokens[i + 1]["value"].startswith("-") else 1
                continue
            if v.startswith("-"):
                i += 1
                continue
            break
        if i < len(tokens):
            sub_runner = resolve_direct(_normalize_binary_name(tokens[i]["value"], strip_version=True))
            if sub_runner is not None:
                return sub_runner, tokens[i + 1 :]
        return None

    if first_bin in ("npx", "bunx", "pnpx", "uvx"):
        i = 1
        while i < len(tokens):
            v = tokens[i]["value"]
            if v == "--":
                i += 1
                break
            if v in ("-p", "--package", "--from"):
                i += 2 if i + 1 < len(tokens) and not tokens[i + 1]["value"].startswith("-") else 1
                continue
            if v.startswith("-"):
                i += 1
                continue
            break
        if i < len(tokens):
            sub_runner = resolve_direct(_normalize_binary_name(tokens[i]["value"], strip_version=True))
            if sub_runner is not None:
                return sub_runner, tokens[i + 1 :]
        return None

    if first_bin in ("npm", "pnpm", "yarn", "bun"):
        i = 1
        top_mgr_value_flags = set(_PKG_MGR_VALUE_FLAGS) | {"--config", "-c"}
        if first_bin == "npm":
            top_mgr_value_flags.add("-w")
        if first_bin == "bun":
            top_mgr_value_flags.update(("--preload", "-r"))
        while i < len(tokens):
            v = tokens[i]["value"]
            if v in top_mgr_value_flags:
                i += 2 if i + 1 < len(tokens) and not tokens[i + 1]["value"].startswith("-") else 1
                continue
            if v.startswith("-"):
                i += 1
                continue
            break
        if i >= len(tokens):
            return None
        sub = tokens[i]["value"]
        sub_bin = _normalize_binary_name(sub, strip_version=True)
        direct_sub = resolve_direct(sub_bin)
        if direct_sub is not None:
            return direct_sub, tokens[i + 1 :]

        if first_bin == "bun" and sub == "test":
            args_start = i + 1
            if (
                args_start < len(tokens)
                and not tokens[args_start]["quoted"]
                and tokens[args_start]["value"] == "--"
            ):
                args_start += 1
            return "bun", tokens[args_start:]

        if sub in ("exec", "dlx") or (first_bin == "bun" and sub == "x"):
            j = i + 1
            while j < len(tokens) and tokens[j]["value"].startswith("-") and tokens[j]["value"] != "--":
                jv = tokens[j]["value"]
                if jv in ("-p", "--package"):
                    j += 2 if j + 1 < len(tokens) and not tokens[j + 1]["value"].startswith("-") else 1
                    continue
                j += 1
            if j < len(tokens) and tokens[j]["value"] == "--":
                j += 1
            if j < len(tokens):
                exec_runner = resolve_direct(_normalize_binary_name(tokens[j]["value"], strip_version=True))
                if exec_runner is not None:
                    return exec_runner, tokens[j + 1 :]
            return None

        script_name: str | None = None
        args_start = -1
        if sub in ("test", "t", "tst"):
            script_name = "test"
            args_start = _advance_past_run_post_flags_and_double_dash(tokens, i + 1, first_bin)
        elif sub in ("run", "run-script"):
            k = i + 1
            while k < len(tokens):
                kv = tokens[k]["value"]
                if not tokens[k]["quoted"] and kv == "--":
                    break
                if kv in _PKG_MGR_VALUE_FLAGS or (first_bin == "npm" and kv == "-w"):
                    k += 2 if k + 1 < len(tokens) and not tokens[k + 1]["value"].startswith("-") else 1
                    continue
                if kv.startswith("-"):
                    k += 1
                    continue
                break
            if k < len(tokens) and (tokens[k]["quoted"] or tokens[k]["value"] != "--"):
                cand_script = tokens[k]["value"]
                direct_script = resolve_direct(_normalize_binary_name(cand_script, strip_version=True))
                if direct_script is not None:
                    args_start = _advance_past_run_post_flags_and_double_dash(tokens, k + 1, first_bin)
                    return direct_script, tokens[args_start:]
                if re.match(r"^(?:test|test[:_-].*|.*[:_-]test)$", cand_script, flags=re.IGNORECASE):
                    script_name = cand_script
                    args_start = _advance_past_run_post_flags_and_double_dash(tokens, k + 1, first_bin)

        if script_name is not None and args_start != -1:
            rest = tokens[args_start:]
            raw_vals = [t["value"] for t in rest]
            guessed = "bun" if first_bin == "bun" else "vitest"
            lower_script = script_name.lower()
            if "vitest" in lower_script:
                guessed = "vitest"
            elif "jest" in lower_script:
                guessed = "jest"
            elif "pytest" in lower_script or any(
                re.match(r"^--snapshot-update(?:=|$)", rv) is not None for rv in raw_vals
            ):
                guessed = "pytest"
            elif (
                any(re.match(r"^--updateSnapshots?(?:=|$)", rv) is not None for rv in raw_vals)
                and "vitest" not in lower_script
            ):
                guessed = "jest"
            return guessed, rest
        return None

    if re.match(r"^(?:python(?:\d+(?:\.\d+)*)?|py)$", first_bin):
        i = 1
        while i < len(tokens):
            v = tokens[i]["value"]
            if v == "-m" and i + 1 < len(tokens):
                if tokens[i + 1]["value"].lower() == "pytest":
                    return "pytest", tokens[i + 2 :]
                return None
            if v in ("-W", "-X", "-c"):
                if v == "-c":
                    return None
                i += 2
                continue
            if v.startswith("-"):
                i += 1
                continue
            break
        return None

    if first_bin in ("uv", "poetry", "pipenv", "pdm", "hatch"):
        i = 1
        uv_top_flags = {"--directory", "--project", "--config-file", "--python", "-p"}
        while i < len(tokens) and tokens[i]["value"] != "run":
            v = tokens[i]["value"]
            if v in uv_top_flags:
                i += 2 if i + 1 < len(tokens) and not tokens[i + 1]["value"].startswith("-") else 1
                continue
            if v.startswith("-"):
                i += 1
                continue
            return None
        if i >= len(tokens) or tokens[i]["value"] != "run":
            return None
        i += 1
        uv_run_flags = {"--with", "--with-editable", "--extra", "--group", "--python", "-p", "--env-file"}
        while i < len(tokens):
            v = tokens[i]["value"]
            if v == "--":
                i += 1
                break
            if v in uv_run_flags:
                i += 2 if i + 1 < len(tokens) and not tokens[i + 1]["value"].startswith("-") else 1
                continue
            if v.startswith("-"):
                i += 1
                continue
            break
        if i < len(tokens):
            return _detect_test_runner_invocation(tokens[i:])

    return None


def _parse_runner_snapshot_and_filter_args(
    runner: str, arg_tokens: list[dict[str, Any]]
) -> tuple[bool, str | None, list[str]]:
    has_update = False
    filter_val: str | None = None
    files: list[str] = []
    end_of_flags = False
    subcommand_consumed = False
    idx = 0
    n = len(arg_tokens)

    while idx < n:
        tok = arg_tokens[idx]
        val: str = tok["value"]

        if end_of_flags:
            if val:
                files.append(val)
            idx += 1
            continue

        if not tok["quoted"] and val == "--":
            end_of_flags = True
            idx += 1
            continue

        if runner in ("vitest", "jest", "bun"):
            if (
                runner == "vitest"
                and not subcommand_consumed
                and not files
                and not val.startswith("-")
                and val in _VITEST_SUBCOMMANDS
            ):
                subcommand_consumed = True
                idx += 1
                continue
            if val in _JS_UPDATE_TRUE_FLAGS:
                has_update = True
                idx += 1
                continue
            if val in _JS_UPDATE_FALSE_FLAGS:
                has_update = False
                idx += 1
                continue
            if val in ("-t", "--testNamePattern", "--test-name-pattern"):
                if idx + 1 < n and (not arg_tokens[idx + 1]["value"].startswith("-") or arg_tokens[idx + 1]["quoted"]):
                    filter_val = arg_tokens[idx + 1]["value"]
                    idx += 2
                else:
                    idx += 1
                continue
            if val.startswith("-t="):
                filter_val = val[3:]
                idx += 1
                continue
            if val.startswith("--testNamePattern="):
                filter_val = val[len("--testNamePattern=") :]
                idx += 1
                continue
            if val.startswith("--test-name-pattern="):
                filter_val = val[len("--test-name-pattern=") :]
                idx += 1
                continue
            if val in _VITEST_JEST_VALUE_FLAGS or (runner == "jest" and val == "-w"):
                idx += 2 if idx + 1 < n and not arg_tokens[idx + 1]["value"].startswith("-") else 1
                continue
            eq_pos = val.find("=")
            if eq_pos > 0 and (
                val[:eq_pos] in _VITEST_JEST_VALUE_FLAGS or (runner == "jest" and val[:eq_pos] == "-w")
            ):
                idx += 1
                continue
            if val.startswith("-") and not val.startswith("--") and len(val) > 1:
                short_body = val[1:]
                if short_body[0] in ("c", "r") or (runner == "jest" and short_body[0] == "w"):
                    idx += 1
                    continue
                if (
                    re.match(r"^[uwtibefov]+$", short_body)
                    and "u" in short_body
                    and "t" in short_body
                    and short_body.find("t") < short_body.find("u")
                ):
                    has_update = True
                    if idx + 1 < n and (
                        not arg_tokens[idx + 1]["value"].startswith("-") or arg_tokens[idx + 1]["quoted"]
                    ):
                        filter_val = arg_tokens[idx + 1]["value"]
                        idx += 2
                    else:
                        filter_val = short_body[short_body.find("t") + 1 :] or "true"
                        idx += 1
                    continue
                if short_body[0].isalpha():
                    t_idx = short_body.find("t")
                    if t_idx != -1 and (t_idx == 0 or short_body[:t_idx].isalpha()):
                        before_t = short_body[:t_idx]
                        after_t = short_body[t_idx + 1 :]
                        if "u" in before_t:
                            has_update = True
                        if not after_t:
                            if idx + 1 < n and (
                                not arg_tokens[idx + 1]["value"].startswith("-") or arg_tokens[idx + 1]["quoted"]
                            ):
                                filter_val = arg_tokens[idx + 1]["value"]
                                idx += 2
                            else:
                                filter_val = "true"
                                idx += 1
                        else:
                            filter_val = after_t[1:] if after_t.startswith("=") else after_t
                            idx += 1
                        continue
                    if short_body.isalpha() and "u" in short_body:
                        has_update = True
                idx += 1
                continue
            if val.startswith("-"):
                idx += 1
                continue
            files.append(val)
            idx += 1
            continue

        if runner == "pytest":
            if val in ("--snapshot-update", "--snapshot-update=true", "--snapshot-update=1"):
                has_update = True
                idx += 1
                continue
            if val in ("--snapshot-update=false", "--snapshot-update=0"):
                has_update = False
                idx += 1
                continue
            if val in _PYTEST_VALUE_FLAGS:
                idx += 2 if idx + 1 < n and not arg_tokens[idx + 1]["value"].startswith("-") else 1
                continue
            eq_pos = val.find("=")
            if eq_pos > 0 and val[:eq_pos] in _PYTEST_VALUE_FLAGS:
                idx += 1
                continue
            if not val.startswith("--"):
                k_match = re.match(r"^-[vqxslf]*k(.*)$", val)
                if k_match is not None:
                    tail = k_match.group(1)
                    if tail:
                        filter_val = tail[1:] if tail.startswith("=") else tail
                        idx += 1
                    elif idx + 1 < n and (
                        not arg_tokens[idx + 1]["value"].startswith("-") or arg_tokens[idx + 1]["quoted"]
                    ):
                        filter_val = arg_tokens[idx + 1]["value"]
                        idx += 2
                    else:
                        idx += 1
                    continue
            if val.startswith("-"):
                idx += 1
                continue
            files.append(val)
            idx += 1
            continue

        idx += 1

    return has_update, filter_val, files


def _matches_allowed_scoped_updates(
    files: list[str],
    filter_val: str | None,
    allowed_scoped_updates: Sequence[Mapping[str, str]] | None,
) -> bool:
    import posixpath

    if not files or filter_val is None or not isinstance(filter_val, str):
        return False
    if (
        not allowed_scoped_updates
        or not isinstance(allowed_scoped_updates, Sequence)
        or isinstance(allowed_scoped_updates, (str, bytes, bytearray))
    ):
        return False

    for target_file in files:
        norm_target = posixpath.normpath(str(target_file).replace("\\", "/"))
        if norm_target.startswith("//") and not norm_target.startswith("///"):
            norm_target = norm_target[1:]
        matched = False
        for entry in allowed_scoped_updates:
            if not isinstance(entry, Mapping):
                continue
            file_sub = entry.get("file_substring", entry.get("fileSubstring"))
            entry_filter = entry.get("filter")
            if not isinstance(file_sub, str) or not file_sub or not isinstance(entry_filter, str):
                continue
            if entry_filter == filter_val and file_sub.replace("\\", "/") in norm_target:
                matched = True
                break
        if not matched:
            return False
    return True


def _evaluate_snapshot_update_internal(
    command: Any,
    shell: str,
    allowed_scoped_updates: Sequence[Mapping[str, str]] | None,
    depth: int,
) -> dict[str, Any]:
    if not isinstance(command, str) or not command.strip() or depth > 3:
        return {
            "allowed": True,
            "code": None,
            "runner": None,
            "filter": None,
            "files": [],
            "reason": None,
            "corrective_prompt": None,
        }

    stripped = _strip_shell_heredocs_and_comments(command, shell)
    segments = _split_shell_command_segments(stripped, shell)
    last_allowed_runner: dict[str, Any] | None = None

    for seg in segments:
        tokens = _tokenize_shell_segment(seg, shell)
        if not tokens:
            continue

        nested = _extract_nested_shell_eval_command(_strip_leading_command_wrappers(tokens), shell)
        if nested is not None:
            nested_cmd, nested_shell = nested
            nested_verdict = _evaluate_snapshot_update_internal(
                nested_cmd, nested_shell, allowed_scoped_updates, depth + 1
            )
            if not nested_verdict["allowed"]:
                return nested_verdict
            if nested_verdict["runner"] is not None:
                last_allowed_runner = nested_verdict
            continue

        detected = _detect_test_runner_invocation(tokens)
        if detected is None:
            continue

        runner, arg_tokens = detected
        has_update, filter_val, files = _parse_runner_snapshot_and_filter_args(runner, arg_tokens)

        if (
            has_update
            and filter_val is not None
            and not _matches_allowed_scoped_updates(files, filter_val, allowed_scoped_updates)
        ):
            filter_flag = "-k" if runner == "pytest" else "-t"
            update_flag = "--snapshot-update" if runner == "pytest" else "-u"
            reason = (
                f'Refused filtered snapshot update on {runner} (combining {update_flag} with {filter_flag} "{filter_val}" '
                "marks unmatched snapshots in the same snapshot file obsolete or corrupts sibling snapshots)."
            )
            corrective_prompt = (
                f'Do not combine snapshot update ({update_flag}) with test-name filtering ({filter_flag} "{filter_val}") '
                f"on {runner}. Run snapshot updates against the full target test file(s) without {filter_flag}, "
                f"or remove {update_flag} while filtering."
            )
            return {
                "allowed": False,
                "code": "SNAPSHOT_FILTERED_UPDATE",
                "runner": runner,
                "filter": filter_val,
                "files": files,
                "reason": reason,
                "corrective_prompt": corrective_prompt,
            }

        last_allowed_runner = {
            "allowed": True,
            "code": None,
            "runner": runner,
            "filter": filter_val,
            "files": files,
            "reason": None,
            "corrective_prompt": None,
        }

    if last_allowed_runner is not None:
        return last_allowed_runner

    return {
        "allowed": True,
        "code": None,
        "runner": None,
        "filter": None,
        "files": [],
        "reason": None,
        "corrective_prompt": None,
    }


def evaluate_snapshot_update_command(
    command: str,
    options: Mapping[str, Any] | None = None,
    *,
    shell: Any = _UNSET,
    allowed_scoped_updates: Any = _UNSET,
) -> dict[str, Any]:
    """
    Deterministically guard against filtered snapshot updates (`vitest -u -t`,
    `jest --updateSnapshot --testNamePattern`, `bun test -u -t`, `pytest --snapshot-update -k`).
    """
    opts = _normalize_archlang_options(options, "evaluate_snapshot_update_command")
    raw_shell = shell if shell is not _UNSET else opts.get("shell", "bash")
    if raw_shell is not None and not isinstance(raw_shell, str):
        raise TypeError('[evaluate_snapshot_update_command] "shell" must be a string.')
    clean_shell = raw_shell.strip() if isinstance(raw_shell, str) and raw_shell.strip() else "bash"

    raw_scoped = (
        allowed_scoped_updates
        if allowed_scoped_updates is not _UNSET
        else opts.get("allowed_scoped_updates", opts.get("allowedScopedUpdates"))
    )
    if raw_scoped is not None and (
        not isinstance(raw_scoped, Sequence) or isinstance(raw_scoped, (str, bytes, bytearray))
    ):
        raise TypeError('[evaluate_snapshot_update_command] "allowed_scoped_updates" must be a sequence or None.')

    return _evaluate_snapshot_update_internal(command, clean_shell, raw_scoped, 0)


def _compile_single_segment_glob(pattern: str) -> re.Pattern[str]:
    parts = ["^"]
    for ch in pattern:
        if ch == "*":
            parts.append(r"[^/\\]*")
        elif ch == "?":
            parts.append(r"[^/\\]")
        else:
            parts.append(re.escape(ch))
    parts.append("$")
    return re.compile("".join(parts))


def _expand_target_spec_against_cwd(
    raw_target: str,
    base_cwd: str,
    *,
    is_literal_path: bool = False,
    raw_token: str | None = None,
    shell: str = "bash",
    normalize_backslashes: bool = False,
    scan_state: dict[str, bool] | None = None,
) -> list[str]:
    if not isinstance(raw_target, str):
        return []
    trimmed = raw_target.strip()
    if not trimmed:
        return []

    pwsh = _is_powershell_dialect(shell)
    if not is_literal_path:
        token_for_check = raw_token if isinstance(raw_token, str) else trimmed
        if _has_unescaped_shell_expansion(token_for_check, pwsh):
            return []

    expanded = trimmed
    if (pwsh or normalize_backslashes) and os.sep == "/":
        expanded = expanded.replace("\\", "/")

    if not is_literal_path:
        if expanded == "~":
            expanded = os.path.expanduser("~")
        elif expanded.startswith("~/") or expanded.startswith("~\\"):
            expanded = os.path.join(os.path.expanduser("~"), expanded[2:])

    stripped_trailing = expanded.rstrip("/\\") if len(expanded) > 1 else expanded
    if not stripped_trailing:
        stripped_trailing = expanded

    base_name = os.path.basename(stripped_trailing)
    dir_part = os.path.dirname(stripped_trailing)

    allow_glob = not is_literal_path and (
        _has_unquoted_shell_glob(raw_token, pwsh)
        if isinstance(raw_token, str)
        else ("*" in base_name or "?" in base_name)
    )

    if allow_glob and ("*" in base_name or "?" in base_name or "*" in dir_part or "?" in dir_part):
        if "*" in dir_part or "?" in dir_part:
            parts = [p for p in re.split(r"[/\\]+", dir_part) if p]
            static_parts: list[str] = []
            for p in parts:
                if "*" in p or "?" in p:
                    break
                static_parts.append(p)
            if static_parts:
                prefix_str = ("/" if dir_part.startswith("/") else "") + os.sep.join(static_parts)
                resolved_prefix = os.path.abspath(os.path.join(base_cwd, prefix_str))
                if _find_intermediate_symlink_under_base(resolved_prefix, base_cwd, scan_state) is not None:
                    return [resolved_prefix]
                try:
                    pref_st = os.lstat(resolved_prefix)
                    if _is_stat_symlink_or_junction(resolved_prefix, pref_st):
                        return [resolved_prefix]
                except PermissionError:
                    if scan_state is not None:
                        scan_state["truncated_scan"] = True
                except OSError:
                    pass
            return []
        resolved_parent = os.path.abspath(os.path.join(base_cwd, dir_part))
        if _find_intermediate_symlink_under_base(resolved_parent, base_cwd, scan_state) is not None:
            return [resolved_parent]
        try:
            parent_st = os.lstat(resolved_parent)
            if _is_stat_symlink_or_junction(resolved_parent, parent_st):
                return [resolved_parent]
        except PermissionError:
            if scan_state is not None:
                scan_state["truncated_scan"] = True
            return []
        except OSError:
            return []
        try:
            entries = sorted(os.listdir(resolved_parent))
        except PermissionError:
            if scan_state is not None:
                scan_state["truncated_scan"] = True
            return []
        except OSError:
            return []
        matcher = _compile_single_segment_glob(base_name)
        matches_hidden = base_name.startswith(".")
        out: list[str] = []
        for entry in entries:
            if entry in (".", ".."):
                continue
            if not matches_hidden and entry.startswith("."):
                continue
            if matcher.match(entry):
                out.append(os.path.join(resolved_parent, entry))
        return out

    return [os.path.abspath(os.path.join(base_cwd, stripped_trailing))]


def _is_rm_or_unlink_token_list(cmd_tokens: list[dict[str, Any]]) -> bool:
    if not cmd_tokens:
        return False
    unwrapped = _strip_leading_command_wrappers(cmd_tokens)
    if not unwrapped:
        return False
    bin_name = _normalize_binary_name(unwrapped[0]["value"])
    return bin_name in ("rm", "unlink", "remove-item", "ri", "del", "erase")


def _is_rm_token_list_recursive(rm_tokens: list[dict[str, Any]], pwsh: bool = False) -> bool:
    if not rm_tokens:
        return False
    unwrapped = _strip_leading_command_wrappers(rm_tokens)
    if not unwrapped or _normalize_binary_name(unwrapped[0]["value"]) != "rm":
        return False
    pwsh_value_flags = {"-filter", "-include", "-exclude", "-credential", "-stream", "-erroraction", "-ea"}
    pwsh_path_flags = {"-path", "-literalpath", "-lp"}

    i = 1
    while i < len(unwrapped):
        tok = unwrapped[i]
        val: str = tok["value"]
        lower = val.lower()
        flag_base = lower[: lower.find(":")] if ":" in lower else lower
        if not tok["quoted"] and val == "--":
            break
        if lower == "--recursive" or flag_base == "-recurse":
            if not lower.endswith(":$false"):
                return True
            i += 1
            continue
        if flag_base in pwsh_path_flags or flag_base in pwsh_value_flags:
            i += 1 if ":" in lower else 2
            continue
        if flag_base in _PWSH_NON_RECURSIVE_LONG_FLAGS:
            i += 1
            continue
        if pwsh and lower in ("-r", "-rec"):
            return True
        if not pwsh and val.startswith("-") and not val.startswith("--") and len(val) > 1:
            short_chars = val[1:]
            if short_chars.isalpha() and ("r" in short_chars or "R" in short_chars):
                return True
        i += 1
    return False


def _extract_recursive_delete_targets_from_tokens(
    raw_tokens: list[dict[str, Any]], base_cwd: str, shell: str = "bash"
) -> list[dict[str, Any]]:
    pwsh = _is_powershell_dialect(shell)
    tokens, resolved_cwd = _unwrap_leading_command_wrappers(raw_tokens, base_cwd, pwsh)
    effective_base_cwd = resolved_cwd if resolved_cwd is not None else base_cwd
    if not tokens:
        return []

    first_bin = _normalize_binary_name(tokens[0]["value"])
    results: list[dict[str, Any]] = []
    pwsh_value_flags = {"-filter", "-include", "-exclude", "-credential", "-stream", "-erroraction", "-ea"}
    pwsh_path_flags = {"-path", "-literalpath", "-lp"}

    if first_bin == "rm":
        is_recursive = False
        end_of_flags = False
        cand_tokens: list[dict[str, Any]] = []
        i = 1
        while i < len(tokens):
            tok = tokens[i]
            val = tok["value"]
            lower = val.lower()
            flag_base = lower[: lower.find(":")] if ":" in lower else lower

            if end_of_flags:
                cand_tokens.append(tok)
                i += 1
                continue
            if not tok["quoted"] and val == "--":
                end_of_flags = True
                i += 1
                continue
            if lower == "--recursive" or flag_base == "-recurse":
                is_recursive = not lower.endswith(":$false")
                i += 1
                continue
            if flag_base in pwsh_path_flags:
                if ":" not in lower and i + 1 < len(tokens):
                    cand_tokens.append(tokens[i + 1])
                    i += 2
                else:
                    i += 1
                continue
            if flag_base in pwsh_value_flags:
                i += 1 if ":" in lower else 2
                continue
            if flag_base in _PWSH_NON_RECURSIVE_LONG_FLAGS:
                i += 1
                continue
            if pwsh:
                if lower in ("-r", "-rec"):
                    is_recursive = True
                    i += 1
                    continue
                if val.startswith("-"):
                    i += 1
                    continue
            elif val.startswith("-") and not val.startswith("--") and len(val) > 1:
                short_chars = val[1:]
                if short_chars.isalpha() and ("r" in short_chars or "R" in short_chars):
                    is_recursive = True
                i += 1
                continue
            elif val.startswith("-"):
                i += 1
                continue
            cand_tokens.append(tok)
            i += 1

        if is_recursive:
            for ct in cand_tokens:
                results.append(
                    {
                        "raw_target": ct["value"],
                        "raw_token": ct["raw"],
                        "cwd": effective_base_cwd,
                        "is_literal_path": bool(ct["single_quoted"]),
                        "normalize_backslashes": pwsh,
                    }
                )
        return results

    if first_bin == "find":
        i = 1
        symlink_mode = "P"
        start_tokens: list[dict[str, Any]] = []
        while i < len(tokens):
            v = tokens[i]["value"]
            if re.match(r"^-[HLPEXsx]+$", v) is not None:
                for flag_ch in v[1:]:
                    if flag_ch in ("L", "H", "P"):
                        symlink_mode = flag_ch
                i += 1
                continue
            if re.match(r"^-O[0-3]$", v) is not None:
                i += 1
                continue
            if v == "-D" and i + 1 < len(tokens):
                i += 2
                continue
            if v == "-f" and i + 1 < len(tokens):
                start_tokens.append(tokens[i + 1])
                i += 2
                continue
            if not tokens[i]["quoted"] and v == "--":
                i += 1
                break
            break

        while i < len(tokens):
            tok = tokens[i]
            v = tok["value"]
            if v.startswith("-") or v in ("(", "!"):
                break
            start_tokens.append(tok)
            i += 1

        has_explicit_delete = False
        has_any_rm_or_unlink = False
        has_follow_predicate = False
        k = i
        while k < len(tokens):
            kv = tokens[k]["value"]
            if kv == "-follow":
                has_follow_predicate = True
                k += 1
                continue
            if kv == "-delete":
                has_explicit_delete = True
                k += 1
                continue
            if kv in ("-exec", "-execdir", "-ok", "-okdir"):
                clause_tokens: list[dict[str, Any]] = []
                m = k + 1
                while m < len(tokens):
                    mv = tokens[m]["value"]
                    if mv == ";" or (mv == "+" and m > k + 1 and tokens[m - 1]["value"] == "{}"):
                        break
                    clause_tokens.append(tokens[m])
                    m += 1
                if _is_rm_token_list_recursive(clause_tokens, False):
                    has_explicit_delete = True
                elif _is_rm_or_unlink_token_list(clause_tokens):
                    has_any_rm_or_unlink = True
                nested_exec = _extract_nested_shell_eval_command(
                    _strip_leading_command_wrappers(clause_tokens), "bash"
                )
                if nested_exec is not None:
                    n_cmd, n_sh = nested_exec
                    sub_stripped = _strip_shell_heredocs_and_comments(n_cmd, n_sh)
                    sub_segs = _split_shell_command_segments(sub_stripped, n_sh)
                    for s in sub_segs:
                        sub_toks = _tokenize_shell_segment(s, n_sh)
                        if _is_rm_token_list_recursive(sub_toks, False):
                            has_explicit_delete = True
                        elif _is_rm_or_unlink_token_list(sub_toks):
                            has_any_rm_or_unlink = True
                k = m + 1
                continue
            k += 1

        cand_specs: list[dict[str, Any]] = (
            [
                {
                    "raw_target": ".",
                    "raw_token": ".",
                    "cwd": effective_base_cwd,
                    "is_literal_path": True,
                    "normalize_backslashes": False,
                }
            ]
            if not start_tokens
            else [
                {
                    "raw_target": st_tok["value"],
                    "raw_token": st_tok["raw"],
                    "cwd": effective_base_cwd,
                    "is_literal_path": bool(st_tok["single_quoted"]),
                    "normalize_backslashes": pwsh,
                }
                for st_tok in start_tokens
            ]
        )

        deref_enabled = symlink_mode != "P" or has_follow_predicate
        if has_explicit_delete or (has_any_rm_or_unlink and deref_enabled):
            results.extend(cand_specs)
        elif has_any_rm_or_unlink:
            for spec in cand_specs:
                trimmed_raw = str(spec["raw_target"]).strip()
                has_trailing_sep = len(trimmed_raw) > 1 and trimmed_raw.endswith(("/", "\\"))
                if has_trailing_sep:
                    results.append(spec)
                    continue
                expanded_paths = _expand_target_spec_against_cwd(
                    spec["raw_target"],
                    spec["cwd"],
                    is_literal_path=spec["is_literal_path"],
                    raw_token=spec["raw_token"],
                    shell=shell,
                    normalize_backslashes=spec["normalize_backslashes"],
                )
                traverses_symlink = False
                for ep in expanded_paths:
                    if _find_intermediate_symlink_under_base(ep, spec["cwd"]) is not None:
                        traverses_symlink = True
                        break
                    try:
                        ep_st = os.lstat(ep)
                        if _is_stat_symlink_or_junction(ep, ep_st):
                            traverses_symlink = True
                            break
                    except OSError:
                        pass
                if traverses_symlink:
                    results.append(spec)
        return results

    if first_bin == "git":
        i = 1
        effective_cwd = effective_base_cwd
        while i < len(tokens):
            tok = tokens[i]
            val = tok["value"]
            if val == "-C" and i + 1 < len(tokens):
                effective_cwd = _resolve_shell_dir_change(
                    tokens[i + 1]["value"],
                    tokens[i + 1]["raw"],
                    effective_cwd,
                    pwsh,
                    bool(tokens[i + 1]["single_quoted"]),
                )
                i += 2
                continue
            if val.startswith("-C") and not val.startswith("--") and len(val) > 2:
                effective_cwd = _resolve_shell_dir_change(
                    val[2:],
                    _slice_raw_token_after_prefix(tok, "-C"),
                    effective_cwd,
                    pwsh,
                    bool(tok["single_quoted"]),
                )
                i += 1
                continue
            if val in ("-c", "--git-dir", "--work-tree", "--namespace"):
                i += 2
                continue
            if val.startswith("-"):
                i += 1
                continue
            break
        if i + 1 < len(tokens) and tokens[i]["value"] == "worktree" and tokens[i + 1]["value"] == "remove":
            end_of_flags = False
            for j in range(i + 2, len(tokens)):
                tok = tokens[j]
                if not end_of_flags and not tok["quoted"] and tok["value"] == "--":
                    end_of_flags = True
                    continue
                if not end_of_flags and tok["value"].startswith("-"):
                    continue
                results.append(
                    {
                        "raw_target": tok["value"],
                        "raw_token": tok["raw"],
                        "cwd": effective_cwd,
                        "is_literal_path": bool(tok["single_quoted"]),
                        "normalize_backslashes": pwsh,
                    }
                )
        return results

    if first_bin in ("remove-item", "ri", "rd", "rmdir", "del", "erase"):
        is_recursive = False
        slash_flag_used = False
        cand_tokens = []
        i = 1
        while i < len(tokens):
            tok = tokens[i]
            val = tok["value"]
            lower = val.lower()
            flag_base = lower[: lower.find(":")] if ":" in lower else lower

            if re.match(r"^/(?:s/q|q/s|s)$", val, flags=re.IGNORECASE):
                is_recursive = True
                slash_flag_used = True
                i += 1
                continue
            if flag_base == "-recurse" or lower in ("-r", "-rec"):
                is_recursive = not lower.endswith(":$false")
                i += 1
                continue
            if lower == "/q":
                slash_flag_used = True
                i += 1
                continue
            if flag_base in _PWSH_NON_RECURSIVE_LONG_FLAGS or lower == "-f":
                i += 1
                continue
            if flag_base in pwsh_path_flags:
                if ":" not in lower and i + 1 < len(tokens):
                    cand_tokens.append(tokens[i + 1])
                    i += 2
                else:
                    i += 1
                continue
            if flag_base in pwsh_value_flags:
                i += 1 if ":" in lower else 2
                continue
            if val.startswith("-") or re.match(r"^/[a-z](?:/[a-z])*$", val, flags=re.IGNORECASE):
                i += 1
                continue
            cand_tokens.append(tok)
            i += 1

        if is_recursive:
            for ct in cand_tokens:
                win_raw_target = (
                    (ct["raw"][1:-1] if ct["quoted"] and len(ct["raw"]) >= 2 else ct["raw"])
                    if (not pwsh and slash_flag_used and not ct["single_quoted"])
                    else ct["value"]
                )
                results.append(
                    {
                        "raw_target": win_raw_target,
                        "raw_token": None if (not pwsh and slash_flag_used) else ct["raw"],
                        "cwd": effective_base_cwd,
                        "is_literal_path": bool(ct["single_quoted"]),
                        "normalize_backslashes": pwsh or slash_flag_used,
                    }
                )
        return results

    return results


def _try_extract_directory_change_from_segment(
    tokens: list[dict[str, Any]],
    current_cwd: str,
    dir_stack: list[str],
    prev_cwd: str | None,
    pwsh: bool,
) -> tuple[str, str | None] | None:
    if not tokens:
        return None
    if not tokens[0]["quoted"] and _SHELL_ENV_ASSIGN_RE.match(tokens[0]["value"]):
        return None
    first_bin = _normalize_binary_name(tokens[0]["value"])
    if first_bin in ("popd", "pop-location"):
        popped = dir_stack.pop() if dir_stack else current_cwd
        return popped, current_cwd
    is_pushd = first_bin in ("pushd", "push-location")
    if not is_pushd and first_bin not in ("cd", "chdir", "set-location", "sl"):
        return None

    dir_tok: dict[str, Any] | None = None
    end_flags = False
    i = 1
    while i < len(tokens):
        tok = tokens[i]
        v: str = tok["value"]
        lower = v.lower()
        if not end_flags:
            if not tok["quoted"] and v == "--":
                end_flags = True
                i += 1
                continue
            if lower in ("-path", "-literalpath", "-lp"):
                if i + 1 < len(tokens):
                    dir_tok = tokens[i + 1]
                break
            if lower.startswith(("-path:", "-literalpath:", "-lp:")):
                colon_idx = v.find(":")
                pref = v[: colon_idx + 1]
                dir_tok = {
                    "value": v[colon_idx + 1 :],
                    "raw": _slice_raw_token_after_prefix(tok, pref),
                    "quoted": tok["quoted"],
                    "single_quoted": tok["single_quoted"],
                }
                break
            if lower == "-stackname":
                i += 2
                continue
            if lower.startswith("-stackname:") or lower == "-passthru" or re.match(r"^-[LPpe@]+$", v):
                i += 1
                continue
            if v == "-":
                dir_tok = tok
                break
            if v.startswith("-"):
                i += 1
                continue
        dir_tok = tok
        break

    if dir_tok is None:
        if first_bin == "cd":
            return os.path.expanduser("~"), current_cwd
        if is_pushd:
            if pwsh or first_bin == "push-location":
                dir_stack.append(current_cwd)
                return current_cwd, current_cwd
            if dir_stack:
                swapped = dir_stack.pop()
                dir_stack.append(current_cwd)
                return swapped, current_cwd
        return current_cwd, prev_cwd

    if dir_tok["value"] == "-" and not dir_tok["quoted"]:
        target = prev_cwd if prev_cwd is not None else current_cwd
        if is_pushd:
            dir_stack.append(current_cwd)
        return target, current_cwd

    next_cwd = _resolve_shell_dir_change(
        dir_tok["value"],
        dir_tok["raw"],
        current_cwd,
        pwsh,
        bool(dir_tok["single_quoted"]),
    )
    if is_pushd:
        dir_stack.append(current_cwd)
    return next_cwd, current_cwd


def _collect_command_delete_targets(
    command: str,
    base_cwd: str,
    shell: str,
    depth: int = 0,
    initial_state: dict[str, Any] | None = None,
    scan_state: dict[str, bool] | None = None,
) -> list[str]:
    if not isinstance(command, str) or not command.strip() or depth > 6:
        return []
    pwsh = _is_powershell_dialect(shell)
    stripped = _strip_shell_heredocs_and_comments(command, shell)
    items = _parse_shell_command_items(stripped, shell)
    collected: list[str] = []
    current_cwd: str = str(initial_state["cwd"]) if initial_state is not None else base_cwd
    prev_cwd: str | None = initial_state["prev_cwd"] if initial_state is not None else None
    dir_stack: list[str] = list(initial_state["dir_stack"]) if initial_state is not None else []
    scope_stack: list[tuple[str, str | None, list[str]]] = []

    for item in items:
        itype = item["type"]
        if itype == "enter_subshell":
            scope_stack.append((current_cwd, prev_cwd, list(dir_stack)))
            continue
        if itype == "exit_subshell":
            if scope_stack:
                current_cwd, prev_cwd, dir_stack = scope_stack.pop()
            continue
        if itype == "subst":
            collected.extend(
                _collect_command_delete_targets(
                    item["script"],
                    current_cwd,
                    shell,
                    depth + 1,
                    {"cwd": current_cwd, "prev_cwd": prev_cwd, "dir_stack": list(dir_stack)},
                    scan_state,
                )
            )
            continue

        tokens = _tokenize_shell_segment(item["segment"], shell)
        if not tokens:
            continue

        cd_res = _try_extract_directory_change_from_segment(tokens, current_cwd, dir_stack, prev_cwd, pwsh)
        if cd_res is not None:
            current_cwd, prev_cwd = cd_res
            continue

        unwrapped, wrapped_cwd = _unwrap_leading_command_wrappers(tokens, current_cwd, pwsh)
        cmd_cwd = wrapped_cwd if wrapped_cwd is not None else current_cwd
        if not unwrapped:
            continue

        nested = _extract_nested_shell_eval_command(unwrapped, shell)
        if nested is not None:
            nested_cmd, nested_shell = nested
            collected.extend(
                _collect_command_delete_targets(nested_cmd, cmd_cwd, nested_shell, depth + 1, None, scan_state)
            )
            continue

        specs = _extract_recursive_delete_targets_from_tokens(tokens, current_cwd, shell)
        for spec in specs:
            collected.extend(
                _expand_target_spec_against_cwd(
                    spec["raw_target"],
                    spec["cwd"],
                    is_literal_path=spec["is_literal_path"],
                    raw_token=spec["raw_token"],
                    shell=shell,
                    normalize_backslashes=spec["normalize_backslashes"],
                    scan_state=scan_state,
                )
            )
    return collected


def _is_stat_symlink_or_junction(path_str: str, st: os.stat_result) -> bool:
    if stat.S_ISLNK(st.st_mode):
        return True
    return bool(hasattr(os.path, "isjunction") and os.path.isjunction(path_str))


def _split_abs_path_root_and_parts(abs_path: str) -> tuple[str, list[str]]:
    drive, tail = os.path.splitdrive(abs_path)
    sep_prefix = os.sep if tail.startswith((os.sep, "/")) else ""
    root = f"{drive}{sep_prefix}" or os.sep
    parts = [p for p in tail.split(os.sep) if p]
    return root, parts


def _find_intermediate_symlink_under_base(
    target_path: str, base_cwd: str, scan_state: dict[str, bool] | None = None
) -> str | None:
    abs_base = os.path.abspath(base_cwd)
    abs_target = os.path.abspath(target_path)
    base_root, base_parts = _split_abs_path_root_and_parts(abs_base)
    target_root, target_parts = _split_abs_path_root_and_parts(abs_target)

    if len(target_parts) <= 1:
        return None

    common_len = 0
    if base_root.lower() == target_root.lower():
        while (
            common_len < len(base_parts)
            and common_len < len(target_parts)
            and base_parts[common_len] == target_parts[common_len]
        ):
            common_len += 1

    start_idx = common_len if common_len > 0 else 1
    if start_idx > len(target_parts) - 2:
        return None

    cursor = target_root
    for part in target_parts[:start_idx]:
        cursor = os.path.join(cursor, part)

    for part in target_parts[start_idx : len(target_parts) - 1]:
        cursor = os.path.join(cursor, part)
        try:
            st = os.lstat(cursor)
        except PermissionError:
            if scan_state is not None:
                scan_state["truncated_scan"] = True
            return None
        except OSError:
            return None
        if _is_stat_symlink_or_junction(cursor, st):
            return cursor
    return None


def _coerce_str_pathlike(val: Any, label: str) -> str:
    if isinstance(val, str):
        return val
    if isinstance(val, os.PathLike):
        fsp = os.fspath(val)
        if isinstance(fsp, str):
            return fsp
        raise TypeError(f"[inspect_recursive_delete_symlinks] {label} must resolve to str, not bytes.")
    raise TypeError(f"[inspect_recursive_delete_symlinks] {label} must be str or os.PathLike.")


def inspect_recursive_delete_symlinks(
    command_or_paths: str | os.PathLike[str] | Iterable[str | os.PathLike[str]],
    options: Mapping[str, Any] | None = None,
    *,
    cwd: str | os.PathLike[str] | None = _UNSET,  # type: ignore[assignment]
    shell: Any = _UNSET,
    max_depth: Any = _UNSET,
    max_entries: Any = _UNSET,
) -> dict[str, Any]:
    """
    Inspect recursive delete commands (`rm -rf`, `find ... -delete`, `git worktree remove`,
    PowerShell `Remove-Item -Recurse`) or explicit path iterables via a bounded
    breadth-first `lstat` scan that never follows symlinks or junctions.
    """
    opts = _normalize_archlang_options(options, "inspect_recursive_delete_symlinks")

    resolved_max_depth = (
        max_depth
        if max_depth is not _UNSET
        else opts.get("max_depth", opts.get("maxDepth", 6))
    )
    resolved_max_entries = (
        max_entries
        if max_entries is not _UNSET
        else opts.get("max_entries", opts.get("maxEntries", 5000))
    )

    if isinstance(resolved_max_depth, bool) or not isinstance(resolved_max_depth, int) or resolved_max_depth < 0:
        raise ValueError('[inspect_recursive_delete_symlinks] "max_depth" must be a non-negative integer.')
    if isinstance(resolved_max_entries, bool) or not isinstance(resolved_max_entries, int) or resolved_max_entries < 1:
        raise ValueError('[inspect_recursive_delete_symlinks] "max_entries" must be an integer >= 1.')

    raw_cwd = cwd if cwd is not _UNSET else opts.get("cwd")
    if raw_cwd is None:
        base_cwd = os.getcwd()
    else:
        cwd_str = _coerce_str_pathlike(raw_cwd, '"cwd"')
        base_cwd = os.path.abspath(cwd_str) if cwd_str.strip() else os.getcwd()

    raw_shell = shell if shell is not _UNSET else opts.get("shell", "bash")
    if raw_shell is not None and not isinstance(raw_shell, str):
        raise TypeError('[inspect_recursive_delete_symlinks] "shell" must be a string.')
    clean_shell = raw_shell.strip() if isinstance(raw_shell, str) and raw_shell.strip() else "bash"

    scan_state: dict[str, bool] = {"truncated_scan": False}
    candidate_paths: list[str] = []
    if isinstance(command_or_paths, str):
        candidate_paths = _collect_command_delete_targets(
            command_or_paths, base_cwd, clean_shell, 0, None, scan_state
        )
    elif isinstance(command_or_paths, os.PathLike):
        single_path = _coerce_str_pathlike(command_or_paths, '"command_or_paths"')
        candidate_paths = _expand_target_spec_against_cwd(
            single_path, base_cwd, is_literal_path=True, shell=clean_shell, scan_state=scan_state
        )
    elif isinstance(command_or_paths, (bytes, bytearray, Mapping, int, float, bool)):
        raise TypeError(
            '[inspect_recursive_delete_symlinks] "command_or_paths" must be str, os.PathLike, or an Iterable of paths.'
        )
    elif isinstance(command_or_paths, Iterable):
        coerced_items = [
            _coerce_str_pathlike(item, '"command_or_paths" element') for item in command_or_paths
        ]
        if isinstance(command_or_paths, (set, frozenset)):
            coerced_items.sort()
        for item_str in coerced_items:
            candidate_paths.extend(
                _expand_target_spec_against_cwd(
                    item_str, base_cwd, is_literal_path=True, shell=clean_shell, scan_state=scan_state
                )
            )
    else:
        raise TypeError(
            '[inspect_recursive_delete_symlinks] "command_or_paths" must be str, os.PathLike, or an Iterable of paths.'
        )

    seen_targets: set[str] = set()
    targets_checked: list[str] = []
    for p in candidate_paths:
        if p not in seen_targets:
            seen_targets.add(p)
            targets_checked.append(p)

    links_found: list[str] = []
    seen_links: set[str] = set()

    def record_link(link_path: str) -> None:
        if link_path not in seen_links:
            seen_links.add(link_path)
            links_found.append(link_path)

    queue: deque[tuple[str, int]] = deque()
    entries_scanned = 0
    truncated_scan = scan_state["truncated_scan"]

    for target_path in targets_checked:
        interm = _find_intermediate_symlink_under_base(target_path, base_cwd, scan_state)
        if scan_state["truncated_scan"]:
            truncated_scan = True
        if interm is not None:
            record_link(interm)
            continue
        if entries_scanned + len(queue) >= resolved_max_entries:
            truncated_scan = True
            continue
        queue.append((target_path, 0))

    while queue:
        if entries_scanned >= resolved_max_entries:
            truncated_scan = True
            break

        current_path, depth = queue.popleft()
        try:
            st = os.lstat(current_path)
        except FileNotFoundError:
            continue
        except PermissionError:
            truncated_scan = True
            continue
        except OSError:
            continue

        entries_scanned += 1

        if _is_stat_symlink_or_junction(current_path, st):
            record_link(current_path)
            continue

        if stat.S_ISDIR(st.st_mode):
            if depth >= resolved_max_depth:
                try:
                    with os.scandir(current_path) as it:
                        if next(it, None) is not None:
                            truncated_scan = True
                except PermissionError:
                    truncated_scan = True
                except OSError:
                    pass
                continue

            try:
                children = sorted(os.listdir(current_path))
            except PermissionError:
                truncated_scan = True
                continue
            except OSError:
                continue

            if not children:
                continue

            for name in children:
                if entries_scanned + len(queue) >= resolved_max_entries:
                    truncated_scan = True
                    break
                queue.append((os.path.join(current_path, name), depth + 1))

    safe = len(links_found) == 0
    if safe:
        return {
            "safe": True,
            "code": None,
            "targets_checked": targets_checked,
            "links_found": [],
            "truncated_scan": truncated_scan,
            "reason": None,
            "corrective_prompt": None,
        }

    preview_links = ", ".join(links_found[:3])
    reason = f"Detected {len(links_found)} symlink(s)/junction(s) within recursive delete target(s): {preview_links}."
    corrective_prompt = (
        f"Refusing recursive deletion because symlink(s) or junctions were found ({preview_links}), "
        "which can traverse into and destroy external target directories (especially on Windows junctions "
        "or trailing-slash paths). Unlink symlinks individually (`os.unlink`) before deleting directories."
    )
    return {
        "safe": False,
        "code": "RECURSIVE_DELETE_THROUGH_SYMLINK",
        "targets_checked": targets_checked,
        "links_found": links_found,
        "truncated_scan": truncated_scan,
        "reason": reason,
        "corrective_prompt": corrective_prompt,
    }


def _evaluate_two_sum_charge(
    used: int | float, delta: int | float, limit: int
) -> tuple[bool, int | float, int | float, int | float]:
    used_f = float(used)
    delta_f = float(delta)
    limit_f = float(limit)
    s = used_f + delta_f
    if math.isfinite(s):
        v = s - used_f
        err = (used_f - (s - v)) + (delta_f - v)
    else:
        err = 0.0

    exceeded = (s > limit_f) or (s == limit_f and err > 0.0)
    if exceeded:
        if isinstance(used, int) and isinstance(delta, int) and (used + delta) > limit:
            attempted: int | float = used + delta
        elif s > limit_f:
            attempted = s
        else:
            attempted = math.nextafter(limit_f, math.inf)
        return True, used, 0, attempted

    if isinstance(used, int) and isinstance(delta, int):
        next_int = used + delta
        return False, next_int, limit - next_int, next_int

    next_used = s
    if delta_f > 0.0 and next_used == used_f:
        next_used = math.nextafter(used_f, math.inf)
    remaining = max(0.0, limit_f - next_used)
    return False, next_used, remaining, next_used


class DeterministicStepMeter:
    """
    Deterministic, wall-clock-free pre-allocation step, output, and coordinate meter.
    Charges step and output budgets strictly BEFORE allocating work and latches the first budget breach.
    """

    def __init__(
        self,
        *,
        step_limit: int = 1_000_000,
        output_limit: int = 100_000,
        coordinate_limit: int | float = 33_554_432,
    ) -> None:
        if (
            isinstance(step_limit, bool)
            or not isinstance(step_limit, int)
            or step_limit < 1
            or step_limit > _MAX_SAFE_INTEGER
        ):
            raise ValueError('[DeterministicStepMeter] "step_limit" must be a positive safe integer.')
        if (
            isinstance(output_limit, bool)
            or not isinstance(output_limit, int)
            or output_limit < 1
            or output_limit > _MAX_SAFE_INTEGER
        ):
            raise ValueError('[DeterministicStepMeter] "output_limit" must be a positive safe integer.')
        if (
            isinstance(coordinate_limit, bool)
            or not isinstance(coordinate_limit, (int, float))
            or not math.isfinite(coordinate_limit)
            or coordinate_limit <= 0
        ):
            raise ValueError('[DeterministicStepMeter] "coordinate_limit" must be a positive finite number.')

        self._step_limit: int = step_limit
        self._output_limit: int = output_limit
        self._coordinate_limit: int | float = coordinate_limit
        self._steps_used: int | float = 0
        self._output_used: int | float = 0
        self._latched_step_diagnostic: dict[str, Any] | None = None
        self._latched_output_diagnostic: dict[str, Any] | None = None
        self._diagnostics: list[dict[str, Any]] = []
        self._max_coordinate_diagnostics: int = 64
        self._coordinate_diagnostics_count: int = 0

    def charge_steps(self, count: int | float = 1, context: Any = None) -> dict[str, Any]:
        if isinstance(count, bool) or not isinstance(count, (int, float)) or not math.isfinite(count) or count < 0:
            raise ValueError('[DeterministicStepMeter.charge_steps] "count" must be a finite number >= 0.')
        if self._latched_step_diagnostic is not None:
            return {"ok": False, "diagnostic": dict(self._latched_step_diagnostic)}
        exceeded, next_used, remaining, attempted = _evaluate_two_sum_charge(
            self._steps_used, count, self._step_limit
        )
        if exceeded:
            ctx_suffix = f" ({context})" if context is not None else ""
            diag = {
                "code": "E_STEP_LIMIT",
                "limit": self._step_limit,
                "attempted": attempted,
                "context": context,
                "message": f"Deterministic step budget exceeded{ctx_suffix}: attempted {attempted} > limit {self._step_limit}.",
            }
            self._latched_step_diagnostic = diag
            self._diagnostics.append(dict(diag))
            return {"ok": False, "diagnostic": dict(diag)}
        self._steps_used = next_used
        return {
            "ok": True,
            "diagnostic": None,
            "remaining_steps": remaining,
        }

    def charge_output(self, cost: int | float = 1, context: Any = None) -> dict[str, Any]:
        if isinstance(cost, bool) or not isinstance(cost, (int, float)) or not math.isfinite(cost) or cost < 0:
            raise ValueError('[DeterministicStepMeter.charge_output] "cost" must be a finite number >= 0.')
        if self._latched_output_diagnostic is not None:
            return {"ok": False, "diagnostic": dict(self._latched_output_diagnostic)}
        exceeded, next_used, remaining, attempted = _evaluate_two_sum_charge(
            self._output_used, cost, self._output_limit
        )
        if exceeded:
            ctx_suffix = f" ({context})" if context is not None else ""
            diag = {
                "code": "E_DRAWING_LIMIT",
                "limit": self._output_limit,
                "attempted": attempted,
                "context": context,
                "message": f"Deterministic output budget exceeded{ctx_suffix}: attempted {attempted} > limit {self._output_limit}.",
            }
            self._latched_output_diagnostic = diag
            self._diagnostics.append(dict(diag))
            return {"ok": False, "diagnostic": dict(diag)}
        self._output_used = next_used
        return {
            "ok": True,
            "diagnostic": None,
            "remaining_output": remaining,
        }

    def check_coordinate(self, value: Any, context: Any = None) -> dict[str, Any]:
        if (
            isinstance(value, bool)
            or not isinstance(value, (int, float))
            or not math.isfinite(value)
            or abs(value) > self._coordinate_limit
        ):
            ctx_suffix = f" ({context})" if context is not None else ""
            diag = {
                "code": "E_OUT_OF_RANGE",
                "limit": self._coordinate_limit,
                "value": value,
                "context": context,
                "message": f"Coordinate value {value} is non-finite or exceeds ±{self._coordinate_limit}{ctx_suffix}.",
            }
            if self._coordinate_diagnostics_count < self._max_coordinate_diagnostics:
                self._diagnostics.append(dict(diag))
                self._coordinate_diagnostics_count += 1
            return {"ok": False, "diagnostic": diag}
        return {"ok": True, "diagnostic": None}

    def snapshot(self) -> dict[str, Any]:
        return {
            "ok": len(self._diagnostics) == 0,
            "steps_used": self._steps_used,
            "step_limit": self._step_limit,
            "output_used": self._output_used,
            "output_limit": self._output_limit,
            "coordinate_limit": self._coordinate_limit,
            "diagnostics": [dict(d) for d in self._diagnostics],
        }


def create_deterministic_step_meter(
    options: Mapping[str, Any] | None = None,
    *,
    step_limit: Any = _UNSET,
    output_limit: Any = _UNSET,
    coordinate_limit: Any = _UNSET,
) -> DeterministicStepMeter:
    """Factory creating a `DeterministicStepMeter` with validated budgets."""
    opts = _normalize_archlang_options(options, "create_deterministic_step_meter")

    resolved_step = (
        step_limit
        if step_limit is not _UNSET
        else opts.get("step_limit", opts.get("stepLimit", 1_000_000))
    )
    resolved_output = (
        output_limit
        if output_limit is not _UNSET
        else opts.get("output_limit", opts.get("outputLimit", 100_000))
    )
    resolved_coord = (
        coordinate_limit
        if coordinate_limit is not _UNSET
        else opts.get("coordinate_limit", opts.get("coordinateLimit", 33_554_432))
    )

    return DeterministicStepMeter(
        step_limit=resolved_step,
        output_limit=resolved_output,
        coordinate_limit=resolved_coord,
    )


# ============================================================================
# Roomsmith Architectural Pattern Harvest (MIT: Rumeasiyan/roomsmith)
# Pattern 1: Spatial Room Grounding, Polygon Containment & Camera Prompt Compiler
# Pattern 2: Structural k-of-N Axes Diversity Matrix Gate
# Pattern 3: Pilot-First & Spend-Ceiling Batch Render Gate + Dry-Run Preflight
# ============================================================================

SPATIAL_GROUNDING_DEFAULTS = MappingProxyType(
    {
        "min_wall_run": 0.05,
        "wall_proximity_tol": 0.12,
        "tight_room_threshold": 4.0,
        "boundary_tol": 0.01,
        "collision_tol": 0.02,
    }
)

DEFAULT_STRUCTURAL_DESIGN_AXES: tuple[str, ...] = (
    "plan",
    "ceiling",
    "floor",
    "seating",
    "storage",
    "lighting",
    "programme",
)

VALID_BATCH_RENDER_GATES: tuple[str, ...] = (
    "brief",
    "room-model",
    "direction-set",
    "pilot",
    "spend",
    "report",
)

BATCH_RENDER_GATE_CODES = MappingProxyType(
    {
        "ROOM_MODEL_UNAPPROVED": "ROOM_MODEL_UNAPPROVED",
        "PILOT_UNAPPROVED": "PILOT_UNAPPROVED",
        "SPEND_GATE_UNAPPROVED": "SPEND_GATE_UNAPPROVED",
        "SPEND_CEILING_EXCEEDED": "SPEND_CEILING_EXCEEDED",
        "CONSECUTIVE_FAILURES_ABORT": "CONSECUTIVE_FAILURES_ABORT",
        "MISSING_VIEW_CAMERA": "MISSING_VIEW_CAMERA",
        "MISSING_ORIENTATION_VECTORS": "MISSING_ORIENTATION_VECTORS",
        "MISSING_REFERENCE_DRAWING": "MISSING_REFERENCE_DRAWING",
        "SHELL_DRAWING_FALLBACK": "SHELL_DRAWING_FALLBACK",
        "MISSING_REFERENCE_PHOTO": "MISSING_REFERENCE_PHOTO",
        "UNCONFIRMED_DIMENSIONS": "UNCONFIRMED_DIMENSIONS",
    }
)


def _clean_zero(val: float) -> float:
    return 0.0 if val == 0.0 else float(val)


def _require_strict_float(val: Any, label: str) -> float:
    if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val):
        raise ValueError(f"{label} must be a finite number (got {val!r}).")
    return float(val)


def _require_strict_int(val: Any, label: str) -> int:
    if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val):
        raise ValueError(f"{label} must be a finite integer (got {val!r}).")
    if isinstance(val, float) and not val.is_integer():
        raise ValueError(f"{label} must be an integer without fractional part (got {val!r}).")
    return int(val)


def _require_strict_bool(val: Any, label: str) -> bool:
    if not isinstance(val, bool):
        raise ValueError(f"{label} must be a boolean (got {val!r}).")
    return val


def _require_non_empty_str(val: Any, label: str) -> str:
    if isinstance(val, bool) or not isinstance(val, str) or not val.strip():
        raise ValueError(f"{label} must be a non-empty string (got {val!r}).")
    return val.strip()


def _parse_point2d(val: Any, label: str) -> tuple[float, float]:
    if isinstance(val, Mapping):
        if "x" not in val or "y" not in val:
            raise ValueError(f"{label} mapping must contain 'x' and 'y'.")
        return (
            _clean_zero(_require_strict_float(val["x"], f"{label}.x")),
            _clean_zero(_require_strict_float(val["y"], f"{label}.y")),
        )
    if (
        isinstance(val, Sequence)
        and not isinstance(val, (str, bytes, bytearray))
        and len(val) == 2
    ):
        return (
            _clean_zero(_require_strict_float(val[0], f"{label}[0]")),
            _clean_zero(_require_strict_float(val[1], f"{label}[1]")),
        )
    raise ValueError(f"{label} must be a 2D [x, y] coordinate pair (got {val!r}).")


def _dual_get(mapping: Mapping[str, Any], snake: str, camel: str, default: Any = None) -> Any:
    if snake in mapping:
        return mapping[snake]
    if camel in mapping:
        return mapping[camel]
    return default


def _point_to_segment_closest(
    px: float,
    py: float,
    x0: float,
    y0: float,
    x1: float,
    y1: float,
) -> tuple[float, float, float]:
    """Return `(closest_x, closest_y, distance)` from point `(px, py)` to segment `[(x0,y0), (x1,y1)]`."""
    dx = x1 - x0
    dy = y1 - y0
    len_sq = dx * dx + dy * dy
    if len_sq <= 1e-18:
        return (x0, y0, math.hypot(px - x0, py - y0))
    t = ((px - x0) * dx + (py - y0) * dy) / len_sq
    if t < 0.0:
        t = 0.0
    elif t > 1.0:
        t = 1.0
    cx = x0 + t * dx
    cy = y0 + t * dy
    return (cx, cy, math.hypot(px - cx, py - cy))


def _segments_intersect_any(
    a0: tuple[float, float],
    a1: tuple[float, float],
    b0: tuple[float, float],
    b1: tuple[float, float],
    eps: float = 1e-9,
) -> bool:
    """Return True if closed segments `[a0, a1]` and `[b0, b1]` intersect or colinearly overlap."""
    ax0, ay0 = a0
    ax1, ay1 = a1
    bx0, by0 = b0
    bx1, by1 = b1

    if (
        max(ax0, ax1) < min(bx0, bx1) - eps
        or max(bx0, bx1) < min(ax0, ax1) - eps
        or max(ay0, ay1) < min(by0, by1) - eps
        or max(by0, by1) < min(ay0, ay1) - eps
    ):
        return False

    def cross(ox: float, oy: float, px: float, py: float, qx: float, qy: float) -> float:
        return (px - ox) * (qy - oy) - (py - oy) * (qx - ox)

    def on_seg(ox: float, oy: float, px: float, py: float, qx: float, qy: float) -> bool:
        return (
            min(ox, px) - eps <= qx <= max(ox, px) + eps
            and min(oy, py) - eps <= qy <= max(oy, py) + eps
        )

    d1 = cross(ax0, ay0, ax1, ay1, bx0, by0)
    d2 = cross(ax0, ay0, ax1, ay1, bx1, by1)
    d3 = cross(bx0, by0, bx1, by1, ax0, ay0)
    d4 = cross(bx0, by0, bx1, by1, ax1, ay1)

    if ((d1 > eps and d2 < -eps) or (d1 < -eps and d2 > eps)) and (
        (d3 > eps and d4 < -eps) or (d3 < -eps and d4 > eps)
    ):
        return True
    if abs(d1) <= eps and on_seg(ax0, ay0, ax1, ay1, bx0, by0):
        return True
    if abs(d2) <= eps and on_seg(ax0, ay0, ax1, ay1, bx1, by1):
        return True
    if abs(d3) <= eps and on_seg(bx0, by0, bx1, by1, ax0, ay0):
        return True
    if abs(d4) <= eps and on_seg(bx0, by0, bx1, by1, ax1, ay1):
        return True
    return False


def _segment_transverse_intersection_t(
    a0: tuple[float, float],
    a1: tuple[float, float],
    b0: tuple[float, float],
    b1: tuple[float, float],
    eps: float = 1e-9,
) -> float | None:
    """
    If segment `a0 -> a1` transversely intersects segment `b0 -> b1` at parameter
    `t in [0, 1]` and `u in [0, 1]`, return `t`; return `None` if parallel/disjoint.
    """
    rx = a1[0] - a0[0]
    ry = a1[1] - a0[1]
    sx = b1[0] - b0[0]
    sy = b1[1] - b0[1]
    denom = rx * sy - ry * sx
    if abs(denom) <= eps:
        return None
    qpx = b0[0] - a0[0]
    qpy = b0[1] - a0[1]
    t = (qpx * sy - qpy * sx) / denom
    u = (qpx * ry - qpy * rx) / denom
    if -eps <= t <= 1.0 + eps and -eps <= u <= 1.0 + eps:
        return max(0.0, min(1.0, t))
    return None


def _build_points_from_shape(config: Mapping[str, Any], raw_shape: Any) -> list[tuple[float, float]]:
    shape_obj: Mapping[str, Any] = raw_shape if isinstance(raw_shape, Mapping) else {}
    shape_kind_raw = (
        raw_shape
        if isinstance(raw_shape, str)
        else shape_obj.get("type", shape_obj.get("kind", ""))
    )
    shape_kind = _require_non_empty_str(shape_kind_raw, "shape").lower()

    def lookup(keys: Sequence[str], default: Any = None) -> Any:
        for k in keys:
            if k in shape_obj and shape_obj[k] is not None:
                return shape_obj[k]
            if k in config and config[k] is not None:
                return config[k]
        return default

    if shape_kind == "polygon":
        pts_raw = lookup(("points", "vertices"))
        if not isinstance(pts_raw, Sequence) or isinstance(pts_raw, (str, bytes, bytearray)):
            raise ValueError("shape='polygon' requires 'points' or 'vertices' array.")
        return [_parse_point2d(pt, f"points[{idx}]") for idx, pt in enumerate(pts_raw)]

    if shape_kind == "rectangle":
        raw_w = lookup(("width", "w", "across"))
        raw_d = lookup(("depth", "length", "d", "l", "along"))
        w = _require_strict_float(raw_w, "width")
        d = _require_strict_float(raw_d, "depth")
        if w <= 1e-6 or d <= 1e-6:
            raise ValueError("Rectangle width and depth must be > 0.")
        return [(0.0, 0.0), (w, 0.0), (w, d), (0.0, d)]

    if shape_kind == "rectangle_with_alcove":
        pts_override = lookup(("points", "vertices"))
        if pts_override is not None:
            if not isinstance(pts_override, Sequence) or isinstance(pts_override, (str, bytes, bytearray)):
                raise ValueError("'points'/'vertices' must be an array of 2D points.")
            return [_parse_point2d(pt, f"points[{idx}]") for idx, pt in enumerate(pts_override)]
        raw_w = lookup(("width", "w", "across"))
        raw_d = lookup(("depth", "length", "d", "l", "along"))
        w = _require_strict_float(raw_w, "width")
        d = _require_strict_float(raw_d, "depth")
        if w <= 1e-6 or d <= 1e-6:
            raise ValueError("Room width and depth must be > 0.")

        raw_cw = lookup(("chimney_width", "chimneyWidth"))
        raw_cd = lookup(("chimney_depth", "chimneyDepth"))
        if raw_cw is not None or raw_cd is not None:
            cw = _require_strict_float(raw_cw, "chimney_width")
            cd = _require_strict_float(raw_cd, "chimney_depth")
            if cw <= 1e-6 or cw >= w - 1e-6 or cd <= 1e-6 or cd >= d - 1e-6:
                raise ValueError("Chimney projection dimensions must fit strictly inside room width and depth.")
            raw_co = lookup(("chimney_offset", "chimneyOffset"), (w - cw) / 2.0)
            co = _require_strict_float(raw_co, "chimney_offset")
            if co < -1e-6 or co + cw > w + 1e-6:
                raise ValueError("chimney_offset places chimney outside room width.")
            pts: list[tuple[float, float]] = [(0.0, 0.0), (w, 0.0), (w, d)]
            if co + cw < w - 1e-6:
                pts.append((co + cw, d))
            pts.append((min(w, co + cw), d - cd))
            pts.append((max(0.0, co), d - cd))
            if co > 1e-6:
                pts.append((co, d))
                pts.append((0.0, d))
            return pts

        raw_aw = lookup(("alcove_width", "alcoveWidth"))
        raw_ad = lookup(("alcove_depth", "alcoveDepth"))
        aw = _require_strict_float(raw_aw, "alcove_width")
        ad = _require_strict_float(raw_ad, "alcove_depth")
        if aw <= 1e-6 or aw > w + 1e-6 or ad <= 1e-6:
            raise ValueError("Alcove width and depth must be positive and fit within room width.")
        raw_ao = lookup(("alcove_offset", "alcoveOffset"), (w - aw) / 2.0)
        ao = _require_strict_float(raw_ao, "alcove_offset")
        if ao < -1e-6 or ao + aw > w + 1e-6:
            raise ValueError("alcove_offset places alcove outside room width.")
        pts = [(0.0, 0.0), (w, 0.0)]
        if ao + aw < w - 1e-6:
            pts.append((w, d))
            pts.append((ao + aw, d))
        pts.append((min(w, ao + aw), d + ad))
        pts.append((max(0.0, ao), d + ad))
        if ao > 1e-6:
            pts.append((ao, d))
            pts.append((0.0, d))
        return pts

    raise ValueError(f"Unsupported room shape {shape_kind!r}.")


def compile_spatial_room_model(config: Mapping[str, Any]) -> dict[str, Any]:
    """
    Compile and validate a right-handed 2D floor-plan polygon room model with
    interior wall normals, openings, surface features, solid-wall tracking, and
    scale classifications.
    """
    if not isinstance(config, Mapping):
        raise ValueError("compile_spatial_room_model config must be a mapping.")

    raw_name = config.get("name", "Room")
    if raw_name is None:
        name = "Room"
    else:
        name = _require_non_empty_str(raw_name, "name")

    raw_units = config.get("units", "m")
    units = "m" if raw_units is None else _require_non_empty_str(raw_units, "units")

    raw_ch = _dual_get(config, "ceiling_height", "ceilingHeight", 2.7)
    ceiling_height = _require_strict_float(2.7 if raw_ch is None else raw_ch, "ceiling_height")
    if ceiling_height <= 0.0:
        raise ValueError(f"ceiling_height must be > 0 (got {ceiling_height}).")

    raw_confirmed = config.get("confirmed", False)
    confirmed = False if raw_confirmed is None else _require_strict_bool(raw_confirmed, "confirmed")

    raw_wall_names = _dual_get(config, "wall_names", "wallNames", {})
    if raw_wall_names is not None and not isinstance(raw_wall_names, Mapping):
        raise ValueError("wall_names must be a mapping.")
    wall_names_map: Mapping[str, Any] = raw_wall_names or {}

    raw_walls = config.get("walls")
    raw_points = config.get("points", config.get("vertices"))
    raw_shape = config.get("shape")

    wall_specs: list[dict[str, Any]] = []
    if raw_walls is not None:
        if not isinstance(raw_walls, Sequence) or isinstance(raw_walls, (str, bytes, bytearray)):
            raise ValueError("'walls' must be a sequence of wall definitions.")
        if len(raw_walls) < 3:
            raise ValueError("Room polygon requires at least 3 walls.")
        seen_wall_ids: set[str] = set()
        for idx, w_raw in enumerate(raw_walls):
            if not isinstance(w_raw, Mapping):
                raise ValueError(f"walls[{idx}] must be a mapping.")
            w_id = _require_non_empty_str(w_raw.get("id", f"w{idx + 1}"), f"walls[{idx}].id")
            if w_id in seen_wall_ids:
                raise ValueError(f"Duplicate wall id {w_id!r}.")
            seen_wall_ids.add(w_id)
            p0 = _parse_point2d(w_raw.get("from", w_raw.get("p0")), f"walls[{idx}].from")
            p1 = _parse_point2d(w_raw.get("to", w_raw.get("p1")), f"walls[{idx}].to")
            w_name = w_raw.get("name")
            w_role = w_raw.get("role")
            wall_specs.append(
                {
                    "id": w_id,
                    "name": _require_non_empty_str(w_name, f"walls[{idx}].name") if w_name is not None else None,
                    "role": str(w_role).strip() if isinstance(w_role, str) else None,
                    "p0": p0,
                    "p1": p1,
                }
            )
    else:
        if raw_points is not None:
            if not isinstance(raw_points, Sequence) or isinstance(raw_points, (str, bytes, bytearray)):
                raise ValueError("'points'/'vertices' must be a sequence of [x, y] pairs.")
            pts = [_parse_point2d(pt, f"points[{idx}]") for idx, pt in enumerate(raw_points)]
        elif raw_shape is not None:
            pts = _build_points_from_shape(config, raw_shape)
        else:
            raise ValueError("Room config must provide 'points', 'vertices', 'walls', or 'shape'.")

        if len(pts) >= 2 and math.hypot(pts[-1][0] - pts[0][0], pts[-1][1] - pts[0][1]) <= 1e-9:
            pts = pts[:-1]
        if len(pts) < 3:
            raise ValueError("Room polygon requires at least 3 distinct vertices.")
        for idx, p0 in enumerate(pts):
            p1 = pts[(idx + 1) % len(pts)]
            wall_specs.append(
                {
                    "id": f"w{idx + 1}",
                    "name": None,
                    "role": None,
                    "p0": p0,
                    "p1": p1,
                }
            )

    n_walls = len(wall_specs)
    if n_walls < 3:
        raise ValueError("Room polygon requires at least 3 walls.")

    # Verify closed loop (<= 1e-4 continuity tolerance), snap micro-gaps so
    # ray-casting has zero vertex-seam leaks, and enforce non-degenerate wall lengths
    for idx, ws in enumerate(wall_specs):
        p0 = ws["p0"]
        p1 = ws["p1"]
        raw_len = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
        if raw_len <= 1e-6:
            raise ValueError(f"Wall {ws['id']!r} is degenerate (length={raw_len:.6g} <= 1e-6).")
        next_ws = wall_specs[(idx + 1) % n_walls]
        gap = math.hypot(p1[0] - next_ws["p0"][0], p1[1] - next_ws["p0"][1])
        if gap > 1e-4:
            raise ValueError(
                f"Walls do not form a closed polygon: {ws['id']!r}.to={p1} != {next_ws['id']!r}.from={next_ws['p0']}."
            )

    for idx, ws in enumerate(wall_specs):
        ws["p1"] = wall_specs[(idx + 1) % n_walls]["p0"]
        seg_len = math.hypot(ws["p1"][0] - ws["p0"][0], ws["p1"][1] - ws["p0"][1])
        if seg_len <= 1e-6:
            raise ValueError(f"Wall {ws['id']!r} is degenerate (length={seg_len:.6g} <= 1e-6).")
        ws["length"] = seg_len

    # Signed shoelace area & winding
    signed_area = 0.5 * sum(
        ws["p0"][0] * ws["p1"][1] - ws["p1"][0] * ws["p0"][1] for ws in wall_specs
    )
    area = abs(signed_area)
    if area <= 1e-6:
        raise ValueError(f"Room polygon area must be > 1e-6 (got {area:.6g}).")
    winding = "ccw" if signed_area > 0.0 else "cw"

    # Reject self-intersecting non-adjacent edges and 180-degree collinear fold-backs
    for i in range(n_walls):
        wi = wall_specs[i]
        ti_x = (wi["p1"][0] - wi["p0"][0]) / wi["length"]
        ti_y = (wi["p1"][1] - wi["p0"][1]) / wi["length"]
        nxt_idx = (i + 1) % n_walls
        wn = wall_specs[nxt_idx]
        tn_x = (wn["p1"][0] - wn["p0"][0]) / wn["length"]
        tn_y = (wn["p1"][1] - wn["p0"][1]) / wn["length"]
        if ti_x * tn_x + ti_y * tn_y <= -1.0 + 1e-8:
            raise ValueError(f"Adjacent walls {wi['id']!r} and {wn['id']!r} fold back colinearly.")
        for j in range(i + 1, n_walls):
            if j == i + 1 or (i == 0 and j == n_walls - 1):
                continue
            wj = wall_specs[j]
            if _segments_intersect_any(wi["p0"], wi["p1"], wj["p0"], wj["p1"]):
                raise ValueError(
                    f"Self-intersecting room polygon between non-adjacent walls {wi['id']!r} and {wj['id']!r}."
                )

    walls: list[dict[str, Any]] = []
    wall_by_id: dict[str, dict[str, Any]] = {}
    xs: list[float] = []
    ys: list[float] = []

    for ws in wall_specs:
        w_id = ws["id"]
        p0 = ws["p0"]
        p1 = ws["p1"]
        xs.extend((p0[0], p1[0]))
        ys.extend((p0[1], p1[1]))
        length = ws["length"]
        tx = _clean_zero((p1[0] - p0[0]) / length)
        ty = _clean_zero((p1[1] - p0[1]) / length)
        if winding == "ccw":
            nx, ny = _clean_zero(-ty), _clean_zero(tx)
        else:
            nx, ny = _clean_zero(ty), _clean_zero(-tx)

        override = wall_names_map.get(w_id)
        resolved_name = ws["name"] or w_id
        resolved_role = ws["role"] or ""
        if override is not None:
            if isinstance(override, str):
                resolved_name = _require_non_empty_str(override, f"wall_names[{w_id!r}]")
            elif isinstance(override, Mapping):
                if override.get("name") is not None:
                    resolved_name = _require_non_empty_str(override["name"], f"wall_names[{w_id!r}].name")
                if override.get("role") is not None:
                    resolved_role = _require_non_empty_str(override["role"], f"wall_names[{w_id!r}].role")
            else:
                raise ValueError(f"wall_names[{w_id!r}] must be a string or mapping.")

        wall_obj = {
            "id": w_id,
            "name": resolved_name,
            "role": resolved_role,
            "p0": [p0[0], p0[1]],
            "p1": [p1[0], p1[1]],
            "length": round(length, 9),
            "tangent": [tx, ty],
            "inward": [nx, ny],
        }
        walls.append(wall_obj)
        wall_by_id[w_id] = wall_obj

    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    span_x = max_x - min_x
    span_y = max_y - min_y

    raw_kd = _dual_get(config, "key_dimensions", "keyDimensions")
    if raw_kd is not None:
        if not isinstance(raw_kd, Mapping):
            raise ValueError("key_dimensions must be a mapping.")
        across_val = raw_kd.get("across")
        along_val = raw_kd.get("along")
        dim_a = span_x if across_val is None else _require_strict_float(across_val, "key_dimensions.across")
        dim_b = span_y if along_val is None else _require_strict_float(along_val, "key_dimensions.along")
        if dim_a <= 0.0 or dim_b <= 0.0:
            raise ValueError("key_dimensions values must be > 0.")
    else:
        dim_a, dim_b = span_x, span_y

    narrow_dim = min(dim_a, dim_b)
    long_dim = max(dim_a, dim_b)

    # Validate & normalize openings
    raw_openings = config.get("openings", ())
    if raw_openings is None:
        raw_openings = ()
    if not isinstance(raw_openings, Sequence) or isinstance(raw_openings, (str, bytes, bytearray)):
        raise ValueError("'openings' must be a sequence.")

    openings: list[dict[str, Any]] = []
    openings_by_wall: dict[str, list[dict[str, Any]]] = {}
    for idx, op_raw in enumerate(raw_openings):
        if not isinstance(op_raw, Mapping):
            raise ValueError(f"openings[{idx}] must be a mapping.")
        tag = _require_non_empty_str(op_raw.get("tag", op_raw.get("id")), f"openings[{idx}].tag")
        op_type = _require_non_empty_str(op_raw.get("type"), f"openings[{idx}].type")
        wall_id = _require_non_empty_str(op_raw.get("wall"), f"openings[{idx}].wall")
        if wall_id not in wall_by_id:
            raise ValueError(f"Opening {tag!r} references unknown wall ID {wall_id!r}.")
        wall_len = wall_by_id[wall_id]["length"]

        pos = _require_strict_float(op_raw.get("pos"), f"openings[{idx}].pos")
        width = _require_strict_float(op_raw.get("width"), f"openings[{idx}].width")
        if width <= 0.0:
            raise ValueError(f"Opening {tag!r} width must be > 0 (got {width}).")

        u_start = pos - width / 2.0
        u_end = pos + width / 2.0
        if u_start < -0.01 or u_end > wall_len + 0.01:
            raise ValueError(
                f"Opening {tag!r} span [{u_start:.3f}, {u_end:.3f}] exceeds wall {wall_id!r} length {wall_len:.3f}."
            )

        is_door_like = "door" in op_type.lower() or op_type.lower().startswith("arch")
        default_sill = 0.0 if is_door_like else min(0.9, ceiling_height * 0.35)
        default_head = min(2.1, ceiling_height)
        if default_head <= default_sill:
            default_sill = 0.0
            default_head = ceiling_height

        raw_sill = op_raw.get("sill")
        raw_head = op_raw.get("head")
        sill = default_sill if raw_sill is None else _require_strict_float(raw_sill, f"openings[{idx}].sill")
        head = default_head if raw_head is None else _require_strict_float(raw_head, f"openings[{idx}].head")
        if sill < 0.0 or head <= sill or head > ceiling_height + 0.01:
            raise ValueError(
                f"Opening {tag!r} vertical bounds invalid (sill={sill}, head={head}, ceiling={ceiling_height})."
            )

        for prev in openings_by_wall.get(wall_id, ()):
            if abs(pos - prev["pos"]) < (width + prev["width"]) / 2.0 - 0.01:
                raise ValueError(
                    f"Openings {prev['tag']!r} and {tag!r} overlap on wall {wall_id!r}."
                )

        desc_raw = op_raw.get("desc", "")
        if desc_raw is not None and not isinstance(desc_raw, str):
            raise ValueError(f"openings[{idx}].desc must be a string.")
        norm_op = {
            "tag": tag,
            "type": op_type,
            "wall": wall_id,
            "pos": pos,
            "width": width,
            "sill": sill,
            "head": head,
            "desc": (desc_raw or "").strip(),
        }
        openings.append(norm_op)
        openings_by_wall.setdefault(wall_id, []).append(norm_op)

    # Validate & normalize surface features
    raw_features = config.get("features", ())
    if raw_features is None:
        raw_features = ()
    if not isinstance(raw_features, Sequence) or isinstance(raw_features, (str, bytes, bytearray)):
        raise ValueError("'features' must be a sequence.")

    features: list[dict[str, Any]] = []
    for idx, ft_raw in enumerate(raw_features):
        if not isinstance(ft_raw, Mapping):
            raise ValueError(f"features[{idx}] must be a mapping.")
        tag = _require_non_empty_str(ft_raw.get("tag", ft_raw.get("id")), f"features[{idx}].tag")
        kind = _require_non_empty_str(ft_raw.get("kind", ft_raw.get("type")), f"features[{idx}].kind")
        wall_id = _require_non_empty_str(ft_raw.get("wall"), f"features[{idx}].wall")
        if wall_id not in wall_by_id:
            raise ValueError(f"Feature {tag!r} references unknown wall ID {wall_id!r}.")
        wall_len = wall_by_id[wall_id]["length"]
        pos = _require_strict_float(ft_raw.get("pos"), f"features[{idx}].pos")

        raw_fw = ft_raw.get("width")
        if raw_fw is None:
            f_width = min(0.2, wall_len)
        else:
            f_width = _require_strict_float(raw_fw, f"features[{idx}].width")
            if f_width <= 0.0:
                raise ValueError(f"Feature {tag!r} width must be > 0.")
        if pos - f_width / 2.0 < -0.01 or pos + f_width / 2.0 > wall_len + 0.01:
            raise ValueError(f"Feature {tag!r} exceeds wall {wall_id!r} bounds.")

        raw_z = ft_raw.get("z", ft_raw.get("sill"))
        fz = 0.0 if raw_z is None else _require_strict_float(raw_z, f"features[{idx}].z")
        if fz < 0.0:
            raise ValueError(f"Feature {tag!r} z={fz} must be >= 0.")

        raw_fh = ft_raw.get("height")
        if raw_fh is None:
            raw_head = ft_raw.get("head")
            if raw_head is not None:
                f_head = _require_strict_float(raw_head, f"features[{idx}].head")
                f_height = f_head - fz
            else:
                f_height = min(0.5, max(0.05, ceiling_height - fz))
        else:
            f_height = _require_strict_float(raw_fh, f"features[{idx}].height")
        if f_height <= 0.0 or fz + f_height > ceiling_height + 0.01:
            raise ValueError(
                f"Feature {tag!r} vertical bounds invalid (z={fz}, height={f_height}, ceiling={ceiling_height})."
            )

        desc_raw = ft_raw.get("desc", "")
        if desc_raw is not None and not isinstance(desc_raw, str):
            raise ValueError(f"features[{idx}].desc must be a string.")
        features.append(
            {
                "tag": tag,
                "kind": kind,
                "wall": wall_id,
                "pos": pos,
                "width": f_width,
                "height": f_height,
                "z": fz,
                "desc": (desc_raw or "").strip(),
            }
        )

    def _clean_str_list(raw_seq: Any, field_label: str) -> list[str]:
        if raw_seq is None:
            return []
        if not isinstance(raw_seq, Sequence) or isinstance(raw_seq, (str, bytes, bytearray)):
            raise ValueError(f"{field_label} must be a sequence of strings.")
        out_list: list[str] = []
        for idx, entry in enumerate(raw_seq):
            out_list.append(_require_non_empty_str(entry, f"{field_label}[{idx}]"))
        return out_list

    must_appear = _clean_str_list(_dual_get(config, "must_appear", "mustAppear"), "must_appear")
    shell_notes = _clean_str_list(_dual_get(config, "shell_notes", "shellNotes"), "shell_notes")
    solid_wall_ids = [w["id"] for w in walls if w["id"] not in openings_by_wall]

    return {
        "name": name,
        "units": units,
        "ceiling_height": ceiling_height,
        "winding": winding,
        "area": round(area, 9),
        "bbox": {
            "min_x": min_x,
            "min_y": min_y,
            "max_x": max_x,
            "max_y": max_y,
        },
        "narrow_dim": narrow_dim,
        "long_dim": long_dim,
        "confirmed": confirmed,
        "must_appear": must_appear,
        "shell_notes": shell_notes,
        "walls": walls,
        "openings": openings,
        "features": features,
        "solid_wall_ids": solid_wall_ids,
    }


def project_plan_point_to_svg(
    room_model: Mapping[str, Any],
    point: Any,
    options: Mapping[str, Any] | None = None,
    *,
    scale: Any = _UNSET,
    margin_left: Any = _UNSET,
    margin_top: Any = _UNSET,
) -> dict[str, float]:
    """
    Project a right-handed 2D floor-plan point `[px, py]` (`+X` East, `+Y` North)
    into SVG coordinates, inverting `Y` (`margin_top + (max_y - py) * scale`) so
    `+X` stays right and `+Y` points up on screen without mirroring alcoves.
    """
    if not isinstance(room_model, Mapping) or not isinstance(room_model.get("bbox"), Mapping):
        raise ValueError("room_model must be a compiled spatial room model mapping with 'bbox'.")
    if options is not None and not isinstance(options, Mapping):
        raise ValueError("options must be a mapping or None.")
    opts = options or {}

    bbox = room_model["bbox"]
    min_x = _require_strict_float(_dual_get(bbox, "min_x", "minX"), "room_model.bbox.min_x")
    max_y = _require_strict_float(_dual_get(bbox, "max_y", "maxY"), "room_model.bbox.max_y")
    px, py = _parse_point2d(point, "point")

    raw_scale = scale if scale is not _UNSET else opts.get("scale", 100.0)
    raw_ml = (
        margin_left
        if margin_left is not _UNSET
        else _dual_get(opts, "margin_left", "marginLeft", 80.0)
    )
    raw_mt = (
        margin_top
        if margin_top is not _UNSET
        else _dual_get(opts, "margin_top", "marginTop", 80.0)
    )

    scale_val = _require_strict_float(100.0 if raw_scale is None else raw_scale, "scale")
    if scale_val <= 0.0:
        raise ValueError("scale must be > 0.")
    ml_val = _require_strict_float(80.0 if raw_ml is None else raw_ml, "margin_left")
    mt_val = _require_strict_float(80.0 if raw_mt is None else raw_mt, "margin_top")

    return {
        "x": _clean_zero(ml_val + (px - min_x) * scale_val),
        "y": _clean_zero(mt_val + (max_y - py) * scale_val),
    }


def _point_in_room_polygon(
    px: float,
    py: float,
    walls: Sequence[Mapping[str, Any]],
    boundary_tol: float,
) -> bool:
    for w in walls:
        p0 = w["p0"]
        p1 = w["p1"]
        _, _, dist = _point_to_segment_closest(px, py, p0[0], p0[1], p1[0], p1[1])
        if dist <= boundary_tol:
            return True

    inside = False
    for w in walls:
        x0, y0 = w["p0"]
        x1, y1 = w["p1"]
        if (y0 > py) != (y1 > py):
            x_int = x0 + (py - y0) * (x1 - x0) / (y1 - y0)
            if px < x_int:
                inside = not inside
    return inside


def _obb_overlap_depth(a: Mapping[str, Any], b: Mapping[str, Any]) -> float:
    axes = (a["ux"], a["uy"], b["ux"], b["uy"])
    min_overlap = math.inf
    for ax_x, ax_y in axes:
        a_proj = [c[0] * ax_x + c[1] * ax_y for c in a["corners"]]
        b_proj = [c[0] * ax_x + c[1] * ax_y for c in b["corners"]]
        overlap = min(max(a_proj), max(b_proj)) - max(min(a_proj), min(b_proj))
        if overlap <= 0.0:
            return 0.0
        if overlap < min_overlap:
            min_overlap = overlap
    return min_overlap


def _obb_distance_to_segment(
    obb: Mapping[str, Any],
    p0: tuple[float, float],
    p1: tuple[float, float],
) -> float:
    corners: list[tuple[float, float]] = obb["corners"]
    edges = [(corners[k], corners[(k + 1) % 4]) for k in range(4)]

    # Check if either endpoint lies inside OBB
    cx, cy = obb["center"]
    ux_x, ux_y = obb["ux"]
    uy_x, uy_y = obb["uy"]
    hw, hd = obb["hw"], obb["hd"]
    for pt in (p0, p1):
        dx = pt[0] - cx
        dy = pt[1] - cy
        if abs(dx * ux_x + dy * ux_y) <= hw + 1e-9 and abs(dx * uy_x + dy * uy_y) <= hd + 1e-9:
            return 0.0

    for e0, e1 in edges:
        if _segments_intersect_any(e0, e1, p0, p1):
            return 0.0

    best = math.inf
    for c in corners:
        _, _, d = _point_to_segment_closest(c[0], c[1], p0[0], p0[1], p1[0], p1[1])
        if d < best:
            best = d
    for pt in (p0, p1):
        for e0, e1 in edges:
            _, _, d = _point_to_segment_closest(pt[0], pt[1], e0[0], e0[1], e1[0], e1[1])
            if d < best:
                best = d
    return best


def _clip_polygon_half_plane(
    pts: Sequence[tuple[float, float]],
    eval_fn: Callable[[tuple[float, float]], float],
    eps: float = 1e-9,
) -> list[tuple[float, float]]:
    """Sutherland-Hodgman single half-plane clip keeping `{ P : eval_fn(P) >= -eps }`."""
    n = len(pts)
    if n == 0:
        return []
    out: list[tuple[float, float]] = []
    for i in range(n):
        cur = pts[i]
        nxt = pts[(i + 1) % n]
        v_cur = eval_fn(cur)
        v_nxt = eval_fn(nxt)
        in_cur = v_cur >= -eps
        in_nxt = v_nxt >= -eps
        if in_cur and in_nxt:
            out.append(nxt)
        elif in_cur and not in_nxt:
            denom = v_cur - v_nxt
            t = max(0.0, min(1.0, v_cur / denom if abs(denom) > 1e-18 else 0.0))
            out.append((cur[0] + t * (nxt[0] - cur[0]), cur[1] + t * (nxt[1] - cur[1])))
        elif not in_cur and in_nxt:
            denom = v_cur - v_nxt
            t = max(0.0, min(1.0, v_cur / denom if abs(denom) > 1e-18 else 0.0))
            out.append((cur[0] + t * (nxt[0] - cur[0]), cur[1] + t * (nxt[1] - cur[1])))
            out.append(nxt)
    return out


def audit_spatial_layout_containment(
    room_model: Mapping[str, Any],
    items: Sequence[Mapping[str, Any]],
    options: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """
    Audit 2D/3D furniture & fixture placements against non-convex room polygon
    boundaries (including chimney breasts and alcoves), 3D OBB SAT collisions,
    door/arch opening blockages, and right-handed interior wall elevations.
    """
    if not isinstance(room_model, Mapping) or not isinstance(room_model.get("walls"), Sequence):
        raise ValueError("room_model must be a compiled spatial room model mapping.")
    if not isinstance(items, Sequence) or isinstance(items, (str, bytes, bytearray)):
        raise ValueError("items must be a sequence of item mappings.")
    if options is not None and not isinstance(options, Mapping):
        raise ValueError("options must be a mapping or None.")
    opts = options or {}

    def opt_float(snake: str, camel: str, default: float) -> float:
        raw = _dual_get(opts, snake, camel, default)
        val = _require_strict_float(default if raw is None else raw, snake)
        if val < 0.0:
            raise ValueError(f"{snake} must be >= 0.")
        return val

    min_wall_run = opt_float(
        "min_wall_run", "minWallRun", SPATIAL_GROUNDING_DEFAULTS["min_wall_run"]
    )
    wall_proximity_tol = opt_float(
        "wall_proximity_tol", "wallProximityTol", SPATIAL_GROUNDING_DEFAULTS["wall_proximity_tol"]
    )
    boundary_tol = opt_float(
        "boundary_tol", "boundaryTol", SPATIAL_GROUNDING_DEFAULTS["boundary_tol"]
    )
    collision_tol = opt_float(
        "collision_tol", "collisionTol", SPATIAL_GROUNDING_DEFAULTS["collision_tol"]
    )

    walls: Sequence[Mapping[str, Any]] = room_model["walls"]
    openings: Sequence[Mapping[str, Any]] = room_model.get("openings", ()) or ()

    parsed_items: list[dict[str, Any]] = []
    for idx, raw_item in enumerate(items):
        if not isinstance(raw_item, Mapping):
            raise ValueError(f"items[{idx}] must be a mapping.")
        label = _require_non_empty_str(
            raw_item.get("label", raw_item.get("id", raw_item.get("name"))),
            f"items[{idx}].label",
        )
        x = _require_strict_float(raw_item.get("x"), f"items[{idx}].x")
        y = _require_strict_float(raw_item.get("y"), f"items[{idx}].y")
        w = _require_strict_float(raw_item.get("w", raw_item.get("width")), f"items[{idx}].w")
        d = _require_strict_float(raw_item.get("d", raw_item.get("depth")), f"items[{idx}].d")
        if w <= 0.0 or d <= 0.0:
            raise ValueError(f"Item {label!r} width and depth must be > 0.")

        raw_z = raw_item.get("z", 0.0)
        z = _require_strict_float(0.0 if raw_z is None else raw_z, f"items[{idx}].z")
        if z < 0.0:
            raise ValueError(f"Item {label!r} z must be >= 0 (got {z}).")
        raw_h = raw_item.get("h", raw_item.get("height", 0.75))
        h = _require_strict_float(0.75 if raw_h is None else raw_h, f"items[{idx}].h")
        if h <= 0.0:
            raise ValueError(f"Item {label!r} height must be > 0 (got {h}).")

        raw_rot = _dual_get(raw_item, "rotation_deg", "rotationDeg", 0.0)
        rot_deg = _require_strict_float(0.0 if raw_rot is None else raw_rot, f"items[{idx}].rotation_deg")

        raw_inside = raw_item.get("inside", False)
        inside_flag = False if raw_inside is None else _require_strict_bool(raw_inside, f"items[{idx}].inside")

        raw_overlay = _dual_get(raw_item, "allow_floor_overlay", "allowFloorOverlay", False)
        overlay_flag = (
            False
            if raw_overlay is None
            else _require_strict_bool(raw_overlay, f"items[{idx}].allow_floor_overlay")
        )

        cx = x + w / 2.0
        cy = y + d / 2.0
        rad = math.radians(rot_deg)
        cos_a = math.cos(rad)
        sin_a = math.sin(rad)
        ux = (cos_a, sin_a)
        uy = (-sin_a, cos_a)
        hw = w / 2.0
        hd = d / 2.0
        corners = [
            (cx - hw * ux[0] - hd * uy[0], cy - hw * ux[1] - hd * uy[1]),
            (cx + hw * ux[0] - hd * uy[0], cy + hw * ux[1] - hd * uy[1]),
            (cx + hw * ux[0] + hd * uy[0], cy + hw * ux[1] + hd * uy[1]),
            (cx - hw * ux[0] + hd * uy[0], cy - hw * ux[1] + hd * uy[1]),
        ]

        parsed_items.append(
            {
                "label": label,
                "x": x,
                "y": y,
                "w": w,
                "d": d,
                "z": z,
                "h": h,
                "rotation_deg": rot_deg,
                "inside": inside_flag,
                "allow_floor_overlay": overlay_flag,
                "center": (cx, cy),
                "ux": ux,
                "uy": uy,
                "hw": hw,
                "hd": hd,
                "corners": corners,
            }
        )

    defects: list[dict[str, str]] = []
    wall_attributions: list[dict[str, Any]] = []

    # Pre-group door-like openings per wall
    door_openings_by_wall: dict[str, list[Mapping[str, Any]]] = {}
    for op in openings:
        op_type_l = str(op.get("type", "")).lower()
        if "door" in op_type_l or op_type_l.startswith("arch"):
            door_openings_by_wall.setdefault(op["wall"], []).append(op)

    # 1. Polygon containment + 3. Opening blockage + Wall attribution
    for item in parsed_items:
        corners = item["corners"]
        cx, cy = item["center"]
        edges = [(corners[k], corners[(k + 1) % 4]) for k in range(4)]
        midpoints = [((e0[0] + e1[0]) / 2.0, (e0[1] + e1[1]) / 2.0) for e0, e1 in edges]

        outside_reason: str | None = None
        sample_points = [*corners, *midpoints, (cx, cy)]
        for spx, spy in sample_points:
            if not _point_in_room_polygon(spx, spy, walls, boundary_tol):
                outside_reason = (
                    f'Item "{item["label"]}" extends outside room polygon at ({spx:.3f}, {spy:.3f}).'
                )
                break

        # (a) Thin partition wall slicing through item interior: check boundary_tol-shrunk OBB
        if outside_reason is None and item["w"] > 2.0 * boundary_tol and item["d"] > 2.0 * boundary_tol:
            ux_x, ux_y = item["ux"]
            uy_x, uy_y = item["uy"]
            hw_s = item["hw"] - boundary_tol - 1e-9
            hd_s = item["hd"] - boundary_tol - 1e-9
            if hw_s > 0.0 and hd_s > 0.0:
                shrunk_corners = [
                    (cx - hw_s * ux_x - hd_s * uy_x, cy - hw_s * ux_y - hd_s * uy_y),
                    (cx + hw_s * ux_x - hd_s * uy_x, cy + hw_s * ux_y - hd_s * uy_y),
                    (cx + hw_s * ux_x + hd_s * uy_x, cy + hw_s * ux_y + hd_s * uy_y),
                    (cx - hw_s * ux_x + hd_s * uy_x, cy - hw_s * ux_y + hd_s * uy_y),
                ]
                shrunk_edges = [(shrunk_corners[k], shrunk_corners[(k + 1) % 4]) for k in range(4)]
                for w_seg in walls:
                    wp0 = (float(w_seg["p0"][0]), float(w_seg["p0"][1]))
                    wp1 = (float(w_seg["p1"][0]), float(w_seg["p1"][1]))
                    hit_wall = False
                    for pt in (wp0, wp1):
                        dx = pt[0] - cx
                        dy = pt[1] - cy
                        if abs(dx * ux_x + dy * ux_y) <= hw_s and abs(dx * uy_x + dy * uy_y) <= hd_s:
                            hit_wall = True
                            break
                    if not hit_wall:
                        for se0, se1 in shrunk_edges:
                            if _segments_intersect_any(se0, se1, wp0, wp1):
                                hit_wall = True
                                break
                    if hit_wall:
                        outside_reason = (
                            f'Item "{item["label"]}" interior intersects wall {w_seg["id"]!r}.'
                        )
                        break

        # (b) Item edges bridging across concave notches or collinear wall gaps
        if outside_reason is None:
            for e0, e1 in edges:
                edx = e1[0] - e0[0]
                edy = e1[1] - e0[1]
                edge_len_sq = edx * edx + edy * edy
                edge_len = math.sqrt(edge_len_sq)
                if edge_len <= 1e-9:
                    continue
                t_cuts = [0.0, 1.0]
                dt_tol = (2.0 * boundary_tol) / edge_len
                for w_seg in walls:
                    wp0 = (float(w_seg["p0"][0]), float(w_seg["p0"][1]))
                    wp1 = (float(w_seg["p1"][0]), float(w_seg["p1"][1]))
                    t_hit = _segment_transverse_intersection_t(e0, e1, wp0, wp1)
                    if t_hit is not None:
                        t_cuts.append(t_hit)
                    t_proj = ((wp0[0] - e0[0]) * edx + (wp0[1] - e0[1]) * edy) / edge_len_sq
                    if 0.0 < t_proj < 1.0:
                        t_cuts.append(t_proj)
                    if -1e-6 <= t_proj <= 1.0 + 1e-6:
                        for t_off in (t_proj - dt_tol, t_proj + dt_tol):
                            if 0.0 < t_off < 1.0:
                                t_cuts.append(t_off)
                t_cuts.sort()
                for m_idx in range(len(t_cuts) - 1):
                    t_a = t_cuts[m_idx]
                    t_b = t_cuts[m_idx + 1]
                    seg_span = (t_b - t_a) * edge_len
                    if seg_span <= 1e-6:
                        continue
                    t_mid = 0.5 * (t_a + t_b)
                    mx = e0[0] + t_mid * edx
                    my = e0[1] + t_mid * edy
                    if not _point_in_room_polygon(mx, my, walls, boundary_tol):
                        outside_reason = (
                            f'Item "{item["label"]}" edge bridges outside concave room boundary near ({mx:.3f}, {my:.3f}).'
                        )
                        break
                if outside_reason is not None:
                    break

        if outside_reason is not None:
            defects.append(
                {
                    "code": "OUTSIDE_ROOM_POLYGON",
                    "item": item["label"],
                    "detail": outside_reason,
                }
            )

        # Evaluate wall proximity for OPENING_BLOCKED and wall_attributions
        best_wall_cand: tuple[tuple[float, float], dict[str, Any]] | None = None
        for w_seg in walls:
            w_id = w_seg["id"]
            wp0 = (float(w_seg["p0"][0]), float(w_seg["p0"][1]))
            wp1 = (float(w_seg["p1"][0]), float(w_seg["p1"][1]))
            w_len = float(w_seg["length"])
            tx, ty = float(w_seg["tangent"][0]), float(w_seg["tangent"][1])
            nx, ny = float(w_seg["inward"][0]), float(w_seg["inward"][1])

            seg_dist = _obb_distance_to_segment(item, wp0, wp1)
            if seg_dist > wall_proximity_tol + 1e-9:
                continue

            signed_center = (cx - wp0[0]) * nx + (cy - wp0[1]) * ny
            if signed_center < -boundary_tol:
                continue

            # Clip OBB polygon to near-wall slab { P : abs(signed_inward_dist(P, wall)) <= wall_proximity_tol }
            clipped_pts = _clip_polygon_half_plane(
                corners,
                lambda pt, _wp0=wp0, _nx=nx, _ny=ny: wall_proximity_tol - ((pt[0] - _wp0[0]) * _nx + (pt[1] - _wp0[1]) * _ny),
            )
            clipped_pts = _clip_polygon_half_plane(
                clipped_pts,
                lambda pt, _wp0=wp0, _nx=nx, _ny=ny: ((pt[0] - _wp0[0]) * _nx + (pt[1] - _wp0[1]) * _ny) + wall_proximity_tol,
            )
            if not clipped_pts:
                continue

            u_proj = [(pt[0] - wp0[0]) * tx + (pt[1] - wp0[1]) * ty for pt in clipped_pts]
            u_min = max(0.0, min(u_proj))
            u_max = min(w_len, max(u_proj))
            run = max(0.0, u_max - u_min)

            # 3. OPENING_BLOCKED check against door/doorway/arch spans
            if run > collision_tol and w_id in door_openings_by_wall:
                for op in door_openings_by_wall[w_id]:
                    op_start = float(op["pos"]) - float(op["width"]) / 2.0
                    op_end = float(op["pos"]) + float(op["width"]) / 2.0
                    span_overlap = min(u_max, op_end) - max(u_min, op_start)
                    if (
                        span_overlap > collision_tol
                        and item["z"] < float(op["head"]) - 0.01
                        and item["z"] + item["h"] > float(op["sill"]) + 0.05
                    ):
                        defects.append(
                            {
                                "code": "OPENING_BLOCKED",
                                "item": item["label"],
                                "detail": (
                                    f'Item "{item["label"]}" blocks {op["type"]} "{op["tag"]}" on wall {w_id} '
                                    f"(overlap {span_overlap:.3f}m)."
                                ),
                            }
                        )

            # Reject grazing corner contacts (`run < min_wall_run`)
            if run < min_wall_run - 1e-9:
                continue

            # Right-handed interior elevation offset from an interior observer facing the wall:
            # view_dir = (-nx, -ny), screen_right = (view_dir_y, -view_dir_x) = (-ny, nx)
            screen_right_x = -ny
            screen_right_y = nx
            tangent_dot_right = tx * screen_right_x + ty * screen_right_y
            if tangent_dot_right < 0.0:
                interior_left = max(0.0, w_len - (u_min + run))
            else:
                interior_left = max(0.0, u_min)
            interior_right = interior_left + run

            center_perp = abs(signed_center)
            rank_key = (round(center_perp, 6), -round(run, 6))
            attr_obj = {
                "label": item["label"],
                "wall_id": w_id,
                "wall_u_start": round(_clean_zero(u_min), 6),
                "run": round(_clean_zero(run), 6),
                "interior_left_offset": round(_clean_zero(interior_left), 6),
                "interior_right_offset": round(_clean_zero(interior_right), 6),
                "z": round(_clean_zero(item["z"]), 6),
                "h": round(_clean_zero(item["h"]), 6),
            }
            if best_wall_cand is None or rank_key < best_wall_cand[0]:
                best_wall_cand = (rank_key, attr_obj)

        if best_wall_cand is not None:
            wall_attributions.append(best_wall_cand[1])

    # 2. Pairwise 3D OBB SAT collision checks
    n_items = len(parsed_items)
    for i in range(n_items):
        a = parsed_items[i]
        if a["inside"]:
            continue
        a_is_rug = a["allow_floor_overlay"] and a["h"] <= 0.05
        for j in range(i + 1, n_items):
            b = parsed_items[j]
            if b["inside"]:
                continue
            b_is_rug = b["allow_floor_overlay"] and b["h"] <= 0.05
            if a_is_rug or b_is_rug:
                continue
            z_overlap = min(a["z"] + a["h"], b["z"] + b["h"]) - max(a["z"], b["z"])
            if z_overlap <= collision_tol:
                continue
            xy_overlap = _obb_overlap_depth(a, b)
            if xy_overlap > collision_tol:
                defects.append(
                    {
                        "code": "ITEM_COLLISION",
                        "item": a["label"],
                        "detail": (
                            f'Items "{a["label"]}" and "{b["label"]}" collide '
                            f"(2D overlap {xy_overlap:.3f}m, vertical overlap {z_overlap:.3f}m)."
                        ),
                    }
                )

    return {
        "valid": len(defects) == 0,
        "defects": defects,
        "wall_attributions": wall_attributions,
    }


def compile_spatial_camera_prompt(
    room_model: Mapping[str, Any],
    view_config: Mapping[str, Any],
    options: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """
    Compile a camera-relative architectural grounding prompt with right-handed
    wall classification (`LEFT`, `AHEAD`, `RIGHT`, `BEHIND`), solid-wall clauses,
    tight-vs-generous room scale constraints, and scene contradiction auditing.
    """
    if not isinstance(room_model, Mapping) or not isinstance(room_model.get("walls"), Sequence):
        raise ValueError("room_model must be a compiled spatial room model mapping.")
    if not isinstance(view_config, Mapping):
        raise ValueError("view_config must be a mapping.")
    if options is not None and not isinstance(options, Mapping):
        raise ValueError("options must be a mapping or None.")
    opts = options or {}

    raw_thresh = _dual_get(
        opts,
        "tight_room_threshold",
        "tightRoomThreshold",
        SPATIAL_GROUNDING_DEFAULTS["tight_room_threshold"],
    )
    tight_threshold = _require_strict_float(
        SPATIAL_GROUNDING_DEFAULTS["tight_room_threshold"] if raw_thresh is None else raw_thresh,
        "tight_room_threshold",
    )
    if tight_threshold <= 0.0:
        raise ValueError("tight_room_threshold must be > 0.")

    view_id = _require_non_empty_str(
        view_config.get("id", _dual_get(view_config, "view_id", "viewId")),
        "view_config.id",
    )
    fx, fy = _parse_point2d(view_config.get("from"), "view_config.from")
    lx, ly = _parse_point2d(_dual_get(view_config, "look_at", "lookAt"), "view_config.look_at")

    dx = lx - fx
    dy = ly - fy
    cam_dist = math.hypot(dx, dy)
    if cam_dist <= 1e-6:
        raise ValueError("view_config 'from' and 'look_at' must not be identical.")

    fwd_x = dx / cam_dist
    fwd_y = dy / cam_dist
    # Right-handed screen-right vector for (+X East, +Y North): (fwd_y, -fwd_x)
    right_x = fwd_y
    right_y = -fwd_x

    walls: Sequence[Mapping[str, Any]] = room_model["walls"]
    openings: Sequence[Mapping[str, Any]] = room_model.get("openings", ()) or ()
    features: Sequence[Mapping[str, Any]] = room_model.get("features", ()) or ()
    units = str(room_model.get("units", "m"))
    ceiling_height = _require_strict_float(
        _dual_get(room_model, "ceiling_height", "ceilingHeight", 2.7),
        "room_model.ceiling_height",
    )
    narrow_dim = _require_strict_float(
        _dual_get(room_model, "narrow_dim", "narrowDim"),
        "room_model.narrow_dim",
    )
    long_dim = _require_strict_float(
        _dual_get(room_model, "long_dim", "longDim"),
        "room_model.long_dim",
    )
    solid_wall_ids: list[str] = list(
        _dual_get(room_model, "solid_wall_ids", "solidWallIds", ()) or ()
    )
    must_appear: list[str] = list(
        _dual_get(room_model, "must_appear", "mustAppear", ()) or ()
    )
    shell_notes: list[str] = list(
        _dual_get(room_model, "shell_notes", "shellNotes", ()) or ()
    )

    sides: dict[str, list[str]] = {"LEFT": [], "AHEAD": [], "RIGHT": [], "BEHIND": []}
    wall_side_map: dict[str, str] = {}

    for w in walls:
        w_id = str(w["id"])
        x0, y0 = float(w["p0"][0]), float(w["p0"][1])
        x1, y1 = float(w["p1"][0]), float(w["p1"][1])
        mx, my = 0.5 * (x0 + x1), 0.5 * (y0 + y1)

        f0 = (x0 - fx) * fwd_x + (y0 - fy) * fwd_y
        f1 = (x1 - fx) * fwd_x + (y1 - fy) * fwd_y
        fm = (mx - fx) * fwd_x + (my - fy) * fwd_y

        if max(f0, f1, fm) <= 0.05:
            bucket = "BEHIND"
        else:
            if f0 >= 0.0 and f1 >= 0.0:
                vx0, vy0, vx1, vy1 = x0, y0, x1, y1
            elif f0 >= 0.0 and f1 < 0.0:
                t_clip = f0 / (f0 - f1)
                vx0, vy0 = x0, y0
                vx1, vy1 = x0 + t_clip * (x1 - x0), y0 + t_clip * (y1 - y0)
            else:
                t_clip = f0 / (f0 - f1)
                vx0, vy0 = x0 + t_clip * (x1 - x0), y0 + t_clip * (y1 - y0)
                vx1, vy1 = x1, y1

            if math.hypot(vx1 - vx0, vy1 - vy0) <= 0.05:
                bucket = "BEHIND"
            else:
                vr0 = (vx0 - fx) * right_x + (vy0 - fy) * right_y
                vr1 = (vx1 - fx) * right_x + (vy1 - fy) * right_y
                vmx = 0.5 * (vx0 + vx1)
                vmy = 0.5 * (vy0 + vy1)
                vrm_f = (vmx - fx) * fwd_x + (vmy - fy) * fwd_y
                vrm_r = (vmx - fx) * right_x + (vmy - fy) * right_y
                if (
                    (vr0 <= 0.05 and vr1 >= -0.05)
                    or (vr1 <= 0.05 and vr0 >= -0.05)
                    or abs(vrm_r) <= vrm_f * 0.55
                ):
                    bucket = "AHEAD"
                elif vrm_r < 0.0:
                    bucket = "LEFT"
                else:
                    bucket = "RIGHT"

        sides[bucket].append(w_id)
        wall_side_map[w_id] = bucket

    visible_window_tags: list[str] = []
    behind_window_tags: list[str] = []
    openings_by_wall: dict[str, list[str]] = {}
    for op in openings:
        w_id = str(op["wall"])
        op_type = str(op["type"])
        tag = str(op["tag"])
        openings_by_wall.setdefault(w_id, []).append(f"{tag} ({op_type}, {op['width']:.2f}{units})")
        if "window" in op_type.lower():
            if wall_side_map.get(w_id) in ("LEFT", "AHEAD", "RIGHT"):
                visible_window_tags.append(tag)
            else:
                behind_window_tags.append(tag)

    features_by_wall: dict[str, list[str]] = {}
    for ft in features:
        w_id = str(ft["wall"])
        features_by_wall.setdefault(w_id, []).append(f"{ft['tag']} ({ft['kind']})")

    wall_lines: list[str] = []
    wall_name_by_id: dict[str, str] = {}
    for w in walls:
        w_id = str(w["id"])
        w_name = str(w.get("name") or w_id)
        wall_name_by_id[w_id] = w_name
        ops_desc = ", ".join(openings_by_wall.get(w_id, ())) or "solid (no openings)"
        fts_desc = f"; features: {', '.join(features_by_wall[w_id])}" if w_id in features_by_wall else ""
        wall_lines.append(f"- {w_id} ({w_name}, {float(w['length']):.2f}{units}): {ops_desc}{fts_desc}")

    notes_suffix = f"\nShell notes: {'; '.join(shell_notes)}" if shell_notes else ""
    shell_block = (
        f"ROOM SHELL ({room_model.get('name', 'Room')}): {narrow_dim:.2f}{units} x {long_dim:.2f}{units} "
        f"footprint, ceiling height {ceiling_height:.2f}{units}, area {float(room_model.get('area', 0.0)):.2f} sq {units}.\n"
        + "\n".join(wall_lines)
        + notes_suffix
    )

    if solid_wall_ids:
        solid_labels = ", ".join(f"{wid} ({wall_name_by_id.get(wid, wid)})" for wid in solid_wall_ids)
        no_vis_win_note = (
            " NO windows are visible in this camera view; do NOT invent windows or natural window light in frame."
            if not visible_window_tags
            else ""
        )
        solid_clause = (
            f"SOLID WALL INVARIANT: {solid_labels} are solid masonry/partition walls with NO windows, "
            f"NO doors, and NO openings.{no_vis_win_note}"
        )
    else:
        solid_clause = (
            "OPENING INVARIANT: Render only declared openings at their exact wall positions; do NOT add extra windows or doors."
        )

    is_tight_room = 0.0 < narrow_dim <= tight_threshold
    if is_tight_room:
        scale_block = (
            f"TIGHT ROOM SCALE GUARD: Compact room ({narrow_dim:.2f}{units} narrow span <= {tight_threshold:.2f}{units} threshold, "
            f"{ceiling_height:.2f}{units} ceiling). Preserve intimate, true-to-scale clearances; do NOT use ultra-wide lens "
            "distortion or exaggerate floor expanse."
        )
    else:
        scale_block = (
            f"GENEROUS ROOM SCALE: Proportionate room ({narrow_dim:.2f}{units} x {long_dim:.2f}{units}, "
            f"{ceiling_height:.2f}{units} ceiling). Maintain natural architectural perspective and accurate furniture proportions."
        )

    camera_spec_raw = view_config.get("camera")
    if camera_spec_raw is not None and not isinstance(camera_spec_raw, str):
        raise ValueError("view_config.camera must be a string if provided.")
    camera_label = f" ({camera_spec_raw.strip()})" if isinstance(camera_spec_raw, str) and camera_spec_raw.strip() else ""

    vis_win_desc = ", ".join(visible_window_tags) if visible_window_tags else "NONE"
    orientation_block = (
        f"CAMERA ORIENTATION [{view_id}]{camera_label}: Observer at ({fx:.2f}, {fy:.2f}) looking toward ({lx:.2f}, {ly:.2f}).\n"
        f"- AHEAD: {', '.join(sides['AHEAD']) or 'none'}\n"
        f"- LEFT: {', '.join(sides['LEFT']) or 'none'}\n"
        f"- RIGHT: {', '.join(sides['RIGHT']) or 'none'}\n"
        f"- BEHIND (out of frame): {', '.join(sides['BEHIND']) or 'none'}\n"
        f"- Visible windows in frame: {vis_win_desc}"
    )

    must_appear_block = (
        f"MUST APPEAR IN ROOM: {', '.join(must_appear)}." if must_appear else ""
    )

    raw_scene = view_config.get("scene", "")
    if raw_scene is not None and not isinstance(raw_scene, str):
        raise ValueError("view_config.scene must be a string if provided.")
    scene_text = (raw_scene or "").strip()

    scene_conflicts: list[dict[str, str]] = []
    if scene_text:
        denies_windows = re.search(
            r"\b(?:no\s+windows?|windowless|without\s+(?:any\s+)?windows?|zero\s+windows?)\b",
            scene_text,
            re.IGNORECASE,
        ) is not None

        if not visible_window_tags:
            if not denies_windows:
                mentions_window = False
                for m in re.finditer(r"\bwindows?\b", scene_text, re.IGNORECASE):
                    prefix = scene_text[max(0, m.start() - 28) : m.start()].lower()
                    if not re.search(r"\b(?:no|without|zero|lack|lacks|lacking|absent|behind)\s+(?:\w+\s+){0,2}$", prefix):
                        mentions_window = True
                        break
                daylight_stream = re.search(
                    r"\b(?:sunlight|daylight|morning\s+light|afternoon\s+sun)\s+(?:streaming|pouring|filtering|flooding|coming|through)\b",
                    scene_text,
                    re.IGNORECASE,
                ) is not None
                if mentions_window or daylight_stream:
                    scene_conflicts.append(
                        {
                            "code": "PHANTOM_VISIBLE_WINDOW",
                            "message": (
                                f"View {view_id!r} has zero visible windows (visible_window_tags=[]), "
                                "but scene text describes a visible window or direct window daylight."
                            ),
                        }
                    )
            for btag in behind_window_tags:
                if re.search(rf"\b{re.escape(btag)}\b", scene_text):
                    scene_conflicts.append(
                        {
                            "code": "BEHIND_WINDOW_REFERENCED",
                            "message": (
                                f"Window {btag!r} lies BEHIND the camera in view {view_id!r} and cannot appear in frame."
                            ),
                        }
                    )
        else:
            if denies_windows:
                scene_conflicts.append(
                    {
                        "code": "VISIBLE_WINDOW_DENIED",
                        "message": (
                            f"View {view_id!r} has visible window(s) {visible_window_tags}, "
                            "but scene text claims no windows are present."
                        ),
                    }
                )

    prompt_parts = [shell_block, solid_clause, scale_block, orientation_block]
    if must_appear_block:
        prompt_parts.append(must_appear_block)
    if scene_text:
        prompt_parts.append(f"SCENE DIRECTION: {scene_text}")

    return {
        "view_id": view_id,
        "prompt": "\n\n".join(prompt_parts),
        "shell_block": shell_block,
        "solid_clause": solid_clause,
        "scale_block": scale_block,
        "orientation_block": orientation_block,
        "must_appear_block": must_appear_block,
        "sides": sides,
        "visible_window_tags": visible_window_tags,
        "is_tight_room": is_tight_room,
        "scene_conflicts": scene_conflicts,
    }


# ---------------------------------------------------------------------------
# Pattern 2: Structural k-of-N Axes Diversity Matrix Gate
# ---------------------------------------------------------------------------

def _normalize_axis_text(raw: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", raw.lower()).strip()


def _tokenize_axis_text(raw: str) -> set[str]:
    return {tok for tok in re.findall(r"[a-z0-9]+", raw.lower()) if len(tok) >= 2}


def _axis_entries_are_same(val_a: str, val_b: str, similarity_threshold: float) -> bool:
    norm_a = _normalize_axis_text(val_a)
    norm_b = _normalize_axis_text(val_b)
    if norm_a == norm_b:
        return True
    toks_a = _tokenize_axis_text(val_a)
    toks_b = _tokenize_axis_text(val_b)
    if toks_a and toks_b:
        union_len = len(toks_a | toks_b)
        if union_len > 0:
            jaccard = len(toks_a & toks_b) / union_len
            if jaccard >= similarity_threshold - 1e-12:
                return True
    return False


def evaluate_structural_axes_diversity(
    candidates: Sequence[Mapping[str, Any]],
    options: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """
    Evaluate pairwise structural diversity across design candidates over N structural
    axes (default 7, requiring >= ceil(N/2) = 4 differing axes), using lexical Jaccard
    similarity to catch reworded colourway near-duplicates.
    """
    if not isinstance(candidates, Sequence) or isinstance(candidates, (str, bytes, bytearray)):
        raise ValueError("candidates must be a sequence of candidate mappings.")
    if options is not None and not isinstance(options, Mapping):
        raise ValueError("options must be a mapping or None.")
    opts = options or {}

    raw_axes = opts.get("axes", DEFAULT_STRUCTURAL_DESIGN_AXES)
    if not isinstance(raw_axes, Sequence) or isinstance(raw_axes, (str, bytes, bytearray)):
        raise ValueError("options.axes must be a non-empty sequence of axis names.")
    axes: list[str] = []
    seen_axes: set[str] = set()
    for idx, ax in enumerate(raw_axes):
        clean_ax = _require_non_empty_str(ax, f"axes[{idx}]")
        if clean_ax not in seen_axes:
            seen_axes.add(clean_ax)
            axes.append(clean_ax)
    if not axes:
        raise ValueError("options.axes must contain at least 1 axis.")

    default_min_diff = math.ceil(len(axes) / 2.0)
    raw_min_diff = _dual_get(opts, "min_differing_axes", "minDifferingAxes", default_min_diff)
    min_differing_axes = _require_strict_int(
        default_min_diff if raw_min_diff is None else raw_min_diff,
        "min_differing_axes",
    )
    if min_differing_axes < 1 or min_differing_axes > len(axes):
        raise ValueError(
            f"min_differing_axes must be between 1 and {len(axes)} (got {min_differing_axes})."
        )

    raw_sim = _dual_get(opts, "similarity_threshold", "similarityThreshold", 0.72)
    similarity_threshold = _require_strict_float(0.72 if raw_sim is None else raw_sim, "similarity_threshold")
    if similarity_threshold <= 0.0 or similarity_threshold > 1.0:
        raise ValueError("similarity_threshold must be in (0, 1].")

    raw_req_tiers = _dual_get(opts, "required_budget_tiers", "requiredBudgetTiers", ())
    if raw_req_tiers is None:
        raw_req_tiers = ()
    if not isinstance(raw_req_tiers, Sequence) or isinstance(raw_req_tiers, (str, bytes, bytearray)):
        raise ValueError("required_budget_tiers must be a sequence of strings.")
    required_tiers = [
        _require_non_empty_str(t, f"required_budget_tiers[{idx}]")
        for idx, t in enumerate(raw_req_tiers)
    ]

    parsed_candidates: list[dict[str, Any]] = []
    missing_axes: list[dict[str, str]] = []
    present_tiers_lower: set[str] = set()
    seen_ids: set[str] = set()

    for idx, cand in enumerate(candidates):
        if not isinstance(cand, Mapping):
            raise ValueError(f"candidates[{idx}] must be a mapping.")
        cand_id = _require_non_empty_str(cand.get("id"), f"candidates[{idx}].id")
        if cand_id in seen_ids:
            raise ValueError(f"Duplicate candidate id {cand_id!r}.")
        seen_ids.add(cand_id)

        raw_bt = _dual_get(cand, "budget_tier", "budgetTier")
        if raw_bt is not None:
            bt_str = _require_non_empty_str(raw_bt, f"candidates[{idx}].budget_tier")
            present_tiers_lower.add(bt_str.lower())

        raw_cand_axes = cand.get("axes")
        if raw_cand_axes is not None and not isinstance(raw_cand_axes, Mapping):
            raise ValueError(f"candidates[{idx}].axes must be a mapping.")
        cand_axes_map: Mapping[str, Any] = raw_cand_axes or {}

        norm_axes: dict[str, str | None] = {}
        for ax in axes:
            val = cand_axes_map.get(ax)
            if val is None:
                missing_axes.append({"id": cand_id, "axis": ax})
                norm_axes[ax] = None
            elif isinstance(val, bool) or not isinstance(val, str):
                raise ValueError(f"Candidate {cand_id!r} axis {ax!r} must be a string (got {val!r}).")
            elif not val.strip():
                missing_axes.append({"id": cand_id, "axis": ax})
                norm_axes[ax] = None
            else:
                norm_axes[ax] = val.strip()

        parsed_candidates.append({"id": cand_id, "axes": norm_axes})

    pair_results: list[dict[str, Any]] = []
    near_duplicates: list[dict[str, Any]] = []
    n_cands = len(parsed_candidates)

    for i in range(n_cands):
        ca = parsed_candidates[i]
        for j in range(i + 1, n_cands):
            cb = parsed_candidates[j]
            differing: list[str] = []
            shared: list[str] = []
            for ax in axes:
                va = ca["axes"][ax]
                vb = cb["axes"][ax]
                # Missing/blank axes NEVER count as valid differentiation!
                if va is None or vb is None:
                    continue
                if _axis_entries_are_same(va, vb, similarity_threshold):
                    shared.append(ax)
                else:
                    differing.append(ax)

            diff_count = len(differing)
            distinct = diff_count >= min_differing_axes
            pair_results.append(
                {
                    "a": ca["id"],
                    "b": cb["id"],
                    "differing_axes": differing,
                    "shared_axes": shared,
                    "diff_count": diff_count,
                    "distinct": distinct,
                }
            )
            if not distinct:
                near_duplicates.append(
                    {
                        "a": ca["id"],
                        "b": cb["id"],
                        "diff_count": diff_count,
                        "shared_axes": shared,
                    }
                )

    missing_budget_tiers = [t for t in required_tiers if t.lower() not in present_tiers_lower]
    valid = (
        n_cands > 0
        and len(near_duplicates) == 0
        and len(missing_axes) == 0
        and len(missing_budget_tiers) == 0
    )

    if valid:
        summary = (
            f"PASS: {n_cands} candidate(s) satisfy >= {min_differing_axes}/{len(axes)} structural axis diversity."
        )
    else:
        issues: list[str] = []
        if n_cands == 0:
            issues.append("0 candidates provided")
        if near_duplicates:
            pairs_str = ", ".join(f"{d['a']}~{d['b']} ({d['diff_count']}/{min_differing_axes})" for d in near_duplicates)
            issues.append(f"near-duplicate pair(s): {pairs_str}")
        if missing_axes:
            issues.append(f"{len(missing_axes)} missing axis value(s)")
        if missing_budget_tiers:
            issues.append(f"missing budget tier(s): {', '.join(missing_budget_tiers)}")
        summary = f"FAIL: {'; '.join(issues)}."

    return {
        "valid": valid,
        "axes": axes,
        "min_differing_axes": min_differing_axes,
        "candidate_count": n_cands,
        "pair_results": pair_results,
        "near_duplicates": near_duplicates,
        "missing_axes": missing_axes,
        "missing_budget_tiers": missing_budget_tiers,
        "summary": summary,
    }


# ---------------------------------------------------------------------------
# Pattern 3: Pilot-First & Spend-Ceiling Batch Render Gate + Dry-Run Preflight
# ---------------------------------------------------------------------------

_DIR_TEMPLATE_TOKENS: tuple[str, ...] = ("{dir}", "{direction}", "{direction_id}", "{id}")


def _with_png(ref: str) -> str:
    base = os.path.basename(ref)
    _, ext = os.path.splitext(base)
    return ref if ext else f"{ref}.png"


def _resolve_direction_template(raw_ref: str, target_id: str) -> str:
    return (
        raw_ref.replace("{dir}", target_id)
        .replace("{direction}", target_id)
        .replace("{direction_id}", target_id)
        .replace("{id}", target_id)
    )


def _resolve_primary_drawing_candidates(raw_ref: str, direction_id: str) -> list[str]:
    candidates: list[str] = []
    has_template = any(tok in raw_ref for tok in _DIR_TEMPLATE_TOKENS)
    if has_template:
        templated = _resolve_direction_template(raw_ref, direction_id)
        for cand in (templated, _with_png(templated)):
            if cand not in candidates:
                candidates.append(cand)
    else:
        stem = raw_ref[:-4] if raw_ref.lower().endswith(".png") else raw_ref
        for cand in (f"{direction_id}-{stem}.png", _with_png(raw_ref), raw_ref):
            if cand not in candidates:
                candidates.append(cand)
    return candidates


def _find_shell_fallback_drawing(
    raw_ref: str,
    primary_candidates: Sequence[str],
    direction_id: str,
    available_drawings: set[str],
) -> str | None:
    primary_set = set(primary_candidates)
    candidates: list[str] = []

    def add_cand(c: str) -> None:
        if c not in primary_set and c not in candidates:
            candidates.append(c)

    has_template = any(tok in raw_ref for tok in _DIR_TEMPLATE_TOKENS)
    if has_template:
        for shell_tok in ("_shell", "shell"):
            t_ref = _resolve_direction_template(raw_ref, shell_tok)
            add_cand(t_ref)
            add_cand(_with_png(t_ref))

    stem = raw_ref[:-4] if raw_ref.lower().endswith(".png") else raw_ref
    for sep in ("-", "_", "/"):
        pref = f"{direction_id}{sep}"
        if raw_ref.startswith(pref):
            tail = raw_ref[len(pref) :]
            add_cand(_with_png(f"_shell{sep}{tail}"))
            add_cand(f"_shell{sep}{tail}")
            add_cand(_with_png(f"shell{sep}{tail}"))
            add_cand(f"shell{sep}{tail}")

    add_cand(f"_shell-{stem}.png")
    add_cand(f"shell-{stem}.png")
    add_cand(_with_png(f"_shell-{raw_ref}"))
    add_cand(_with_png(f"shell-{raw_ref}"))

    for cand in candidates:
        if cand in available_drawings:
            return cand
    return None


def _parse_optional_dry_run_point2d(val: Any, label: str) -> tuple[float, float] | None:
    if val is None:
        return None
    if isinstance(val, Mapping):
        return _parse_point2d(val, label)
    if isinstance(val, Sequence) and not isinstance(val, (str, bytes, bytearray)):
        coords = [_clean_zero(_require_strict_float(elem, f"{label}[{i}]")) for i, elem in enumerate(val)]
        if len(coords) == 0:
            return None
        if len(coords) != 2:
            raise ValueError(f"{label} must be a 2D [x, y] coordinate pair (got {val!r}).")
        return (coords[0], coords[1])
    raise ValueError(f"{label} must be a 2D [x, y] coordinate pair (got {val!r}).")


def validate_render_batch_dry_run(spec: Mapping[str, Any]) -> dict[str, Any]:
    """
    Zero-I/O preflight validator for batch architectural renders: verifies cameras,
    orientation vectors, reference drawings (with shell fallback warnings), reference
    photos, confirmed dimensions, free-window quota pauses, and paid spend ceilings.
    """
    if not isinstance(spec, Mapping):
        raise ValueError("validate_render_batch_dry_run spec must be a mapping.")

    raw_directions = spec.get("directions")
    raw_views = spec.get("views")
    if not isinstance(raw_directions, Sequence) or isinstance(raw_directions, (str, bytes, bytearray)):
        raise ValueError("spec.directions must be a sequence.")
    if not isinstance(raw_views, Sequence) or isinstance(raw_views, (str, bytes, bytearray)):
        raise ValueError("spec.views must be a sequence.")

    raw_avail_drawings = _dual_get(spec, "available_drawings", "availableDrawings", ())
    if raw_avail_drawings is None:
        raw_avail_drawings = ()
    if not isinstance(raw_avail_drawings, Sequence) or isinstance(raw_avail_drawings, (str, bytes, bytearray)):
        raise ValueError("available_drawings must be a sequence of strings.")
    available_drawings = {
        _require_non_empty_str(d, f"available_drawings[{idx}]")
        for idx, d in enumerate(raw_avail_drawings)
    }

    raw_avail_photos = _dual_get(spec, "available_photos", "availablePhotos", ())
    if raw_avail_photos is None:
        raw_avail_photos = ()
    if not isinstance(raw_avail_photos, Sequence) or isinstance(raw_avail_photos, (str, bytes, bytearray)):
        raise ValueError("available_photos must be a sequence of strings.")
    available_photos = {
        _require_non_empty_str(p, f"available_photos[{idx}]")
        for idx, p in enumerate(raw_avail_photos)
    }

    raw_confirmed = _dual_get(spec, "room_confirmed", "roomConfirmed", False)
    room_confirmed = False if raw_confirmed is None else _require_strict_bool(raw_confirmed, "room_confirmed")

    raw_backend = spec.get("backend", "local")
    backend = "local" if raw_backend is None else _require_non_empty_str(raw_backend, "backend")

    raw_free_ids = _dual_get(spec, "free_backend_ids", "freeBackendIds", ("local", "codex"))
    if raw_free_ids is None:
        raw_free_ids = ("local", "codex")
    if not isinstance(raw_free_ids, Sequence) or isinstance(raw_free_ids, (str, bytes, bytearray)):
        raise ValueError("free_backend_ids must be a sequence of strings.")
    free_backend_ids = {
        _require_non_empty_str(fid, f"free_backend_ids[{idx}]")
        for idx, fid in enumerate(raw_free_ids)
    }

    raw_quota = _dual_get(spec, "free_quota_per_window", "freeQuotaPerWindow", 45)
    free_quota_per_window = _require_strict_int(
        45 if raw_quota is None else raw_quota,
        "free_quota_per_window",
    )
    if free_quota_per_window <= 0:
        raise ValueError("free_quota_per_window must be > 0.")

    raw_paid_rate = _dual_get(spec, "paid_usd_per_image", "paidUsdPerImage", 0.183)
    paid_usd_per_image = _require_strict_float(
        0.183 if raw_paid_rate is None else raw_paid_rate,
        "paid_usd_per_image",
    )
    if paid_usd_per_image < 0.0:
        raise ValueError("paid_usd_per_image must be >= 0.")

    raw_max_spend = _dual_get(spec, "max_spend_usd", "maxSpendUsd", None)
    max_spend_usd = (
        None
        if raw_max_spend is None
        else _require_strict_float(raw_max_spend, "max_spend_usd")
    )
    if max_spend_usd is not None and max_spend_usd < 0.0:
        raise ValueError("max_spend_usd must be >= 0 or None.")

    raw_spent = _dual_get(spec, "spent_usd", "spentUsd", 0.0)
    spent_usd = _require_strict_float(0.0 if raw_spent is None else raw_spent, "spent_usd")
    if spent_usd < 0.0:
        raise ValueError("spent_usd must be >= 0.")

    parsed_directions: list[dict[str, Any]] = []
    for idx, d_raw in enumerate(raw_directions):
        if not isinstance(d_raw, Mapping):
            raise ValueError(f"directions[{idx}] must be a mapping.")
        d_id = _require_non_empty_str(d_raw.get("id"), f"directions[{idx}].id")
        parsed_directions.append({"id": d_id, "raw": d_raw})

    parsed_views: list[dict[str, Any]] = []
    for idx, v_raw in enumerate(raw_views):
        if not isinstance(v_raw, Mapping):
            raise ValueError(f"views[{idx}] must be a mapping.")
        v_id = _require_non_empty_str(v_raw.get("id"), f"views[{idx}].id")
        cam_raw = v_raw.get("camera")
        if cam_raw is not None and (isinstance(cam_raw, bool) or not isinstance(cam_raw, str)):
            raise ValueError(f"views[{idx}].camera must be a string or None.")

        from_raw = v_raw.get("from")
        look_raw = _dual_get(v_raw, "look_at", "lookAt")
        pt_from = _parse_optional_dry_run_point2d(from_raw, f"views[{idx}].from")
        pt_look = _parse_optional_dry_run_point2d(look_raw, f"views[{idx}].look_at")
        has_valid_vectors = (
            pt_from is not None
            and pt_look is not None
            and math.hypot(pt_look[0] - pt_from[0], pt_look[1] - pt_from[1]) > 1e-6
        )

        drawings_raw = v_raw.get("drawings", ()) or ()
        if not isinstance(drawings_raw, Sequence) or isinstance(drawings_raw, (str, bytes, bytearray)):
            raise ValueError(f"views[{idx}].drawings must be a sequence of strings.")
        drawings_list = [
            _require_non_empty_str(dr, f"views[{idx}].drawings[{k}]")
            for k, dr in enumerate(drawings_raw)
        ]

        photos_raw = v_raw.get("photos", ()) or ()
        if not isinstance(photos_raw, Sequence) or isinstance(photos_raw, (str, bytes, bytearray)):
            raise ValueError(f"views[{idx}].photos must be a sequence of strings.")
        photos_list = [
            _require_non_empty_str(ph, f"views[{idx}].photos[{k}]")
            for k, ph in enumerate(photos_raw)
        ]

        parsed_views.append(
            {
                "id": v_id,
                "camera": cam_raw.strip() if isinstance(cam_raw, str) else "",
                "has_valid_vectors": has_valid_vectors,
                "drawings": drawings_list,
                "photos": photos_list,
            }
        )

    view_reports: list[dict[str, Any]] = []
    ready_views = 0
    error_count = 0
    warning_count = 0

    for d_item in parsed_directions:
        d_id = d_item["id"]
        for v_item in parsed_views:
            v_id = v_item["id"]
            errors: list[dict[str, str]] = []
            warnings: list[dict[str, str]] = []
            resolved_refs: list[str] = []

            if not v_item["camera"]:
                errors.append(
                    {
                        "code": BATCH_RENDER_GATE_CODES["MISSING_VIEW_CAMERA"],
                        "message": f"View {v_id!r} is missing a non-empty camera specification.",
                    }
                )

            if not v_item["has_valid_vectors"]:
                errors.append(
                    {
                        "code": BATCH_RENDER_GATE_CODES["MISSING_ORIENTATION_VECTORS"],
                        "message": f"View {v_id!r} requires distinct finite 'from' and 'look_at' 2D vectors.",
                    }
                )

            for raw_dr in v_item["drawings"]:
                primary_cands = _resolve_primary_drawing_candidates(raw_dr, d_id)
                matched_dr = next((c for c in primary_cands if c in available_drawings), None)
                if matched_dr is not None:
                    resolved_refs.append(matched_dr)
                else:
                    expected_dr = primary_cands[0]
                    fallback_dr = _find_shell_fallback_drawing(
                        raw_dr, primary_cands, d_id, available_drawings
                    )
                    if fallback_dr is not None:
                        resolved_refs.append(fallback_dr)
                        warnings.append(
                            {
                                "code": BATCH_RENDER_GATE_CODES["SHELL_DRAWING_FALLBACK"],
                                "message": (
                                    f"Direction {d_id!r} view {v_id!r} missing {expected_dr!r}; "
                                    f"falling back to shell drawing {fallback_dr!r}."
                                ),
                            }
                        )
                    else:
                        errors.append(
                            {
                                "code": BATCH_RENDER_GATE_CODES["MISSING_REFERENCE_DRAWING"],
                                "message": (
                                    f"Direction {d_id!r} view {v_id!r} missing required drawing {expected_dr!r}."
                                ),
                            }
                        )

            for raw_ph in v_item["photos"]:
                resolved_ph = _resolve_direction_template(raw_ph, d_id)
                if resolved_ph in available_photos:
                    resolved_refs.append(resolved_ph)
                else:
                    errors.append(
                        {
                            "code": BATCH_RENDER_GATE_CODES["MISSING_REFERENCE_PHOTO"],
                            "message": (
                                f"Direction {d_id!r} view {v_id!r} missing required reference photo {resolved_ph!r}."
                            ),
                        }
                    )

            if not room_confirmed:
                warnings.append(
                    {
                        "code": BATCH_RENDER_GATE_CODES["UNCONFIRMED_DIMENSIONS"],
                        "message": "Room dimensions are unconfirmed (confirmed=False).",
                    }
                )

            is_ready = len(errors) == 0
            if is_ready:
                ready_views += 1
            error_count += len(errors)
            warning_count += len(warnings)

            view_reports.append(
                {
                    "direction_id": d_id,
                    "view_id": v_id,
                    "ready": is_ready,
                    "errors": errors,
                    "warnings": warnings,
                    "resolved_refs": resolved_refs,
                }
            )

    total_views = len(view_reports)
    is_free = backend in free_backend_ids
    total_images = total_views
    if is_free:
        windows_needed = math.ceil(total_images / free_quota_per_window) if total_images > 0 else 0
        quota_pauses = max(0, windows_needed - 1)
        estimated_cost_usd = round(0.0, 6)
    else:
        windows_needed = 1 if total_images > 0 else 0
        quota_pauses = 0
        estimated_cost_usd = round(_clean_zero(total_images * paid_usd_per_image), 6)

    exceeds_ceiling = (
        max_spend_usd is not None
        and (spent_usd + estimated_cost_usd) > max_spend_usd + 1e-9
    )

    valid = total_views > 0 and error_count == 0 and not exceeds_ceiling
    return {
        "valid": valid,
        "total_views": total_views,
        "ready_views": ready_views,
        "error_count": error_count,
        "warning_count": warning_count,
        "view_reports": view_reports,
        "forecast": {
            "backend": backend,
            "is_free": is_free,
            "total_images": total_images,
            "windows_needed": windows_needed,
            "quota_pauses": quota_pauses,
            "estimated_cost_usd": estimated_cost_usd,
            "exceeds_ceiling": exceeds_ceiling,
        },
    }


class PilotSpendBatchGate:
    """
    Stateful batch render gate enforcing room-model sign-off, pilot-first direction
    gating, explicit paid-spend authorization, hard USD spend ceilings, and a
    consecutive-failure circuit breaker.
    """

    def __init__(self, options: Mapping[str, Any] | None = None) -> None:
        if options is not None and not isinstance(options, Mapping):
            raise ValueError("PilotSpendBatchGate options must be a mapping or None.")
        opts = options or {}

        raw_default = _dual_get(opts, "default_backend", "defaultBackend", "local")
        self._default_backend = (
            "local"
            if raw_default is None
            else _require_non_empty_str(raw_default, "default_backend")
        )

        raw_fb = _dual_get(opts, "fallback_backend", "fallbackBackend", None)
        if raw_fb is None or (isinstance(raw_fb, str) and not raw_fb.strip()):
            self._fallback_backend: str | None = None
        else:
            self._fallback_backend = _require_non_empty_str(raw_fb, "fallback_backend")

        raw_free = _dual_get(opts, "free_backends", "freeBackends", ("local", "codex"))
        if raw_free is None:
            raw_free = ("local", "codex")
        if not isinstance(raw_free, Sequence) or isinstance(raw_free, (str, bytes, bytearray)):
            raise ValueError("free_backends must be a sequence of strings.")
        self._free_backends: tuple[str, ...] = tuple(
            _require_non_empty_str(b, f"free_backends[{idx}]")
            for idx, b in enumerate(raw_free)
        )
        self._free_backend_set: frozenset[str] = frozenset(self._free_backends)

        raw_max_spend = _dual_get(opts, "max_spend_usd", "maxSpendUsd", None)
        self._max_spend_usd: float | None = (
            None
            if raw_max_spend is None
            else _require_strict_float(raw_max_spend, "max_spend_usd")
        )
        if self._max_spend_usd is not None and self._max_spend_usd < 0.0:
            raise ValueError("max_spend_usd must be >= 0 or None.")

        raw_init_spent = _dual_get(opts, "initial_spent_usd", "initialSpentUsd", 0.0)
        self._spent_usd: float = round(
            _require_strict_float(0.0 if raw_init_spent is None else raw_init_spent, "initial_spent_usd"),
            6,
        )
        if self._spent_usd < 0.0:
            raise ValueError("initial_spent_usd must be >= 0.")

        raw_max_fail = _dual_get(opts, "max_consecutive_failures", "maxConsecutiveFailures", 3)
        self._max_consecutive_failures: int = _require_strict_int(
            3 if raw_max_fail is None else raw_max_fail,
            "max_consecutive_failures",
        )
        if self._max_consecutive_failures <= 0:
            raise ValueError("max_consecutive_failures must be >= 1.")

        raw_pilot_id = _dual_get(opts, "pilot_direction_id", "pilotDirectionId", None)
        if raw_pilot_id is None or (isinstance(raw_pilot_id, str) and not raw_pilot_id.strip()):
            self._pilot_direction_id: str | None = None
        else:
            self._pilot_direction_id = _require_non_empty_str(raw_pilot_id, "pilot_direction_id")

        self._consecutive_failures: int = 0
        self._approvals: dict[str, dict[str, Any]] = {}
        self._ledger: list[dict[str, Any]] = []
        self._audit_log: list[dict[str, Any]] = []

        raw_approvals = _dual_get(opts, "initial_approvals", "initialApprovals", None)
        if raw_approvals is not None:
            if not isinstance(raw_approvals, Mapping):
                raise ValueError("initial_approvals must be a mapping.")
            for gate_name, meta in raw_approvals.items():
                self._validate_gate_name(gate_name)
                if meta is False or meta is None:
                    continue
                if meta is True:
                    self.approve_gate(gate_name, by="client", note="")
                elif isinstance(meta, Mapping):
                    if "approved" in meta:
                        approved_val = meta["approved"]
                        if not isinstance(approved_val, bool):
                            raise ValueError(
                                f"initial_approvals[{gate_name!r}].approved must be a boolean (got {approved_val!r})."
                            )
                    if "by" in meta:
                        raw_meta_by = meta["by"]
                        if isinstance(raw_meta_by, bool) or not isinstance(raw_meta_by, str):
                            raise ValueError(
                                f"initial_approvals[{gate_name!r}].by must be a string (got {raw_meta_by!r})."
                            )
                    if "note" in meta:
                        raw_meta_note = meta["note"]
                        if isinstance(raw_meta_note, bool) or not isinstance(raw_meta_note, str):
                            raise ValueError(
                                f"initial_approvals[{gate_name!r}].note must be a string (got {raw_meta_note!r})."
                            )
                    if meta.get("approved", True) is False:
                        continue
                    by_val = meta.get("by", "client")
                    if not by_val.strip():
                        raise ValueError(f"initial_approvals[{gate_name!r}].by must be a non-empty string.")
                    note_val = meta.get("note", "")
                    self.approve_gate(gate_name, by=by_val.strip(), note=note_val.strip())
                else:
                    raise ValueError(f"Invalid initial approval metadata for gate {gate_name!r}.")

    @staticmethod
    def _validate_gate_name(gate: Any) -> str:
        if isinstance(gate, bool) or not isinstance(gate, str) or gate not in VALID_BATCH_RENDER_GATES:
            raise ValueError(
                f"Invalid gate {gate!r}; must be one of {VALID_BATCH_RENDER_GATES}."
            )
        return gate

    def _is_spend_ceiling_tripped(self, backend_to_check: str | None = None) -> bool:
        if self._max_spend_usd is None:
            return False
        if self._spent_usd > self._max_spend_usd + 1e-9:
            return True
        if self._max_spend_usd > 0.0 and self._spent_usd >= self._max_spend_usd - 1e-9:
            return True
        effective_backend = self._default_backend if backend_to_check is None else backend_to_check
        if (
            self._max_spend_usd == 0.0
            and effective_backend not in self._free_backend_set
        ):
            return True
        return False

    def approve_gate(
        self,
        gate: str,
        by_or_meta: Any = _UNSET,
        note: Any = _UNSET,
        *,
        by: Any = _UNSET,
    ) -> dict[str, Any]:
        g = self._validate_gate_name(gate)

        if isinstance(by_or_meta, Mapping):
            if "approved" in by_or_meta:
                app_flag = by_or_meta["approved"]
                if not isinstance(app_flag, bool):
                    raise ValueError(f"Approval 'approved' field must be a boolean (got {app_flag!r}).")
                if app_flag is False:
                    raise ValueError("approve_gate cannot be called with approved=False; use revoke_gate.")
            raw_b = by_or_meta["by"] if "by" in by_or_meta else ("client" if by is _UNSET else by)
            raw_n = by_or_meta["note"] if "note" in by_or_meta else ("" if note is _UNSET else note)
        else:
            raw_b = by if by is not _UNSET else ("client" if by_or_meta is _UNSET else by_or_meta)
            raw_n = "" if note is _UNSET else note

        if isinstance(raw_b, bool) or not isinstance(raw_b, str) or not raw_b.strip():
            raise ValueError(f"Approval 'by' must be a non-empty string (got {raw_b!r}).")
        if isinstance(raw_n, bool) or not isinstance(raw_n, str):
            raise ValueError(f"Approval 'note' must be a string (got {raw_n!r}).")

        resolved_by = raw_b.strip()
        resolved_note = raw_n.strip()

        record = {"approved": True, "by": resolved_by, "note": resolved_note}
        self._approvals[g] = record
        self._audit_log.append({"action": "approve", "gate": g, "by": resolved_by, "note": resolved_note})
        return {"ok": True, "gate": g, **record}

    def revoke_gate(self, gate: str, reason: str | Mapping[str, Any] = _UNSET) -> dict[str, Any]:  # type: ignore[assignment]
        g = self._validate_gate_name(gate)
        if reason is _UNSET:
            clean_reason = ""
        elif isinstance(reason, Mapping):
            if "reason" in reason:
                raw_r = reason["reason"]
                if isinstance(raw_r, bool) or not isinstance(raw_r, str):
                    raise ValueError("Revocation reason must be a string.")
                clean_reason = raw_r.strip()
            else:
                clean_reason = ""
        else:
            if isinstance(reason, bool) or not isinstance(reason, str):
                raise ValueError("Revocation reason must be a string.")
            clean_reason = reason.strip()

        self._approvals.pop(g, None)
        self._audit_log.append({"action": "revoke", "gate": g, "reason": clean_reason})
        return {"ok": True, "gate": g, "approved": False, "reason": clean_reason}

    def is_approved(self, gate: Any) -> bool:
        if isinstance(gate, bool) or not isinstance(gate, str) or gate not in VALID_BATCH_RENDER_GATES:
            return False
        entry = self._approvals.get(gate)
        return bool(entry and entry.get("approved") is True)

    def resolve_backend(self, requested: str | None = None) -> dict[str, Any]:
        if requested is None:
            target = self._default_backend
            source = "default"
        else:
            target = _require_non_empty_str(requested, "requested")
            source = "requested"

        if target in self._free_backend_set:
            return {
                "ok": True,
                "backend": target,
                "source": source,
                "code": None,
                "reason": None,
            }

        if not self.is_approved("spend"):
            return {
                "ok": False,
                "backend": None,
                "source": source,
                "code": BATCH_RENDER_GATE_CODES["SPEND_GATE_UNAPPROVED"],
                "reason": f'Paid backend "{target}" requires explicit "spend" gate approval.',
            }

        if self._max_spend_usd is not None and self._spent_usd >= self._max_spend_usd - 1e-9:
            return {
                "ok": False,
                "backend": None,
                "source": source,
                "code": BATCH_RENDER_GATE_CODES["SPEND_CEILING_EXCEEDED"],
                "reason": (
                    f'Paid backend "{target}" blocked: spend ${self._spent_usd:.3f} >= '
                    f"ceiling ${self._max_spend_usd:.3f}."
                ),
            }

        return {
            "ok": True,
            "backend": target,
            "source": source,
            "code": None,
            "reason": None,
        }

    def resolve_fallback(self, current_backend: str | None = None) -> dict[str, Any]:
        if current_backend is None or (isinstance(current_backend, str) and not current_backend.strip()):
            curr = self._default_backend
        else:
            curr = _require_non_empty_str(current_backend, "current_backend")
        fb = self._fallback_backend
        if fb is None or fb == curr:
            return {
                "ok": False,
                "backend": None,
                "code": None,
                "reason": "No distinct fallback backend configured.",
            }

        if fb in self._free_backend_set:
            return {
                "ok": True,
                "backend": fb,
                "code": None,
                "reason": None,
            }

        if not self.is_approved("spend"):
            return {
                "ok": False,
                "backend": None,
                "code": BATCH_RENDER_GATE_CODES["SPEND_GATE_UNAPPROVED"],
                "reason": f'Paid fallback backend "{fb}" blocked because "spend" gate is unapproved.',
            }

        if self._max_spend_usd is not None and self._spent_usd >= self._max_spend_usd - 1e-9:
            return {
                "ok": False,
                "backend": None,
                "code": BATCH_RENDER_GATE_CODES["SPEND_CEILING_EXCEEDED"],
                "reason": f'Paid fallback backend "{fb}" blocked because spend ceiling is reached.',
            }

        return {
            "ok": True,
            "backend": fb,
            "code": None,
            "reason": None,
        }

    def plan_batch_todo(self, tasks: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
        if not isinstance(tasks, Sequence) or isinstance(tasks, (str, bytes, bytearray)):
            raise ValueError("tasks must be a sequence of task mappings.")

        norm_tasks: list[dict[str, Any]] = []
        for idx, t in enumerate(tasks):
            if not isinstance(t, Mapping):
                raise ValueError(f"tasks[{idx}] must be a mapping.")
            d_id = _require_non_empty_str(
                _dual_get(t, "direction_id", "directionId"),
                f"tasks[{idx}].direction_id",
            )
            v_id = _require_non_empty_str(
                _dual_get(t, "view_id", "viewId"),
                f"tasks[{idx}].view_id",
            )
            raw_done = t.get("completed", False)
            done = False if raw_done is None else _require_strict_bool(raw_done, f"tasks[{idx}].completed")
            norm_tasks.append({"direction_id": d_id, "view_id": v_id, "completed": done})

        if norm_tasks and self._pilot_direction_id is None:
            self._pilot_direction_id = norm_tasks[0]["direction_id"]

        if not self.is_approved("room-model"):
            return {
                "ok": False,
                "code": BATCH_RENDER_GATE_CODES["ROOM_MODEL_UNAPPROVED"],
                "allowed_tasks": [],
                "blocked_reason": 'Gate "room-model" must be approved before running batch renders.',
                "pilot_restricted": False,
            }

        if self._consecutive_failures >= self._max_consecutive_failures:
            return {
                "ok": False,
                "code": BATCH_RENDER_GATE_CODES["CONSECUTIVE_FAILURES_ABORT"],
                "allowed_tasks": [],
                "blocked_reason": (
                    f"Circuit breaker tripped after {self._consecutive_failures} consecutive failures."
                ),
                "pilot_restricted": False,
            }

        if self._is_spend_ceiling_tripped():
            return {
                "ok": False,
                "code": BATCH_RENDER_GATE_CODES["SPEND_CEILING_EXCEEDED"],
                "allowed_tasks": [],
                "blocked_reason": (
                    f"Spend ceiling (${self._max_spend_usd:.3f}) reached (spent ${self._spent_usd:.3f})."
                ),
                "pilot_restricted": False,
            }

        pending = [t for t in norm_tasks if not t["completed"]]
        if not pending:
            return {
                "ok": True,
                "code": None,
                "allowed_tasks": [],
                "blocked_reason": None,
                "pilot_restricted": False,
            }

        pilot_dir = self._pilot_direction_id or norm_tasks[0]["direction_id"]

        if not self.is_approved("pilot"):
            pilot_pending = [t for t in pending if t["direction_id"] == pilot_dir]
            later_pending = [t for t in pending if t["direction_id"] != pilot_dir]
            if pilot_pending:
                return {
                    "ok": True,
                    "code": None,
                    "allowed_tasks": pilot_pending,
                    "blocked_reason": None,
                    "pilot_restricted": True,
                }
            if later_pending:
                return {
                    "ok": False,
                    "code": BATCH_RENDER_GATE_CODES["PILOT_UNAPPROVED"],
                    "allowed_tasks": [],
                    "blocked_reason": (
                        f'Pilot direction "{pilot_dir}" is complete; approve gate "pilot" before rendering remaining directions.'
                    ),
                    "pilot_restricted": True,
                }

        return {
            "ok": True,
            "code": None,
            "allowed_tasks": pending,
            "blocked_reason": None,
            "pilot_restricted": False,
        }

    def record_outcome(self, outcome: Mapping[str, Any]) -> dict[str, Any]:
        if not isinstance(outcome, Mapping):
            raise ValueError("outcome must be a mapping.")
        d_id = _require_non_empty_str(
            _dual_get(outcome, "direction_id", "directionId"),
            "outcome.direction_id",
        )
        v_id = _require_non_empty_str(
            _dual_get(outcome, "view_id", "viewId"),
            "outcome.view_id",
        )
        outcome_ok = _require_strict_bool(outcome.get("ok"), "outcome.ok")

        raw_cost = _dual_get(outcome, "cost_usd", "costUsd", 0.0)
        cost_usd = _require_strict_float(0.0 if raw_cost is None else raw_cost, "outcome.cost_usd")
        if cost_usd < 0.0:
            raise ValueError("outcome.cost_usd must be >= 0.")

        raw_backend = outcome.get("backend", self._default_backend)
        backend = (
            self._default_backend
            if raw_backend is None
            else _require_non_empty_str(raw_backend, "outcome.backend")
        )

        if self._pilot_direction_id is None:
            self._pilot_direction_id = d_id

        self._spent_usd = round(self._spent_usd + cost_usd, 6)
        if outcome_ok:
            self._consecutive_failures = 0
        else:
            self._consecutive_failures += 1

        self._ledger.append(
            {
                "direction_id": d_id,
                "view_id": v_id,
                "ok": outcome_ok,
                "cost_usd": round(cost_usd, 6),
                "backend": backend,
            }
        )

        remaining_budget = (
            None
            if self._max_spend_usd is None
            else round(max(0.0, self._max_spend_usd - self._spent_usd), 6)
        )

        halted_code: str | None = None
        if self._consecutive_failures >= self._max_consecutive_failures:
            halted_code = BATCH_RENDER_GATE_CODES["CONSECUTIVE_FAILURES_ABORT"]
        elif self._is_spend_ceiling_tripped(backend) or self._is_spend_ceiling_tripped():
            halted_code = BATCH_RENDER_GATE_CODES["SPEND_CEILING_EXCEEDED"]

        return {
            "ok": halted_code is None,
            "spent_usd": self._spent_usd,
            "remaining_budget_usd": remaining_budget,
            "consecutive_failures": self._consecutive_failures,
            "halted_code": halted_code,
        }

    def get_state(self) -> dict[str, Any]:
        remaining_budget = (
            None
            if self._max_spend_usd is None
            else round(max(0.0, self._max_spend_usd - self._spent_usd), 6)
        )
        return {
            "approvals": {k: dict(v) for k, v in self._approvals.items()},
            "spent_usd": self._spent_usd,
            "max_spend_usd": self._max_spend_usd,
            "remaining_budget_usd": remaining_budget,
            "consecutive_failures": self._consecutive_failures,
            "max_consecutive_failures": self._max_consecutive_failures,
            "default_backend": self._default_backend,
            "fallback_backend": self._fallback_backend,
            "free_backends": list(self._free_backends),
            "pilot_direction_id": self._pilot_direction_id,
            "ledger": [dict(entry) for entry in self._ledger],
            "audit_log": [dict(entry) for entry in self._audit_log],
        }


def create_pilot_spend_batch_gate(
    options: Mapping[str, Any] | None = None,
) -> PilotSpendBatchGate:
    """Factory creating a validated `PilotSpendBatchGate` instance."""
    return PilotSpendBatchGate(options)


# ---------------------------------------------------------------------------
# Spatial Capture Geometry, Settle Gate, Motion-Blur, Keyframe Sampler &
# Tri-State Input Suitability Gate
# ---------------------------------------------------------------------------

SPATIAL_CAPTURE_DEFAULTS: MappingProxyType[str, float | int] = MappingProxyType(
    {
        "settle_seconds": 0.5,
        "max_frame_gap_seconds": 0.5,
        "max_linear_speed_mps": 5.0,
        "max_angular_speed_dps": 720.0,
        "min_sample_interval_seconds": 0.12,
        "min_translation_delta_m": 0.07,
        "min_rotation_delta_deg": 10.0,
        "heartbeat_interval_seconds": 0.35,
        "heartbeat_min_translation_delta_m": 0.01,
        "heartbeat_min_rotation_delta_deg": 1.5,
        "max_frames": 5000,
        "nominal_scene_depth_m": 2.0,
        "coach_blur_px": 24.0,
        "drop_blur_px": 64.0,
        "orthonormal_tolerance": 1e-4,
        "final_row_tolerance": 1e-6,
    }
)

INPUT_SUITABILITY_ISSUE_CODES: tuple[str, ...] = (
    "extreme_viewpoint",
    "watermark_or_label",
    "tight_space",
    "low_quality",
    "non_scene",
    "people_present",
    "other",
)

_SUITABILITY_FIX_CATALOG: MappingProxyType[str, MappingProxyType[str, str]] = MappingProxyType(
    {
        "extreme_viewpoint": MappingProxyType(
            {
                "id": "enable_panorama_mode",
                "issue_code": "extreme_viewpoint",
                "label": "Level camera or mark as 360 panorama",
                "description": "Re-capture with a level horizon or submit as a 2:1 equirectangular panorama.",
            }
        ),
        "watermark_or_label": MappingProxyType(
            {
                "id": "remove_text_overlays",
                "issue_code": "watermark_or_label",
                "label": "Remove watermarks and overlays",
                "description": "Crop or inpaint logos, timestamps, captions, or UI chrome before reconstruction.",
            }
        ),
        "tight_space": MappingProxyType(
            {
                "id": "reframe_wider_angle",
                "issue_code": "tight_space",
                "label": "Step back for wider room context",
                "description": "Include surrounding floor, walls, and ceiling boundaries for reliable spatial scale.",
            }
        ),
        "low_quality": MappingProxyType(
            {
                "id": "reshoot_steady_lighting",
                "issue_code": "low_quality",
                "label": "Re-capture sharp, well-lit frame",
                "description": "Reduce motion blur, noise, compression artifacts, or extreme exposure clipping.",
            }
        ),
        "non_scene": MappingProxyType(
            {
                "id": "supply_3d_space_photo",
                "issue_code": "non_scene",
                "label": "Provide an interior or exterior space photo",
                "description": "Replace isolated cutouts, documents, charts, or 2D screenshots with a 3D environment view.",
            }
        ),
        "people_present": MappingProxyType(
            {
                "id": "remove_people_or_inpaint",
                "issue_code": "people_present",
                "label": "Capture unoccupied space or mask subjects",
                "description": "Static 3D reconstructions avoid ghosting artifacts when people are absent from frames.",
            }
        ),
        "other": MappingProxyType(
            {
                "id": "review_framing_and_geometry",
                "issue_code": "other",
                "label": "Review framing and geometry cues",
                "description": "Adjust camera framing to expose clear structural depth cues.",
            }
        ),
    }
)


def _det3x3(m: Sequence[Sequence[float]]) -> float:
    return (
        m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
        - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
        + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
    )


def _inspect_rigid_matrix4x4(
    mat: Any,
    orthonormal_tolerance: float = float(SPATIAL_CAPTURE_DEFAULTS["orthonormal_tolerance"]),
    final_row_tolerance: float = float(SPATIAL_CAPTURE_DEFAULTS["final_row_tolerance"]),
) -> tuple[bool, str | None, str | None]:
    if not isinstance(mat, Sequence) or isinstance(mat, (str, bytes)) or len(mat) != 4:
        return False, "MATRIX_DIMENSIONS", "Expected a 4x4 row-major matrix"
    for r in range(4):
        row = mat[r]
        if not isinstance(row, Sequence) or isinstance(row, (str, bytes)) or len(row) != 4:
            return False, "MATRIX_DIMENSIONS", "Expected a 4x4 row-major matrix"
        for c in range(4):
            if not _is_finite_number(row[c]):
                return False, "MATRIX_NON_FINITE", f"Non-finite value at [{r}][{c}]"
    if (
        abs(float(mat[3][0])) > final_row_tolerance
        or abs(float(mat[3][1])) > final_row_tolerance
        or abs(float(mat[3][2])) > final_row_tolerance
        or abs(float(mat[3][3]) - 1.0) > final_row_tolerance
    ):
        return False, "MATRIX_FINAL_ROW", "Bottom row must be [0, 0, 0, 1]"
    for i in range(3):
        for j in range(3):
            dot = (
                float(mat[0][i]) * float(mat[0][j])
                + float(mat[1][i]) * float(mat[1][j])
                + float(mat[2][i]) * float(mat[2][j])
            )
            target = 1.0 if i == j else 0.0
            if abs(dot - target) > orthonormal_tolerance:
                return False, "ROTATION_NOT_ORTHONORMAL", f"Upper 3x3 rotation violates R^T R = I at ({i},{j})"
    det = _det3x3(mat)
    if abs(det - 1.0) > orthonormal_tolerance:
        return False, "ROTATION_IMPROPER_DET", f"Upper 3x3 determinant must be +1 (got {det:.6f})"
    return True, None, None


def _rotation_delta_deg(r_prev: Sequence[Sequence[float]], r_curr: Sequence[Sequence[float]]) -> float:
    trace = sum(float(r_prev[i][j]) * float(r_curr[i][j]) for i in range(3) for j in range(3))
    cos_ang = max(-1.0, min(1.0, (trace - 1.0) * 0.5))
    return math.degrees(math.acos(cos_ang))


def _vector_angle_deg(a: Sequence[float], b: Sequence[float]) -> float:
    la = math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2])
    lb = math.sqrt(b[0] * b[0] + b[1] * b[1] + b[2] * b[2])
    if la <= 1e-9 or lb <= 1e-9:
        return 0.0
    dot = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb)
    return math.degrees(math.acos(max(-1.0, min(1.0, dot))))


def arkit_world_from_camera_to_opencv(arkit_world_from_camera: Sequence[Sequence[float]]) -> list[list[float]]:
    """Convert row-major 4x4 `arkit_world_from_camera` to OpenCV `camera_from_world` via `diag(1,-1,-1,1) * inverse(M)`."""
    ok, code, msg = _inspect_rigid_matrix4x4(arkit_world_from_camera)
    if not ok:
        raise ValueError(f"Invalid rigid pose matrix ({code}): {msg}")
    m = [[float(arkit_world_from_camera[r][c]) for c in range(4)] for r in range(4)]
    r00, r01, r02 = m[0][0], m[1][0], m[2][0]
    r10, r11, r12 = m[0][1], m[1][1], m[2][1]
    r20, r21, r22 = m[0][2], m[1][2], m[2][2]
    tx, ty, tz = m[0][3], m[1][3], m[2][3]
    inv_tx = -(r00 * tx + r01 * ty + r02 * tz)
    inv_ty = -(r10 * tx + r11 * ty + r12 * tz)
    inv_tz = -(r20 * tx + r21 * ty + r22 * tz)
    return [
        [r00, r01, r02, inv_tx],
        [-r10, -r11, -r12, -inv_ty],
        [-r20, -r21, -r22, -inv_tz],
        [0.0, 0.0, 0.0, 1.0],
    ]


def opencv_point_to_y_up_world(point3: Sequence[float]) -> list[float]:
    """Convert an OpenCV RDF point `[x, y, z]` to a `+Y` up world point `[x, -y, -z]`."""
    if not isinstance(point3, Sequence) or isinstance(point3, (str, bytes)) or len(point3) != 3 or not all(_is_finite_number(v) for v in point3):
        raise ValueError("opencv_point_to_y_up_world expects a finite 3-element vector [x, y, z]")
    return [float(point3[0]), -float(point3[1]), -float(point3[2])]


def opencv_camera_from_world_to_y_up_viewer(camera_from_splat: Sequence[Sequence[float]]) -> list[list[float]]:
    """Convert OpenCV `camera_from_splat` into `camera_from_viewer` via `camera_from_splat * diag(1, -1, -1, 1)`."""
    ok, code, msg = _inspect_rigid_matrix4x4(camera_from_splat)
    if not ok:
        raise ValueError(f"Invalid camera matrix ({code}): {msg}")
    m = [[float(camera_from_splat[r][c]) for c in range(4)] for r in range(4)]
    return [
        [m[0][0], -m[0][1], -m[0][2], m[0][3]],
        [m[1][0], -m[1][1], -m[1][2], m[1][3]],
        [m[2][0], -m[2][1], -m[2][2], m[2][3]],
        [0.0, 0.0, 0.0, 1.0],
    ]


def _is_valid_vec3_finite(v: Any) -> bool:
    return (
        isinstance(v, Sequence)
        and not isinstance(v, (str, bytes))
        and len(v) == 3
        and all(_is_finite_number(x) for x in v)
    )


def _is_valid_nonzero_vec3(v: Any) -> bool:
    if not _is_valid_vec3_finite(v):
        return False
    return math.sqrt(float(v[0]) ** 2 + float(v[1]) ** 2 + float(v[2]) ** 2) > 1e-9


def _is_valid_rot3(
    m: Any,
    tol: float = float(SPATIAL_CAPTURE_DEFAULTS["orthonormal_tolerance"]),
) -> bool:
    if not isinstance(m, Sequence) or isinstance(m, (str, bytes)) or len(m) != 3:
        return False
    for r in range(3):
        row = m[r]
        if not isinstance(row, Sequence) or isinstance(row, (str, bytes)) or len(row) != 3:
            return False
        for c in range(3):
            if not _is_finite_number(row[c]):
                return False
    for i in range(3):
        for j in range(3):
            dot = float(m[0][i]) * float(m[0][j]) + float(m[1][i]) * float(m[1][j]) + float(m[2][i]) * float(m[2][j])
            if abs(dot - (1.0 if i == j else 0.0)) > tol:
                return False
    return abs(_det3x3(m) - 1.0) <= tol


def _is_valid_mat4_finite(m: Any) -> bool:
    if not isinstance(m, Sequence) or isinstance(m, (str, bytes)) or len(m) != 4:
        return False
    for r in range(4):
        row = m[r]
        if not isinstance(row, Sequence) or isinstance(row, (str, bytes)) or len(row) != 4:
            return False
        for c in range(4):
            if not _is_finite_number(row[c]):
                return False
    return True


def project_world_point_to_pixel(
    point_world: Sequence[float],
    camera_from_world: Sequence[Sequence[float]],
    intrinsics: Mapping[str, Any],
) -> dict[str, Any]:
    """Project a 3D world point through OpenCV `camera_from_world` + pinhole intrinsics into `[u, v]` pixels."""
    if not _is_valid_vec3_finite(point_world):
        raise ValueError("point_world must be a finite [x, y, z] tuple")
    if not _is_valid_mat4_finite(camera_from_world):
        raise ValueError("camera_from_world must be a finite 4x4 row-major matrix")
    fx = intrinsics.get("fx_px", intrinsics.get("fxPx"))
    fy = intrinsics.get("fy_px", intrinsics.get("fyPx"))
    cx = intrinsics.get("cx_px", intrinsics.get("cxPx"))
    cy = intrinsics.get("cy_px", intrinsics.get("cyPx"))
    if not all(_is_finite_number(v) for v in (fx, fy, cx, cy)) or float(fx) <= 0 or float(fy) <= 0:
        raise ValueError("intrinsics must provide finite positive fx_px, fy_px and finite cx_px, cy_px")

    wx, wy, wz = float(point_world[0]), float(point_world[1]), float(point_world[2])
    m = camera_from_world
    xc = float(m[0][0]) * wx + float(m[0][1]) * wy + float(m[0][2]) * wz + float(m[0][3])
    yc = float(m[1][0]) * wx + float(m[1][1]) * wy + float(m[1][2]) * wz + float(m[1][3])
    zc = float(m[2][0]) * wx + float(m[2][1]) * wy + float(m[2][2]) * wz + float(m[2][3])
    in_front = zc > 1e-9
    return {
        "in_front": in_front,
        "camera_point": [xc, yc, zc],
        "pixel": [float(fx) * (xc / zc) + float(cx), float(fy) * (yc / zc) + float(cy)] if in_front else None,
    }


def validate_camera_trajectory(
    matrices: Sequence[Sequence[Sequence[float]]],
    *,
    expected_count: int | None = None,
    timestamps_seconds: Sequence[float] | None = None,
    orthonormal_tolerance: float = float(SPATIAL_CAPTURE_DEFAULTS["orthonormal_tolerance"]),
    final_row_tolerance: float = float(SPATIAL_CAPTURE_DEFAULTS["final_row_tolerance"]),
    max_issues_per_code: int = 5,
    max_linear_speed_mps: float = float(SPATIAL_CAPTURE_DEFAULTS["max_linear_speed_mps"]),
    max_angular_speed_dps: float = float(SPATIAL_CAPTURE_DEFAULTS["max_angular_speed_dps"]),
    pose_convention: str = "camera_from_world",
) -> dict[str, Any]:
    """Validate row-major 4x4 camera poses for orthonormality, proper det (+1), final row, and optional discontinuities."""
    eff_ortho_tol = (
        float(orthonormal_tolerance)
        if _is_finite_number(orthonormal_tolerance) and float(orthonormal_tolerance) > 0
        else float(SPATIAL_CAPTURE_DEFAULTS["orthonormal_tolerance"])
    )
    eff_final_tol = (
        float(final_row_tolerance)
        if _is_finite_number(final_row_tolerance) and float(final_row_tolerance) > 0
        else float(SPATIAL_CAPTURE_DEFAULTS["final_row_tolerance"])
    )
    eff_max_issues = max_issues_per_code if isinstance(max_issues_per_code, int) and not isinstance(max_issues_per_code, bool) and max_issues_per_code > 0 else 5
    eff_max_lin = (
        float(max_linear_speed_mps)
        if _is_finite_number(max_linear_speed_mps) and float(max_linear_speed_mps) > 0
        else float(SPATIAL_CAPTURE_DEFAULTS["max_linear_speed_mps"])
    )
    eff_max_ang = (
        float(max_angular_speed_dps)
        if _is_finite_number(max_angular_speed_dps) and float(max_angular_speed_dps) > 0
        else float(SPATIAL_CAPTURE_DEFAULTS["max_angular_speed_dps"])
    )
    conv = "world_from_camera" if pose_convention == "world_from_camera" else "camera_from_world"

    issues: list[dict[str, Any]] = []
    counts: dict[str, int] = {}

    def push(code: str, message: str, frame_index: int) -> None:
        if counts.get(code, 0) >= eff_max_issues:
            return
        counts[code] = counts.get(code, 0) + 1
        issues.append({"code": code, "message": message, "frame_index": frame_index})

    if not isinstance(matrices, Sequence) or isinstance(matrices, (str, bytes)) or len(matrices) == 0:
        push("TRAJECTORY_EMPTY", "Trajectory must be a non-empty sequence of 4x4 pose matrices", -1)
        return {"ok": False, "frame_count": 0, "issues": issues}

    if isinstance(expected_count, int) and not isinstance(expected_count, bool) and expected_count >= 0 and len(matrices) != expected_count:
        push("TRAJECTORY_COUNT_MISMATCH", f"Expected {expected_count} trajectory matrices, received {len(matrices)}", -1)

    if timestamps_seconds is not None and len(timestamps_seconds) != len(matrices):
        push(
            "TIMESTAMP_COUNT_MISMATCH",
            f"Expected {len(matrices)} timestamps to match trajectory length, received {len(timestamps_seconds)}",
            -1,
        )

    prev_mat: Sequence[Sequence[float]] | None = None
    prev_ts: float | None = None
    prev_pos: tuple[float, float, float] | None = None

    for idx, mat in enumerate(matrices):
        ok, code, msg = _inspect_rigid_matrix4x4(mat, eff_ortho_tol, eff_final_tol)
        if not ok:
            push(code or "MATRIX_INVALID", f"Frame {idx}: {msg}", idx)
            prev_mat = None
            prev_ts = None
            prev_pos = None
            continue

        if conv == "world_from_camera":
            cam_pos = (float(mat[0][3]), float(mat[1][3]), float(mat[2][3]))
        else:
            cx = -(float(mat[0][0]) * float(mat[0][3]) + float(mat[1][0]) * float(mat[1][3]) + float(mat[2][0]) * float(mat[2][3]))
            cy = -(float(mat[0][1]) * float(mat[0][3]) + float(mat[1][1]) * float(mat[1][3]) + float(mat[2][1]) * float(mat[2][3]))
            cz = -(float(mat[0][2]) * float(mat[0][3]) + float(mat[1][2]) * float(mat[1][3]) + float(mat[2][2]) * float(mat[2][3]))
            cam_pos = (cx, cy, cz)

        if timestamps_seconds is not None and idx < len(timestamps_seconds):
            ts = timestamps_seconds[idx]
            if not _is_finite_number(ts):
                push("TIMESTAMP_INVALID", f"Frame {idx}: non-finite timestamp", idx)
                prev_ts = None
            else:
                ts_f = float(ts)
                if prev_ts is not None and prev_mat is not None and prev_pos is not None:
                    dt = ts_f - prev_ts
                    if dt <= 0:
                        push("TIMESTAMPS_NOT_INCREASING", f"Frame {idx}: timestamp {ts_f} <= previous {prev_ts}", idx)
                        continue
                    dist = math.sqrt(
                        (cam_pos[0] - prev_pos[0]) ** 2
                        + (cam_pos[1] - prev_pos[1]) ** 2
                        + (cam_pos[2] - prev_pos[2]) ** 2
                    )
                    lin_speed = dist / dt
                    ang_speed = _rotation_delta_deg(prev_mat, mat) / dt
                    if lin_speed > eff_max_lin or ang_speed > eff_max_ang:
                        push(
                            "POSE_DISCONTINUITY",
                            f"Frame {idx}: pose discontinuity ({lin_speed:.2f} m/s, {ang_speed:.1f} deg/s)",
                            idx,
                        )
                prev_ts = ts_f

        prev_mat = mat
        prev_pos = cam_pos

    return {"ok": len(issues) == 0, "frame_count": len(matrices), "issues": issues}


def estimate_motion_blur_pixels(
    *,
    fx_px: float,
    angular_speed_rad_s: float = 0.0,
    lateral_speed_m_s: float = 0.0,
    exposure_seconds: float = 0.0,
    scene_depth_m: float = float(SPATIAL_CAPTURE_DEFAULTS["nominal_scene_depth_m"]),
    coach_threshold_px: float = float(SPATIAL_CAPTURE_DEFAULTS["coach_blur_px"]),
    drop_threshold_px: float = float(SPATIAL_CAPTURE_DEFAULTS["drop_blur_px"]),
) -> dict[str, Any]:
    """Predict pixel motion blur during handheld capture and flag coach/drop thresholds."""
    if not _is_finite_number(fx_px) or float(fx_px) <= 0:
        raise ValueError("fx_px must be a positive finite number")
    if not all(_is_finite_number(v) for v in (angular_speed_rad_s, lateral_speed_m_s, exposure_seconds)) or float(exposure_seconds) < 0:
        raise ValueError("angular_speed_rad_s, lateral_speed_m_s, and non-negative exposure_seconds must be finite")
    if not _is_finite_number(scene_depth_m) or float(scene_depth_m) <= 0:
        raise ValueError("scene_depth_m must be a positive finite number")
    if not _is_finite_number(coach_threshold_px) or float(coach_threshold_px) < 0 or not _is_finite_number(drop_threshold_px) or float(drop_threshold_px) < 0:
        raise ValueError("coach_threshold_px and drop_threshold_px must be non-negative finite numbers")

    rot_blur = float(fx_px) * abs(float(angular_speed_rad_s)) * float(exposure_seconds)
    trans_blur = float(fx_px) * (abs(float(lateral_speed_m_s)) / float(scene_depth_m)) * float(exposure_seconds)
    blur_px = rot_blur + trans_blur
    return {
        "blur_px": blur_px,
        "rotational_blur_px": rot_blur,
        "translational_blur_px": trans_blur,
        "should_coach": blur_px >= float(coach_threshold_px),
        "should_drop": blur_px > float(drop_threshold_px),
    }


class TrackingSettleGate:
    """Pure value tracking settle gate rejecting silent relocalization world-shift jumps."""

    def __init__(
        self,
        *,
        settle_seconds: float = float(SPATIAL_CAPTURE_DEFAULTS["settle_seconds"]),
        max_frame_gap_seconds: float = float(SPATIAL_CAPTURE_DEFAULTS["max_frame_gap_seconds"]),
        max_linear_speed_mps: float = float(SPATIAL_CAPTURE_DEFAULTS["max_linear_speed_mps"]),
        max_angular_speed_dps: float = float(SPATIAL_CAPTURE_DEFAULTS["max_angular_speed_dps"]),
    ) -> None:
        self._settle_seconds = (
            float(settle_seconds)
            if _is_finite_number(settle_seconds) and float(settle_seconds) >= 0.0
            else float(SPATIAL_CAPTURE_DEFAULTS["settle_seconds"])
        )
        self._max_frame_gap_seconds = (
            float(max_frame_gap_seconds)
            if _is_finite_number(max_frame_gap_seconds) and float(max_frame_gap_seconds) > 0.0
            else float(SPATIAL_CAPTURE_DEFAULTS["max_frame_gap_seconds"])
        )
        self._max_linear_speed_mps = (
            float(max_linear_speed_mps)
            if _is_finite_number(max_linear_speed_mps) and float(max_linear_speed_mps) > 0.0
            else float(SPATIAL_CAPTURE_DEFAULTS["max_linear_speed_mps"])
        )
        self._max_angular_speed_dps = (
            float(max_angular_speed_dps)
            if _is_finite_number(max_angular_speed_dps) and float(max_angular_speed_dps) > 0.0
            else float(SPATIAL_CAPTURE_DEFAULTS["max_angular_speed_dps"])
        )
        self._normal_start_ts: float | None = None
        self._last_ts: float | None = None
        self._last_pos: tuple[float, float, float] | None = None
        self._last_rot: list[list[float]] | None = None
        self._discontinuity_count = 0

    def _reset_window(self) -> None:
        self._normal_start_ts = None
        self._last_ts = None
        self._last_pos = None
        self._last_rot = None

    def reset(self) -> None:
        self._reset_window()
        self._discontinuity_count = 0

    def observe(
        self,
        *,
        timestamp_s: float,
        tracking_normal: bool,
        position: Sequence[float] | None = None,
        rotation_matrix: Sequence[Sequence[float]] | None = None,
    ) -> dict[str, Any]:
        if not _is_finite_number(timestamp_s) or tracking_normal is not True:
            self._reset_window()
            return {
                "settled": False,
                "reason": "invalid_timestamp" if not _is_finite_number(timestamp_s) else "tracking_not_normal",
                "continuous_normal_seconds": 0.0,
                "linear_speed_mps": 0.0,
                "angular_speed_dps": 0.0,
            }

        if (position is not None and not _is_valid_vec3_finite(position)) or (
            rotation_matrix is not None and not _is_valid_rot3(rotation_matrix)
        ):
            self._reset_window()
            return {
                "settled": False,
                "reason": "invalid_pose",
                "continuous_normal_seconds": 0.0,
                "linear_speed_mps": 0.0,
                "angular_speed_dps": 0.0,
            }

        ts = float(timestamp_s)
        pos = (float(position[0]), float(position[1]), float(position[2])) if position is not None else None
        rot = [[float(rotation_matrix[r][c]) for c in range(3)] for r in range(3)] if rotation_matrix is not None else None

        lin_speed = 0.0
        ang_speed = 0.0
        if self._last_ts is not None:
            dt = ts - self._last_ts
            if dt <= 0:
                return {
                    "settled": False,
                    "reason": "non_monotonic_timestamp",
                    "continuous_normal_seconds": 0.0,
                    "linear_speed_mps": 0.0,
                    "angular_speed_dps": 0.0,
                }
            if dt > self._max_frame_gap_seconds:
                self._normal_start_ts = ts
                self._last_ts = ts
                self._last_pos = pos
                self._last_rot = rot
                return {
                    "settled": False,
                    "reason": "frame_gap_reset",
                    "continuous_normal_seconds": 0.0,
                    "linear_speed_mps": 0.0,
                    "angular_speed_dps": 0.0,
                }
            if pos is not None and self._last_pos is not None:
                dist = math.sqrt(
                    (pos[0] - self._last_pos[0]) ** 2
                    + (pos[1] - self._last_pos[1]) ** 2
                    + (pos[2] - self._last_pos[2]) ** 2
                )
                lin_speed = dist / dt
            if rot is not None and self._last_rot is not None:
                ang_speed = _rotation_delta_deg(self._last_rot, rot) / dt
            if lin_speed > self._max_linear_speed_mps or ang_speed > self._max_angular_speed_dps:
                self._discontinuity_count += 1
                self._normal_start_ts = ts
                self._last_ts = ts
                self._last_pos = pos
                self._last_rot = rot
                return {
                    "settled": False,
                    "reason": "pose_discontinuity_reset",
                    "continuous_normal_seconds": 0.0,
                    "linear_speed_mps": lin_speed,
                    "angular_speed_dps": ang_speed,
                }
        else:
            self._normal_start_ts = ts

        self._last_ts = ts
        self._last_pos = pos
        self._last_rot = rot
        cont = max(0.0, ts - self._normal_start_ts) if self._normal_start_ts is not None else 0.0
        settled = cont + 1e-9 >= self._settle_seconds
        return {
            "settled": settled,
            "reason": "settled" if settled else "settling",
            "continuous_normal_seconds": cont,
            "linear_speed_mps": lin_speed,
            "angular_speed_dps": ang_speed,
        }

    def snapshot(self) -> dict[str, Any]:
        return {
            "normal_start_ts": self._normal_start_ts,
            "last_ts": self._last_ts,
            "discontinuity_count": self._discontinuity_count,
            "settle_seconds": self._settle_seconds,
            "max_frame_gap_seconds": self._max_frame_gap_seconds,
            "max_linear_speed_mps": self._max_linear_speed_mps,
            "max_angular_speed_dps": self._max_angular_speed_dps,
        }


def create_tracking_settle_gate(**kwargs: Any) -> TrackingSettleGate:
    """Factory creating a `TrackingSettleGate`."""
    return TrackingSettleGate(**kwargs)


class ContinuousScanSampler:
    """Pure pose-graph keyframe sampler emitting 0 frames while stationary."""

    def __init__(
        self,
        *,
        min_sample_interval_seconds: float = float(SPATIAL_CAPTURE_DEFAULTS["min_sample_interval_seconds"]),
        min_translation_delta_m: float = float(SPATIAL_CAPTURE_DEFAULTS["min_translation_delta_m"]),
        min_rotation_delta_deg: float = float(SPATIAL_CAPTURE_DEFAULTS["min_rotation_delta_deg"]),
        heartbeat_interval_seconds: float = float(SPATIAL_CAPTURE_DEFAULTS["heartbeat_interval_seconds"]),
        heartbeat_min_translation_delta_m: float = float(SPATIAL_CAPTURE_DEFAULTS["heartbeat_min_translation_delta_m"]),
        heartbeat_min_rotation_delta_deg: float = float(SPATIAL_CAPTURE_DEFAULTS["heartbeat_min_rotation_delta_deg"]),
        max_frames: int = int(SPATIAL_CAPTURE_DEFAULTS["max_frames"]),
    ) -> None:
        self._min_interval = (
            float(min_sample_interval_seconds)
            if _is_finite_number(min_sample_interval_seconds) and float(min_sample_interval_seconds) >= 0.0
            else float(SPATIAL_CAPTURE_DEFAULTS["min_sample_interval_seconds"])
        )
        self._min_trans = (
            float(min_translation_delta_m)
            if _is_finite_number(min_translation_delta_m) and float(min_translation_delta_m) >= 0.0
            else float(SPATIAL_CAPTURE_DEFAULTS["min_translation_delta_m"])
        )
        self._min_rot = (
            float(min_rotation_delta_deg)
            if _is_finite_number(min_rotation_delta_deg) and float(min_rotation_delta_deg) >= 0.0
            else float(SPATIAL_CAPTURE_DEFAULTS["min_rotation_delta_deg"])
        )
        self._hb_interval = (
            float(heartbeat_interval_seconds)
            if _is_finite_number(heartbeat_interval_seconds) and float(heartbeat_interval_seconds) >= 0.0
            else float(SPATIAL_CAPTURE_DEFAULTS["heartbeat_interval_seconds"])
        )
        self._hb_trans = (
            float(heartbeat_min_translation_delta_m)
            if _is_finite_number(heartbeat_min_translation_delta_m) and float(heartbeat_min_translation_delta_m) >= 0.0
            else float(SPATIAL_CAPTURE_DEFAULTS["heartbeat_min_translation_delta_m"])
        )
        self._hb_rot = (
            float(heartbeat_min_rotation_delta_deg)
            if _is_finite_number(heartbeat_min_rotation_delta_deg) and float(heartbeat_min_rotation_delta_deg) >= 0.0
            else float(SPATIAL_CAPTURE_DEFAULTS["heartbeat_min_rotation_delta_deg"])
        )
        self._max_frames = max(1, int(max_frames)) if isinstance(max_frames, int) and not isinstance(max_frames, bool) and max_frames > 0 else int(SPATIAL_CAPTURE_DEFAULTS["max_frames"])
        self.reset(0)

    def reset(self, prior_count: int = 0) -> None:
        self._prior_frame_count = max(0, int(prior_count)) if isinstance(prior_count, int) and not isinstance(prior_count, bool) else 0
        self._frame_count = 0
        self._start_ts: float | None = None
        self._last_sample_ts: float | None = None
        self._last_sample_pos: tuple[float, float, float] | None = None
        self._last_sample_fwd: tuple[float, float, float] | None = None
        self._last_sample_rot: list[list[float]] | None = None
        self._path_length_m = 0.0

    def evaluate(
        self,
        *,
        timestamp_s: float,
        position: Sequence[float],
        forward_vector: Sequence[float] | None = (0.0, 0.0, 1.0),
        rotation_matrix: Sequence[Sequence[float]] | None = None,
        tracking_normal: bool = True,
    ) -> dict[str, Any]:
        total = self._prior_frame_count + self._frame_count
        at_limit = total >= self._max_frames
        approaching = (not at_limit) and (total * 5 >= self._max_frames * 4)

        eff_fwd = (0.0, 0.0, 1.0) if forward_vector is None else forward_vector
        if (
            tracking_normal is not True
            or not _is_finite_number(timestamp_s)
            or not _is_valid_vec3_finite(position)
            or not _is_valid_nonzero_vec3(eff_fwd)
            or (rotation_matrix is not None and not _is_valid_rot3(rotation_matrix))
        ):
            return {
                "accept": False,
                "reason": "tracking_not_normal" if tracking_normal is not True else "invalid_pose",
                "pose_delta_m": 0.0,
                "pose_delta_deg": 0.0,
                "frame_count": self._frame_count,
                "total_frames": total,
                "at_limit": at_limit,
                "approaching_limit": approaching,
            }
        if at_limit:
            return {
                "accept": False,
                "reason": "frame_limit_reached",
                "pose_delta_m": 0.0,
                "pose_delta_deg": 0.0,
                "frame_count": self._frame_count,
                "total_frames": total,
                "at_limit": True,
                "approaching_limit": False,
            }

        ts = float(timestamp_s)
        pos = (float(position[0]), float(position[1]), float(position[2]))
        fwd = (float(eff_fwd[0]), float(eff_fwd[1]), float(eff_fwd[2]))
        rot = [[float(rotation_matrix[r][c]) for c in range(3)] for r in range(3)] if rotation_matrix is not None else None

        if self._last_sample_ts is None or self._last_sample_pos is None or self._last_sample_fwd is None:
            self._start_ts = ts
            self._last_sample_ts = ts
            self._last_sample_pos = pos
            self._last_sample_fwd = fwd
            self._last_sample_rot = rot
            self._frame_count += 1
            next_total = self._prior_frame_count + self._frame_count
            return {
                "accept": True,
                "reason": "initial_frame",
                "pose_delta_m": 0.0,
                "pose_delta_deg": 0.0,
                "frame_count": self._frame_count,
                "total_frames": next_total,
                "at_limit": next_total >= self._max_frames,
                "approaching_limit": next_total < self._max_frames and next_total * 5 >= self._max_frames * 4,
            }

        dt = ts - self._last_sample_ts
        if dt <= 0:
            return {
                "accept": False,
                "reason": "non_monotonic_timestamp",
                "pose_delta_m": 0.0,
                "pose_delta_deg": 0.0,
                "frame_count": self._frame_count,
                "total_frames": total,
                "at_limit": at_limit,
                "approaching_limit": approaching,
            }

        delta_m = math.sqrt(
            (pos[0] - self._last_sample_pos[0]) ** 2
            + (pos[1] - self._last_sample_pos[1]) ** 2
            + (pos[2] - self._last_sample_pos[2]) ** 2
        )
        delta_deg = (
            _rotation_delta_deg(self._last_sample_rot, rot)
            if rot is not None and self._last_sample_rot is not None
            else _vector_angle_deg(self._last_sample_fwd, fwd)
        )

        if dt + 1e-9 < self._min_interval:
            return {
                "accept": False,
                "reason": "min_interval",
                "pose_delta_m": delta_m,
                "pose_delta_deg": delta_deg,
                "frame_count": self._frame_count,
                "total_frames": total,
                "at_limit": at_limit,
                "approaching_limit": approaching,
            }

        reason: str | None = None
        if delta_m >= self._min_trans:
            reason = "translation_delta"
        elif delta_deg >= self._min_rot:
            reason = "rotation_delta"
        elif dt + 1e-9 >= self._hb_interval and (delta_m >= self._hb_trans or delta_deg >= self._hb_rot):
            reason = "heartbeat"

        if reason is None:
            return {
                "accept": False,
                "reason": "stationary",
                "pose_delta_m": delta_m,
                "pose_delta_deg": delta_deg,
                "frame_count": self._frame_count,
                "total_frames": total,
                "at_limit": at_limit,
                "approaching_limit": approaching,
            }

        self._path_length_m += delta_m
        self._last_sample_ts = ts
        self._last_sample_pos = pos
        self._last_sample_fwd = fwd
        self._last_sample_rot = rot
        self._frame_count += 1
        next_total = self._prior_frame_count + self._frame_count
        return {
            "accept": True,
            "reason": reason,
            "pose_delta_m": delta_m,
            "pose_delta_deg": delta_deg,
            "frame_count": self._frame_count,
            "total_frames": next_total,
            "at_limit": next_total >= self._max_frames,
            "approaching_limit": next_total < self._max_frames and next_total * 5 >= self._max_frames * 4,
        }

    def get_stats(self) -> dict[str, Any]:
        return {
            "frame_count": self._frame_count,
            "prior_frame_count": self._prior_frame_count,
            "total_frames": self._prior_frame_count + self._frame_count,
            "max_frames": self._max_frames,
            "path_length_m": round(self._path_length_m, 4),
            "duration_seconds": max(0.0, self._last_sample_ts - self._start_ts)
            if self._start_ts is not None and self._last_sample_ts is not None
            else 0.0,
        }


def create_continuous_scan_sampler(**kwargs: Any) -> ContinuousScanSampler:
    """Factory creating a `ContinuousScanSampler`."""
    return ContinuousScanSampler(**kwargs)


def evaluate_input_suitability_gate(
    signals: Mapping[str, Any] | None = None,
    *,
    skip: bool = True,
    error_on_fail: bool = False,
    max_blur_px: float = float(SPATIAL_CAPTURE_DEFAULTS["drop_blur_px"]),
) -> dict[str, Any]:
    """Tri-state (`skip` | `advisory` | `strict`) pre-flight input suitability gate with machine-actionable `fix_options`."""
    sig = signals if isinstance(signals, Mapping) else {}
    input_kind = str(sig.get("input_kind", sig.get("inputKind", "image"))).lower()
    if skip or input_kind in {"panorama", "text"}:
        return {
            "ok": True,
            "status_code": 200,
            "code": None,
            "skipped": True,
            "mode": "skip",
            "passed": True,
            "issues": [],
            "warnings": [],
            "fix_options": [],
        }

    issues: list[dict[str, str]] = []

    def push(code: str, severity: str, message: str) -> None:
        norm = code if code in INPUT_SUITABILITY_ISSUE_CODES else "other"
        issues.append({"code": norm, "severity": severity, "message": message})

    if sig.get("extreme_viewpoint") is True or sig.get("extremeViewpoint") is True:
        push("extreme_viewpoint", "error", "Camera viewpoint is heavily tilted, extreme pitch, fisheye, or an unmarked 360 panorama.")
    if sig.get("has_watermark_or_label") is True or sig.get("hasWatermarkOrLabel") is True:
        push("watermark_or_label", "error", "Watermark, logo, timestamp, or text overlay detected in input image.")
    if sig.get("is_tight_space") is True or sig.get("isTightSpace") is True:
        push("tight_space", "warning", "Close-up framing lacks sufficient surrounding floor and wall context.")
    eff_max_blur = (
        float(max_blur_px)
        if _is_finite_number(max_blur_px) and float(max_blur_px) >= 0.0
        else float(SPATIAL_CAPTURE_DEFAULTS["drop_blur_px"])
    )
    blur_px = sig.get("blur_px", sig.get("blurPx"))
    if sig.get("low_quality") is True or sig.get("lowQuality") is True or (_is_finite_number(blur_px) and float(blur_px) > eff_max_blur):
        push("low_quality", "error", "Image exhibits heavy motion blur, noise, compression artifacts, or severe exposure loss.")
    if sig.get("is_non_scene") is True or sig.get("isNonScene") is True:
        push("non_scene", "error", "Input appears to be an isolated cutout, document, chart, or 2D screenshot rather than a 3D space.")
    if sig.get("people_present") is True or sig.get("peoplePresent") is True:
        push("people_present", "warning", "Visible people detected in frame; static 3D reconstruction works best on unoccupied spaces.")

    extra = sig.get("extra_issues", sig.get("extraIssues"))
    if isinstance(extra, Sequence) and not isinstance(extra, (str, bytes)):
        for item in extra:
            if isinstance(item, Mapping):
                push(
                    str(item.get("code", "other")),
                    "warning" if item.get("severity") == "warning" else "error",
                    str(item.get("message", "Input suitability issue detected.")),
                )

    seen_ids: set[str] = set()
    fix_options: list[dict[str, str]] = []
    for issue in issues:
        fix = _SUITABILITY_FIX_CATALOG.get(issue["code"], _SUITABILITY_FIX_CATALOG["other"])
        if fix["id"] not in seen_ids:
            seen_ids.add(fix["id"])
            fix_options.append(dict(fix))

    has_blocking = any(i["severity"] == "error" for i in issues)
    if error_on_fail and has_blocking:
        return {
            "ok": False,
            "status_code": 422,
            "code": "VALIDATION_FAILED",
            "skipped": False,
            "mode": "strict",
            "passed": False,
            "issues": issues,
            "warnings": [],
            "fix_options": fix_options,
        }

    return {
        "ok": True,
        "status_code": 200,
        "code": None,
        "skipped": False,
        "mode": "strict" if error_on_fail else "advisory",
        "passed": len(issues) == 0,
        "issues": issues,
        "warnings": [dict(i) for i in issues],
        "fix_options": fix_options,
    }
