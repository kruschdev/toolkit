import asyncio
import json
import re
from pathlib import Path

import pytest

import krusch_toolkit
from krusch_toolkit.mcp import (
    DEFAULT_CORE_TOOL_BUDGET,
    DEFAULT_ENABLE_PACK_TOOL,
    create_pack_aware_mcp_registry,
    define_mcp_tool,
    dispatch_pack_aware_mcp_tool,
    ok_mcp_result,
)
from krusch_toolkit.quality_gates import (
    PERF_BUDGET_DEFAULTS,
    PERF_STRUCTURAL_UNITS,
    PERF_TIMING_UNITS,
    combine_perf_runs,
    compute_nearest_rank_percentile,
    detect_noisy_perf_host,
    evaluate_import_ratchet,
    evaluate_layer_rules,
    evaluate_perf_budget_gate,
    evaluate_perf_regression,
    extract_runtime_imports,
    find_runtime_cycle_groups,
    lint_agent_script_preflight,
    scan_directory_import_graph,
    suggest_closest_names,
    summarize_perf_samples,
)


def test_root_exports_mutinybim_patterns():
    expected = [
        "DEFAULT_CORE_TOOL_BUDGET",
        "DEFAULT_ENABLE_PACK_TOOL",
        "PackAwareMcpRegistry",
        "create_pack_aware_mcp_registry",
        "dispatch_pack_aware_mcp_tool",
        "extract_runtime_imports",
        "find_runtime_cycle_groups",
        "evaluate_layer_rules",
        "evaluate_import_ratchet",
        "scan_directory_import_graph",
        "suggest_closest_names",
        "lint_agent_script_preflight",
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
    for name in expected:
        assert hasattr(krusch_toolkit, name), f"Missing krusch_toolkit.{name}"
        assert name in krusch_toolkit.__all__, f"Missing {name} in __all__"


def test_pack_aware_mcp_registry_budget_aliases_and_dispatch():
    assert DEFAULT_CORE_TOOL_BUDGET == 10
    assert DEFAULT_ENABLE_PACK_TOOL == "enable_tool_pack"

    core_tools = [define_mcp_tool(name=f"core_{i}") for i in range(9)]
    packs = [
        {
            "id": "ducts_pipes",
            "slug": "ducts-pipes",
            "aliases": ["mep_routing"],
            "purpose": "Duct & pipe routing",
            "tools": [
                {
                    "name": "route_duct",
                    "inputSchema": {
                        "type": "object",
                        "properties": {"id": {"type": "string"}},
                        "required": ["id"],
                    },
                }
            ],
        },
        {
            "slug": "electrical",
            "purpose": "Panel & feeder sizing",
            "tools": [{"name": "size_feeder"}],
        },
    ]

    events = []
    registry = create_pack_aware_mcp_registry(
        core_tools=core_tools,
        packs=packs,
        on_tools_changed=events.append,
    )
    budget = registry.assert_core_tool_budget()
    assert budget["ok"] is True
    assert budget["total_default_count"] == 10
    assert len(registry.list_tools()) == 10
    assert registry.is_tool_active("route_duct") is False

    with pytest.raises(ValueError, match="Core tool budget exceeded"):
        create_pack_aware_mcp_registry(
            core_tools=[*core_tools, {"name": "core_10"}],
            packs=packs,
        )

    typo = registry.enable_pack("electrcal")
    assert typo["ok"] is False
    assert "electrical" in typo["suggestions"]

    notified = []

    async def handler(name, args):
        return ok_mcp_result(name, "Executed", {"args": args})

    blocked = asyncio.run(
        dispatch_pack_aware_mcp_tool(
            registry,
            handler,
            "route_duct",
            {"id": "d1"},
            notify_list_changed=lambda: notified.append(True),
        )
    )
    assert blocked["isError"] is True
    assert json.loads(blocked["content"][0]["text"])["error"]["code"] == "PACK_NOT_ENABLED"

    enabled = asyncio.run(
        dispatch_pack_aware_mcp_tool(
            registry,
            handler,
            "enable_tool_pack",
            {"pack": "ducts_pipes"},
            notify_list_changed=lambda: notified.append(True),
        )
    )
    assert "isError" not in enabled
    assert len(notified) == 1
    assert len(events) == 1

    # Re-enable is idempotent (no duplicate notification)
    again = asyncio.run(
        dispatch_pack_aware_mcp_tool(
            registry,
            handler,
            "enable_tool_pack",
            {"pack": "mep_routing"},
            notify_list_changed=lambda: notified.append(True),
        )
    )
    assert "isError" not in again
    assert len(notified) == 1

    ok_res = asyncio.run(dispatch_pack_aware_mcp_tool(registry, handler, "route_duct", {"id": "d1"}))
    assert "isError" not in ok_res
    assert json.loads(ok_res["content"][0]["text"])["data"]["args"] == {"id": "d1"}

    all_reg = create_pack_aware_mcp_registry(core_tools=core_tools, packs=packs, initial_packs="all")
    assert all_reg.enable_pack_tool_name is None
    assert len(all_reg.list_tools()) == 11


def test_import_ratchet_cycles_layers_and_directory_scan(tmp_path: Path):
    ts_src = "\n".join(
        [
            '// import x from "./ignored.js";',
            'import type { T } from "./types.js";',
            'import { type A, realFn } from "./runtime.js";',
            'export * from "./reexport.js";',
            'import "./poly.js";',
        ]
    )
    imps = extract_runtime_imports(ts_src, language="ts")
    assert [i["specifier"] for i in imps] == ["./runtime.js", "./reexport.js", "./poly.js"]

    graph = {
        "primitives/units.py": [],
        "kernel/a.py": ["kernel/b.py"],
        "kernel/b.py": ["kernel/a.py"],
        "packs/elec.py": ["kernel/a.py"],
    }
    assert find_runtime_cycle_groups(graph) == [["kernel/a.py", "kernel/b.py"]]

    rules = [
        {"id": "primitives-no-kernel", "why": "layering", "from": "primitives/", "to": "kernel/"},
        {"id": "packs-no-relative-kernel", "from": "packs/", "to": "kernel/", "require_relative": True},
    ]
    baseline = {
        "runtime_cycle_groups": [["kernel/a.py", "kernel/b.py"]],
        "layer_violations": {"packs-no-relative-kernel": ["packs/elec.py -> kernel/a.py"]},
    }
    clean = evaluate_import_ratchet(
        graph=graph,
        relative_edges={"packs/elec.py -> kernel/a.py"},
        rules=rules,
        baseline=baseline,
    )
    assert clean["ok"] is True
    assert clean["stale"] == []

    grown = dict(graph)
    grown["primitives/units.py"] = ["kernel/a.py"]
    grown["kernel/b.py"] = ["kernel/c.py"]
    grown["kernel/c.py"] = ["kernel/a.py"]
    failed = evaluate_import_ratchet(graph=grown, rules=rules, baseline=baseline)
    assert failed["ok"] is False
    assert any("New or grown runtime import cycle (3 files)" in f for f in failed["failures"])
    assert any("primitives-no-kernel" in f for f in failed["failures"])

    fixed = dict(graph)
    fixed["kernel/b.py"] = []
    stale_report = evaluate_import_ratchet(graph=fixed, rules=rules, baseline=baseline, strict_stale=True)
    assert stale_report["ok"] is False
    assert len(stale_report["stale"]) == 2

    # Directory scan on real temp Python modules
    (tmp_path / "pkg").mkdir()
    (tmp_path / "pkg" / "a.py").write_text("from .b import val\n", encoding="utf-8")
    (tmp_path / "pkg" / "b.py").write_text("# from .a import nope\nval = 1\n", encoding="utf-8")
    scanned = scan_directory_import_graph(tmp_path, dirs=["pkg"])
    assert scanned["files"] == ["pkg/a.py", "pkg/b.py"]
    assert scanned["graph"]["pkg/a.py"] == ["pkg/b.py"]
    assert scanned["graph"]["pkg/b.py"] == []
    assert find_runtime_cycle_groups(scanned["graph"]) == []


def test_script_preflight_linter_and_closest_names():
    assert suggest_closest_names("wals", ["wall", "walls", "level"])[:2] == ["wall", "walls"]

    script = "\n".join(
        [
            'import { defineScript, building } from "@demo/kit";',
            'import child from "node:child_process";',
            "export default defineScript({",
            '  kind: "layuot",',
            "  run(ctx) {",
            "    // building.commentedOut();",
            '    const note = "do not call eval() here";',
            "    building.wals();",
            "    building.spaceInWalls({ x: 0, y: 0 });",
            "    const x = Math.random();",
            '    ctx.edit({ type: "create_levl" });',
            "    return [note, x];",
            "  }",
            "});",
        ]
    )
    res = lint_agent_script_preflight(
        script,
        allowed_imports=["@demo/kit"],
        required_export_pattern=re.compile(r"^\s*export\s+default\s+defineScript\s*\("),
        required_import_from="@demo/kit",
        required_import_symbol="defineScript",
        allowed_kinds=["layout", "route", "part"],
        kit_module="@demo/kit",
        kit_namespaces={"building": ["wall", "walls", "spaceInWalls"]},
        valid_commands=["create_level", "create_elements"],
        reads={"kinds": []},
        read_requirements=[
            {
                "id": "walls-read",
                "call_pattern": re.compile(r"\bbuilding\.spaceInWalls\s*\("),
                "requires_read": lambda r: "wall" in (r.get("kinds") or []),
                "unless_pattern": re.compile(r"\bbuilding\.walls?\s*\("),
                "message": lambda line: f"Line {line}: read walls first.",
            }
        ],
    )
    assert res["ok"] is False
    assert any("node:child_process" in f["message"] for f in res["errors"])
    assert any("Math.random" in f["message"] for f in res["errors"])
    assert not any("eval()" in f["message"] for f in res["findings"])
    assert not any("commentedOut" in f["message"] for f in res["findings"])
    assert any(f["rule"] == "kit" and "building.walls" in f["suggestions"] for f in res["warnings"])
    assert any(f["rule"] == "command" and "create_level" in f["suggestions"] for f in res["warnings"])
    assert any(f["rule"] == "reads" and f["requirement_id"] == "walls-read" for f in res["warnings"])


def test_perf_budget_gate_median_of_n_and_noisy_host():
    assert "ms" in PERF_TIMING_UNITS
    assert "MB" in PERF_STRUCTURAL_UNITS
    assert compute_nearest_rank_percentile([10, 20, 30, 40, 50], 0.5) == 30.0
    assert summarize_perf_samples([10, 20, 30, 40, 50]) == {"p50": 30.0, "p95": 50.0, "n": 5}

    # Median-of-N ignores single outlier warm run
    assert combine_perf_runs(
        [{"p50": 10, "p95": 12, "n": 21}, {"p50": 11, "p95": 13, "n": 21}, {"p50": 90, "p95": 99, "n": 21}]
    ) == {"p50": 11.0, "p95": 13.0, "n": 63}
    # Cold single-sample runs take nearest-rank p95 across runs
    assert combine_perf_runs([{"p50": v, "p95": v, "n": 1} for v in (10, 11, 12, 13, 50)]) == {
        "p50": 12.0,
        "p95": 50.0,
        "n": 5,
    }

    tol = PERF_BUDGET_DEFAULTS["tolerances"]["ms"]
    assert evaluate_perf_regression({"p50": 4, "p95": 8, "n": 5}, {"p50": 2, "p95": 4, "n": 5}, tol) == "OK"
    assert evaluate_perf_regression({"p50": 130, "p95": 190, "n": 5}, {"p50": 100, "p95": 180, "n": 5}, tol) == "REGRESSED"
    assert evaluate_perf_regression({"p50": 60, "p95": 150, "n": 5}, {"p50": 100, "p95": 180, "n": 5}, tol) == "IMPROVED"
    assert evaluate_perf_regression({"p50": 10, "p95": 12, "n": 5}, None, tol) == "NO-BASELINE"

    quiet = detect_noisy_perf_host({"cpu": "Xeon", "cores": 16, "memory_gb": 64, "free_memory_gb": 30, "load_avg_1m": 1.2})
    assert quiet["noisy"] is False
    noisy = detect_noisy_perf_host({"cpu": "Xeon", "cores": 8, "memory_gb": 16, "free_memory_gb": 2.0, "load_avg_1m": 7.0})
    assert noisy["noisy"] is True
    assert len(noisy["noisy_reasons"]) == 2

    budgets = {
        "regression": {"defaults": {"ms": PERF_BUDGET_DEFAULTS["tolerances"]["ms"], "MB": PERF_BUDGET_DEFAULTS["tolerances"]["MB"]}},
        "metrics": {
            "edit.warm": {"unit": "ms", "p50": 50, "p95": 100},
            "heap.peak": {"unit": "MB", "p50": 512, "p95": 600},
            "known.slow": {"unit": "ms", "p50": 20, "p95": 40},
        },
        "invariants": {"elements.rewritten": {"label": "Incremental edit bound", "max": 5}},
    }

    with pytest.raises(ValueError, match="Missing regression tolerance"):
        evaluate_perf_budget_gate(
            budgets={"regression": {"defaults": {}}, "metrics": {"probe": {"unit": "us", "p50": 1, "p95": 2}}}
        )

    rel = evaluate_perf_budget_gate(
        budgets=budgets,
        mode="relative",
        host=quiet,
        known_budget_failures=["known.slow"],
        baseline={"hardware_class": "other-box", "metrics": {"edit.warm": {"p50": 10, "p95": 20, "n": 5}}},
        runs={
            "edit.warm": [{"p50": 120, "p95": 220, "n": 10}],
            "heap.peak": [{"p50": 700, "p95": 720, "n": 3}],
            "known.slow": [{"p50": 10, "p95": 15, "n": 5}],
        },
        invariants={"elements.rewritten": 9},
    )
    assert rel["ok"] is False
    assert "hardware-class-mismatch" in (rel["baseline_skipped_reason"] or "")
    assert rel["metrics"]["edit.warm"]["blocking"] is False
    assert rel["metrics"]["heap.peak"]["blocking"] is True
    assert rel["invariants"]["elements.rewritten"]["verdict"] == "FAIL"
    assert len(rel["stale_known_failures"]) == 1


def test_carbon_audit_regressions_all_four_patterns(tmp_path: Path):
    # Pattern 1 (#1-#4, #16, #22)
    with pytest.raises(ValueError, match="sequence"):
        create_pack_aware_mcp_registry(core_tools="not_a_list")
    with pytest.raises(ValueError, match="Reserved pack alias"):
        create_pack_aware_mcp_registry(packs=[{"slug": "admin", "aliases": ["all"], "tools": [{"name": "t1"}]}])
    with pytest.raises(ValueError, match="Core tool budget exceeded"):
        create_pack_aware_mcp_registry(
            core_tools=[{"name": "c1"}, {"name": "c2"}],
            packs=[{"slug": "big", "tools": [{"name": "p1"}, {"name": "p2"}]}],
            initial_packs=["big"],
            max_core_tools=4,
        )

    def exploding_observer(_ev):
        raise RuntimeError("observer fail")

    reg = create_pack_aware_mcp_registry(
        core_tools=[{"name": "core_a"}],
        packs=[{"slug": "electrical", "tools": [{"name": "size_feeder"}]}],
        on_tools_changed=exploding_observer,
    )
    bad_ctrl = reg.handle_control_tool({"pack": 123})
    assert bad_ctrl["result"]["isError"] is True
    assert json.loads(bad_ctrl["result"]["content"][0]["text"])["error"]["code"] == "INVALID_ARGUMENTS"

    # Disconnected notifier does not crash dispatch & wire payload uses camelCase
    def broken_notify():
        raise ConnectionError("closed")

    enabled = asyncio.run(
        dispatch_pack_aware_mcp_tool(
            reg,
            lambda n, a: ok_mcp_result(n, "ok", a),
            "enable_tool_pack",
            {"pack": "electrical"},
            notify_list_changed=broken_notify,
        )
    )
    assert "isError" not in enabled
    payload = json.loads(enabled["content"][0]["text"])["data"]
    assert payload["newlyEnabled"] is True
    assert payload["activeToolCount"] == 3
    bad_dis = reg.disable_pack("electrcal")
    assert "Near: electrical" in bad_dis["message"]

    # Pattern 2 (#5-#7, #17, #21)
    tricky_ts = "\n".join(
        [
            'const s = `import ghost from "./ghost.js"`;',
            'const r = /foo"bar/*not-comment/;',
            'import type T = require("./type-req.cjs");',
            'export const a = "from"',
            'import { real } from "./real.js"',
        ]
    )
    assert [i["specifier"] for i in extract_runtime_imports(tricky_ts, language="ts")] == ["./real.js"]

    tricky_py = '"""\n`backtick` "quote"\nimport ghost\n"""\nfrom . import alpha, beta as b\n'
    assert [i["specifier"] for i in extract_runtime_imports(tricky_py, language="python")] == [".alpha", ".beta"]

    split = evaluate_import_ratchet(
        graph={"a.py": ["b.py"], "b.py": ["a.py"], "c.py": ["d.py"], "d.py": ["c.py"]},
        baseline={"runtime_cycle_groups": [["a.py", "b.py", "c.py", "d.py"]]},
    )
    assert any("split into 2 smaller cycles" in s for s in split["stale"])

    with pytest.raises(ValueError, match="non-empty"):
        scan_directory_import_graph("")
    (tmp_path / "sub").mkdir()
    with pytest.raises(ValueError, match="escapes root_dir"):
        scan_directory_import_graph(tmp_path / "sub", dirs=[".."])

    # Pattern 3 (#8-#11, #18, #24)
    hostile = "\n".join(
        [
            "import {\n  fs\n} from 'node:fs';",
            'const re = /a"b/;',
            'const x = `${eval("1")}`;',
            'const y = Function("return 1")();',
            'const z = import("node:os");',
        ]
    )
    h_res = lint_agent_script_preflight(hostile, allowed_imports=["@demo/kit"])
    assert h_res["ok"] is False
    assert any("node:fs" in f["message"] for f in h_res["errors"])
    assert any("node:os" in f["message"] for f in h_res["errors"])
    assert any("eval()" in f["message"] for f in h_res["errors"])
    assert any("Function()" in f["message"] for f in h_res["errors"])

    # Alias + call-site `log(b)` does not silence kit warning
    aliased = 'import { building as b } from "@demo/kit";\nfunction run(log){ log(b); b.wals(); }\n'
    a_res = lint_agent_script_preflight(
        aliased,
        kit_module="@demo/kit",
        kit_namespaces={"building": ["wall", "walls"]},
        check_default_forbidden=False,
    )
    assert any(f["rule"] == "kit" and "building.walls" in f["suggestions"] for f in a_res["warnings"])
    assert suggest_closest_names("x", ["a_x", "B_x"], limit=True) == ["B_x", "a_x"]

    # Pattern 4 (#12-#15, #19, #20, #25)
    assert compute_nearest_rank_percentile(b"abc", 0.5) is None  # type: ignore[arg-type]
    assert combine_perf_runs([{"p50": 10, "p95": 5, "n": 5}]) is None
    assert combine_perf_runs([{"p50": 10, "p95": 12, "n": 1.5}]) is None
    with pytest.raises(ValueError, match="finite numeric"):
        evaluate_perf_regression({"p50": 10, "p95": float("nan")}, {"p50": 5, "p95": 10}, PERF_BUDGET_DEFAULTS["tolerances"]["ms"])
    with pytest.raises(ValueError, match="budget_factor"):
        evaluate_perf_budget_gate(
            budgets={"metrics": {"m": {"unit": "ms", "p50": 1, "p95": 2}}},
            budget_factor=float("inf"),
            use_default_tolerances=True,
        )

    host = detect_noisy_perf_host({"cpu": "Xeon", "cores": 8, "memoryGB": 32, "freeMemoryGB": 16, "loadAvg1m": 1})
    gate = evaluate_perf_budget_gate(
        budgets={
            "regression": {"defaults": {"ms": {"rel": {"p50": 0.25, "p95": 0.5}, "absFloor": 5}}},
            "metrics": {
                "timing.reg": {"unit": "ms", "p50": 100, "p95": 200},
                "timing.pend": {"unit": "ms", "p50": 10, "p95": 20, "status": "pending"},
                "known.reg": {"unit": "ms", "p50": 100, "p95": 200},
            },
        },
        mode="relative",
        host=host,
        known_budget_failures=["known.reg", "deleted.id"],
        baseline={
            "hardwareClass": host["hardware_class"],
            "metrics": {
                "timing.reg": {"p50": 20, "p95": 30, "n": 5},
                "timing.pend": {"p50": 10, "p95": 15, "n": 5},
                "known.reg": {"p50": 20, "p95": 30, "n": 5},
            },
        },
        runs={
            "timing.reg": [40, 42, 45, 48, 50],
            "timing.pend": [40, 45, 50],
            "known.reg": [45, 46, 47],
        },
    )
    assert gate["ok"] is False
    assert gate["metrics"]["timing.reg"]["blocking"] is True
    assert gate["metrics"]["timing.pend"]["blocking"] is False
    assert any("deleted.id" in s for s in gate["stale_known_failures"])
    assert not any("known.reg" in s for s in gate["stale_known_failures"])

    # Phase 4 Re-Audit Regressions (#26-#30)
    assert summarize_perf_samples([1e-7, 2e-7, 5e-7]) == {"p50": 0.0, "p95": 0.0, "n": 3}
    assert summarize_perf_samples([1.005])["p50"] == 1.01

    evasions = "\n".join(
        [
            'const mod = "node:fs";',
            "const a = import(`node:child_process`);",
            'const b = import("node:fs", { with: { type: "json" } });',
            "const c = import(mod);",
            'const d = require("child_" + "process");',
            'const e = (() => {})["constructor"]("return 1")();',
            'const f = (0, eval)("1+1");',
            "const { constructor: F } = () => {};",
        ]
    )
    ev_res = lint_agent_script_preflight(evasions, allowed_imports=["@demo/kit"])
    assert ev_res["ok"] is False
    assert any("non-literal specifier" in f["message"] for f in ev_res["errors"])
    assert any("node:fs" in f["message"] for f in ev_res["errors"])
    assert any("['constructor']" in f["message"] for f in ev_res["errors"])
    assert any("eval()" in f["message"] for f in ev_res["errors"])

    mixed = "\n".join(
        [
            'import kitDefault, { defineScript, building } from "@demo/kit";',
            'const filterObj = { kind: "wall" };',
            "export default defineScript({",
            '  kind: "layout",',
            "  run() { building.wals(); return [kitDefault, filterObj]; }",
            "});",
        ]
    )
    mix_res = lint_agent_script_preflight(
        mixed,
        allowed_imports=["@demo/kit"],
        required_import_from="@demo/kit",
        required_import_symbol="defineScript",
        allowed_kinds=["layout", "route"],
        kit_module="@demo/kit",
        kit_namespaces={"building": ["wall", "walls"]},
    )
    assert mix_res["ok"] is True
    assert any(f["rule"] == "kit" and f["member"] == "wals" for f in mix_res["warnings"])

    pep701 = "x = f'{\n1 + 1\n}'; import cycle_target\n"
    assert [i["specifier"] for i in extract_runtime_imports(pep701, language="python")] == ["cycle_target"]


def test_echomerit_validate_tool_output_contract_parity() -> None:
    from krusch_toolkit import TOOL_OUTPUT_DEFECT_CODES, validate_tool_output_contract

    clean = validate_tool_output_contract(
        {
            "dose": {"value": 50, "unit": "MG"},
            "principal": 100,
            "interest": 25.5,
            "total": 125.5,
            "zero_flag": 0,
            "bool_flag": False,
            "citations": ["[DOC-1]", "[DOC-2]"],
        },
        {
            "required_fields": ["zero_flag", "bool_flag"],
            "numeric_ranges": {"dose": {"min": 10, "max": 100}, "total": {"min": 0}},
            "expected_units": {"dose": "mg"},
            "case_insensitive_units": True,
            "require_citations": {"min_count": 2},
            "sum_consistency": [{"parts": ["principal", "interest"], "total": "total", "tolerance": 1e-6}],
        },
    )
    assert clean["valid"] is True
    assert clean["status"] == "VALID"

    # Python bool must never pass as a numeric field
    bool_num = validate_tool_output_contract(
        {"count": True},
        {"numeric_ranges": {"count": {"min": 0, "max": 10, "integer": True}}},
    )
    assert bool_num["valid"] is False
    assert any(d["code"] == TOOL_OUTPUT_DEFECT_CODES["NON_FINITE_NUMBER"] for d in bool_num["defects"])

    # Missing part in sum_consistency must NOT silently pass
    missing_part = validate_tool_output_contract(
        {"principal": 100, "interest": None, "total": 999},
        {"sum_consistency": [{"parts": ["principal", "interest"], "total": "total"}]},
    )
    assert missing_part["valid"] is False
    assert any(
        d["code"] == TOOL_OUTPUT_DEFECT_CODES["FORMULA_CONSISTENCY_MISMATCH"]
        for d in missing_part["defects"]
    )

    # ReDoS nested quantifier and pattern min_count
    redos = validate_tool_output_contract(
        "hello [SRC-1]",
        {"parse_json": False, "require_citations": {"pattern": "(a+)+$"}},
    )
    assert redos["valid"] is False
    assert any(d["code"] == TOOL_OUTPUT_DEFECT_CODES["INVALID_CONTRACT_REGEX"] for d in redos["defects"])

    one_cite = validate_tool_output_contract(
        "Verified [SRC-1] only.",
        {"parse_json": False, "require_citations": {"pattern": r"\[SRC-\d+\]", "min_count": 2}},
    )
    assert one_cite["valid"] is False
    assert one_cite["defects"][0]["code"] == TOOL_OUTPUT_DEFECT_CODES["MISSING_EVIDENCE_CITATION"]

    two_cites = validate_tool_output_contract(
        "Verified [SRC-1] and [SRC-2].",
        {"parse_json": False, "require_citations": {"pattern": r"\[SRC-\d+\]", "min_count": 2}},
    )
    assert two_cites["valid"] is True

    # Out-of-scope field gate
    oos = validate_tool_output_contract(
        {"meta": {"unsupported": True}},
        {"out_of_scope_field": "meta.unsupported", "refusal_message": "Outside scope."},
    )
    assert oos["valid"] is False
    assert oos["status"] == "OUT_OF_SCOPE_REFUSED"
    assert oos["defects"][0]["code"] == TOOL_OUTPUT_DEFECT_CODES["OUT_OF_SCOPE_QUERY"]
