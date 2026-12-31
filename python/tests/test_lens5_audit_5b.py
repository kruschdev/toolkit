"""Regression tests for Lens 5 Batch 5B (Carbon + Astra R01 P0/P1 fixes)."""

from __future__ import annotations

import asyncio
import importlib
import json
import sys
import types
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from krusch_toolkit import ai, quality_gates, raw_rag, reasoning

decide_mod = importlib.import_module("krusch_toolkit.decide")


# ── 1. raw_rag.py ────────────────────────────────────────────────────────────


def test_raw_rag_preserves_turn_id_zero() -> None:
    s_turn = raw_rag.serialize_conversation_turn(
        {"turn_id": 0, "speaker": "User", "content": "Hello"},
        index=3,
    )
    assert s_turn["turn_id"] == "0"

    s_camel = raw_rag.serialize_conversation_turn(
        {"turnId": 0, "speaker": "User", "content": "World"},
        index=4,
    )
    assert s_camel["turn_id"] == "0"

    s_id = raw_rag.serialize_conversation_turn(
        {"id": 0, "speaker": "User", "content": "Zero"},
        index=5,
    )
    assert s_id["turn_id"] == "0"


def test_raw_rag_logprob_endpoint_url_no_double_v1() -> None:
    captured_urls: list[str] = []

    class _FakeResp:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self) -> bytes:
            return json.dumps(
                {
                    "choices": [
                        {
                            "logprobs": {
                                "content": [
                                    {
                                        "top_logprobs": [
                                            {"token": "yes", "logprob": -0.05},
                                            {"token": "no", "logprob": -3.0},
                                        ]
                                    }
                                ]
                            }
                        }
                    ]
                }
            ).encode("utf-8")

    def _fake_urlopen(req, timeout=4.0):
        captured_urls.append(req.full_url)
        return _FakeResp()

    with patch("urllib.request.urlopen", side_effect=_fake_urlopen):
        raw_rag._score_via_logprob_endpoint(
            "q", "p", endpoint="http://example.invalid/v1", reranker_model="m"
        )
        raw_rag._score_via_logprob_endpoint(
            "q", "p", endpoint="http://example.invalid", reranker_model="m"
        )
        raw_rag._score_via_logprob_endpoint(
            "q",
            "p",
            endpoint="http://example.invalid/v1/chat/completions",
            reranker_model="m",
        )

    assert captured_urls == [
        "http://example.invalid/v1/chat/completions",
        "http://example.invalid/v1/chat/completions",
        "http://example.invalid/v1/chat/completions",
    ]


def test_raw_rag_audit_mutation_stream_blocked_delete_not_effective() -> None:
    report = raw_rag.audit_mutation_stream(
        [
            {"action": "ADD", "id": "m1", "text": "alpha fact"},
            {"action": "DELETE", "target_id": "m1"},
        ],
        explicit_compliance_erase=False,
    )
    assert report["normalized_decisions"][1]["reason"] == "DESTRUCTIVE_DELETE_BLOCKED"
    assert report["normalized_decisions"][1]["effective_write"] is False
    assert report["effective_mutation_count"] == 0
    assert report["noop_or_malformed_mutation_count"] == 1

    erased = raw_rag.audit_mutation_stream(
        [
            {"action": "ADD", "id": "m1", "text": "alpha fact"},
            {"action": "DELETE", "target_id": "m1"},
        ],
        explicit_compliance_erase=True,
    )
    assert erased["effective_mutation_count"] == 1
    assert erased["noop_or_malformed_mutation_count"] == 0


def test_raw_rag_preserves_window_index_zero_in_chronological_sort() -> None:
    # Ranked order has window_index=0 SECOND; with old `or idx`, its order_key became 1
    # and collided with / sorted behind window_index=1 (order_key=0? or idx=1).
    windows = [
        {"window_id": "w_late", "window_index": 2, "text": "alpha " * 20, "token_count": 20, "turn_indices": [2]},
        {"window_id": "w_zero", "window_index": 0, "text": "beta " * 20, "token_count": 20, "turn_indices": [0]},
        {"window_id": "w_mid", "window_index": 1, "text": "gamma " * 20, "token_count": 20, "turn_indices": [1]},
    ]
    res = raw_rag.assemble_reader_evidence(
        windows,
        turns=None,
        max_evidence_tokens=45,
        turn_expansion=False,
        chronological_order=True,
    )
    assert res["budget_policy_triggered"] == "PREFIX_COMPLETE_WINDOWS"
    assert [e["window_id"] for e in res["entries"]] == ["w_zero", "w_late"]
    assert [e["order_key"] for e in res["entries"]] == [0, 2]

    expanded = raw_rag._build_expanded_entries(
        [{"window_id": "w_zero", "window_index": 0, "text": "hello", "turn_indices": [0]}],
        [raw_rag.serialize_conversation_turn("hello", index=0)],
        deduplicate_turns=False,
        chronological_order=True,
    )
    # Put w_zero at idx=1 to verify order_key stays 0 (not overwritten with 1).
    expanded2 = raw_rag._build_expanded_entries(
        [
            {"window_id": "w_two", "window_index": 2, "text": "two", "turn_indices": [1]},
            {"window_id": "w_zero", "window_index": 0, "text": "zero", "turn_indices": [0]},
        ],
        [
            raw_rag.serialize_conversation_turn("zero", index=0),
            raw_rag.serialize_conversation_turn("two", index=1),
        ],
        deduplicate_turns=False,
        chronological_order=False,
    )
    assert [e["order_key"] for e in expanded2] == [2, 0]
    assert expanded[0]["order_key"] == 0


def test_raw_rag_index_deep_copies_inputs_and_retrieved_windows() -> None:
    index = raw_rag.create_raw_rag_index(offline=True, window_tokens=64, overlap_tokens=8)
    turn = {
        "turn_id": "t1",
        "date": "2026-01-01",
        "speaker": "User",
        "phase": 1,
        "content": "Initial secret value Alpha_42",
    }
    index.add_turns([turn])

    # Mutating caller dict must not mutate indexed turn content or phase.
    turn["content"] = "CORRUPTED"
    turn["phase"] = 99
    res1 = index.retrieve("Alpha_42", max_phase=1)
    assert "Alpha_42" in res1["context_text"]
    assert "CORRUPTED" not in res1["context_text"]

    # Mutating nested turn_indices in returned window must not contaminate future retrieves.
    res1["selected_windows"][0]["turn_indices"].append(999)
    res1["selected_windows"][0]["turn_ids"].append("evil")
    res1["selected_windows"][0]["max_phase"] = 99
    res2 = index.retrieve("Alpha_42", max_phase=1)
    assert "Alpha_42" in res2["context_text"]
    assert res2["selected_windows"][0]["turn_indices"] == [0]
    assert res2["selected_windows"][0]["turn_ids"] == ["t1"]


def test_raw_rag_sidecar_auto_id_collision_and_duplicate_rejection() -> None:
    index = raw_rag.create_raw_rag_index(offline=True)
    index.apply_write_proposal({"action": "ADD", "id": "rec_2", "text": "Explicit rec_2 record"})
    index.apply_write_proposal({"action": "ADD", "text": "Auto-assigned first record"})
    ids = [r["id"] for r in index._sidecar_records]
    assert ids[0] == "rec_2"
    assert len(set(ids)) == 2
    assert ids[1] != "rec_2"

    with pytest.raises(ValueError, match="Duplicate sidecar record id"):
        index.apply_write_proposal({"action": "ADD", "id": "rec_2", "text": "Conflicting record"})


def test_raw_rag_add_turns_and_write_proposal_atomic_on_embed_failure() -> None:
    index = raw_rag.create_raw_rag_index(offline=False, window_tokens=64, overlap_tokens=8)
    with patch.object(raw_rag, "embed_batch", return_value=[[1.0] * index.dimensions]):
        index.add_turns([{"turn_id": "t0", "content": "baseline fact", "phase": 1}])

    prev_stats = index.get_stats()
    prev_turns = list(index._raw_turns)
    prev_windows = list(index._windows)
    prev_vectors = dict(index._vector_by_hash)
    prev_sidecar = list(index._sidecar_records)
    prev_mutations = list(index._mutation_log)

    with patch.object(raw_rag, "embed_batch", side_effect=RuntimeError("embed down")):
        with pytest.raises(RuntimeError, match="embed down"):
            index.add_turns([{"turn_id": "t1", "content": "failed turn", "phase": 1}])
        with pytest.raises(RuntimeError, match="embed down"):
            index.apply_write_proposal({"action": "ADD", "id": "n1", "text": "failed sidecar note"})

    assert index.get_stats() == prev_stats
    assert index._raw_turns == prev_turns
    assert index._windows == prev_windows
    assert index._vector_by_hash == prev_vectors
    assert index._sidecar_records == prev_sidecar
    assert index._mutation_log == prev_mutations


def test_raw_rag_compliance_tombstone_excludes_erased_content_and_vectors() -> None:
    index = raw_rag.create_raw_rag_index(offline=True, isolate_phases=False, window_tokens=64, overlap_tokens=8)
    index.apply_write_proposal({"action": "ADD", "id": "erase_me", "text": "ConfidentialSecret_XYZ_999"})
    index.apply_write_proposal({"action": "ADD", "id": "keep_me", "text": "PublicNote_ABC_111"})
    assert index.get_stats()["cached_vectors"] >= 1

    before = index.retrieve("ConfidentialSecret_XYZ_999")
    assert "ConfidentialSecret_XYZ_999" in before["context_text"]

    norm = index.apply_write_proposal(
        {"action": "DELETE", "target_id": "erase_me"},
        explicit_compliance_erase=True,
    )
    assert norm["action"] == "COMPLIANCE_TOMBSTONE"

    after = index.retrieve("ConfidentialSecret_XYZ_999")
    assert "ConfidentialSecret_XYZ_999" not in after["context_text"]
    assert all("ConfidentialSecret_XYZ_999" not in w["text"] for w in index._windows)
    assert all("ConfidentialSecret_XYZ_999" not in str(t) for t in index._raw_turns)
    active_hashes = {w["content_hash"] for w in index._windows}
    assert set(index._vector_by_hash.keys()) == active_hashes


def test_raw_rag_boundary_window_cutoff_preserves_eligible_turns() -> None:
    index = raw_rag.create_raw_rag_index(
        offline=True,
        isolate_phases=False,
        window_tokens=128,
        overlap_tokens=16,
    )
    index.add_turns(
        [
            {
                "turn_id": "early",
                "phase": 1,
                "timestamp": 1000.0,
                "content": "EarlyMarker_100 original configuration",
            },
            {
                "turn_id": "late",
                "phase": 2,
                "timestamp": 2000.0,
                "content": "LateMarker_200 future update",
            },
        ]
    )
    # Confirm both turns are packed inside a single multi-turn window.
    assert len(index._windows) == 1
    assert index._windows[0]["turn_indices"] == [0, 1]

    by_phase = index.retrieve("EarlyMarker_100", max_phase=1)
    assert "EarlyMarker_100" in by_phase["context_text"]
    assert "LateMarker_200" not in by_phase["context_text"]

    by_ts = index.retrieve("EarlyMarker_100", max_timestamp=1500.0)
    assert "EarlyMarker_100" in by_ts["context_text"]
    assert "LateMarker_200" not in by_ts["context_text"]


def test_raw_rag_strict_swap_caps_admissions_to_evictable_unpinned_mass() -> None:
    existing = [
        {"id": "p1", "text": "pinned", "bound": True, "token_count": 40, "score": 0.9},
        {"id": "u1", "text": "unpinned", "token_count": 10, "score": 0.1},
    ]
    incoming = [
        {"id": "new_big", "text": "too big", "token_count": 30, "score": 0.9},
        {"id": "new_fit", "text": "fits", "token_count": 10, "score": 0.8},
    ]
    # Note: row_overhead_tokens=0 so costs match token_count exactly.
    res = raw_rag.displace_evidence_token_neutral(
        existing,
        incoming,
        token_cap=200,
        row_overhead_tokens=0,
        strict_swap=True,
        enforce_hard_cap=True,
    )
    assert res["added_ids"] == ["new_fit"]
    assert res["dropped_ids"] == ["u1"]
    assert res["incoming_tokens"] == 10
    assert res["freed_tokens"] == 10
    assert res["total_tokens"] == 50


def test_raw_rag_constraint_relaxation_excludes_pinned_keys_from_pruning() -> None:
    match_called = False

    def _match(_c: dict) -> list[str]:
        nonlocal match_called
        match_called = True
        return ["should_not_return"]

    res = raw_rag.execute_constraint_relaxation(
        {"units": ["missing_unit"], "topics": ["alive_topic"]},
        match_fn=_match,
        has_postings_fn=lambda k, v: v == "alive_topic",
        posting_keys=("units", "topics"),
        pinned_keys=("units",),
    )
    assert res["ids"] == []
    assert res["exhausted"] is True
    assert "units" not in res["pruned_values"]
    assert res["active_constraints"]["units"] == ["missing_unit"]
    assert match_called is False


def test_raw_rag_topic_dag_iterative_depth_alias_reassign_and_root_merge_guard() -> None:
    # 1. 1,101-node chain must not raise RecursionError
    dag = raw_rag.create_governed_topic_dag(admission_k=5000)
    prev = dag.define_root("node_0")
    for i in range(1, 1101):
        curr = f"node_{i}"
        assert dag.propose_topic(curr, prev, f"u{i}", "b1") == curr
        prev = curr
    assert dag.check_invariants() == []
    rendered = dag.render_tree(max_lines=1200)
    assert len(rendered.splitlines()) == 1101

    # 2. Reassigning alias removes old reverse alias association
    d2 = raw_rag.create_governed_topic_dag()
    d2.define_root("alpha")
    d2.define_root("beta")
    d2.alias_topic("shared_alias", "alpha")
    assert "shared_alias" in d2._topics["alpha"]["aliases"]
    d2.alias_topic("shared_alias", "beta")
    assert "shared_alias" not in d2._topics["alpha"]["aliases"]
    assert "shared_alias" in d2._topics["beta"]["aliases"]
    assert d2.resolve_topic("shared_alias") == "beta"

    # 3. Merging a root into its candidate child must not leave an orphan candidate
    d3 = raw_rag.create_governed_topic_dag()
    d3.define_root("root_topic")
    d3.propose_topic("cand_child", "root_topic", "u1", "b1")
    with pytest.raises(ValueError, match="orphan candidate"):
        d3.merge_topics(["root_topic"], "cand_child")
    assert d3.check_invariants() == []
    assert "root_topic" in d3._topics
    assert d3._topics["cand_child"]["parents"] == {"root_topic"}


# ── 2. ai.py ─────────────────────────────────────────────────────────────────


def test_ai_parse_json_source_order_and_braces_in_strings() -> None:
    assert ai.parse_ai_json('Result: [{"a":1},{"a":2}] done') == [{"a": 1}, {"a": 2}]
    assert ai.parse_ai_json('Output: {"text": "braces } { inside"} end') == {
        "text": "braces } { inside"
    }
    assert ai.parse_ai_json('Prose {bad} then [{"ok": true}]') == [{"ok": True}]


def test_ai_chat_preserves_think_tag_inside_valid_json() -> None:
    payload_text = '{"example":"<think>text</think>"}'
    with patch.object(
        ai, "_chat_openai_compat", new=AsyncMock(return_value=(payload_text, {}))
    ):
        res = asyncio.run(
            ai.chat(
                "sys",
                "user",
                {"provider": "openai", "model": "m", "api_url": "http://example.invalid/v1/chat/completions"},
            )
        )
    assert res == payload_text

    # Leading <think> block before JSON is stripped while inner JSON literal stays intact.
    with patch.object(
        ai,
        "_chat_openai_compat",
        new=AsyncMock(return_value=(f"<think>internal</think>\n{payload_text}", {})),
    ):
        res2 = asyncio.run(
            ai.chat(
                "sys",
                "user",
                {"provider": "openai", "model": "m", "api_url": "http://example.invalid/v1/chat/completions"},
            )
        )
    assert res2 == payload_text


def test_ai_chat_openai_compat_handles_none_content() -> None:
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.json.return_value = {
        "choices": [{"message": {"role": "assistant", "content": None, "tool_calls": []}}],
        "usage": {"prompt_tokens": 1, "completion_tokens": 2},
    }

    fake_client = AsyncMock()
    fake_client.__aenter__.return_value = fake_client
    fake_client.__aexit__.return_value = False
    fake_client.post.return_value = mock_resp

    with patch.object(ai.httpx, "AsyncClient", return_value=fake_client):
        text, usage = asyncio.run(
            ai._chat_openai_compat(
                "sys",
                "user",
                {"provider": "openai", "api_url": "http://example.invalid/v1/chat/completions"},
                "m",
                0.0,
                100,
            )
        )
    assert text == ""
    assert usage == {"input_tokens": 1, "output_tokens": 2}


def test_ai_chat_gemini_uses_header_only_no_query_key() -> None:
    captured: dict = {}
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.json.return_value = {
        "candidates": [{"content": {"parts": [{"text": "ok"}]}, "finishReason": "STOP"}],
        "usageMetadata": {"promptTokenCount": 1, "candidatesTokenCount": 1},
    }

    fake_client = AsyncMock()
    fake_client.__aenter__.return_value = fake_client
    fake_client.__aexit__.return_value = False

    async def _fake_post(url, json=None, headers=None):
        captured["url"] = url
        captured["headers"] = headers
        return mock_resp

    fake_client.post.side_effect = _fake_post

    with patch.object(ai.httpx, "AsyncClient", return_value=fake_client):
        text, _usage = asyncio.run(
            ai._chat_gemini(
                "sys",
                "user",
                {"api_key": "secret-token", "api_url": "http://example.invalid/v1beta"},
                "gemini-2.5-flash",
                0.0,
                100,
            )
        )
    assert text == "ok"
    assert "key=" not in captured["url"]
    assert captured["headers"]["x-goog-api-key"] == "secret-token"


def test_ai_chat_sync_does_not_mask_backend_runtime_error() -> None:
    calls = {"count": 0}

    async def _failing_chat(*_args, **_kwargs):
        calls["count"] += 1
        raise RuntimeError("backend boom")

    async def _runner() -> None:
        with patch.object(ai, "chat", side_effect=_failing_chat):
            with pytest.raises(RuntimeError, match="backend boom"):
                ai.chat_sync("sys", "user", {"provider": "openai", "model": "m"})

    asyncio.run(_runner())
    assert calls["count"] == 1


# ── 3. decide.py ─────────────────────────────────────────────────────────────


def test_decide_url_normalization_no_double_v1() -> None:
    urls: list[str] = []

    def _mock_post(url, _payload, _timeout):
        urls.append(url)
        return {
            "choices": [
                {
                    "message": {"content": "YES"},
                    "logprobs": {
                        "content": [{"top_logprobs": [{"token": "YES", "logprob": -0.01}]}]
                    },
                }
            ]
        }

    decide_mod.decide("s", "q?", endpoint="http://example.invalid/v1", http_post=_mock_post)
    decide_mod.decide("s", "q?", endpoint="http://example.invalid", http_post=_mock_post)
    decide_mod.decide(
        "s", "q?", endpoint="http://example.invalid/v1/chat/completions", http_post=_mock_post
    )
    assert urls == [
        "http://example.invalid/v1/chat/completions",
        "http://example.invalid/v1/chat/completions",
        "http://example.invalid/v1/chat/completions",
    ]


def test_decide_cache_key_includes_fallback_and_deep_copies() -> None:
    calls = {"count": 0}

    def _mock_post(_url, _payload, _timeout):
        calls["count"] += 1
        return {
            "choices": [
                {
                    "message": {"content": "NO"},
                    "logprobs": {
                        "content": [
                            {
                                "top_logprobs": [
                                    {"token": "NO", "logprob": -0.01},
                                    {"token": "YES", "logprob": -5.0},
                                ]
                            }
                        ]
                    },
                }
            ]
        }

    decider = decide_mod.System1Decider(max_cache_size=8, http_post=_mock_post)
    det = decider.decide("doc", "q?", fallback=True)
    assert det["mode"] == "deterministic_fallback"
    assert calls["count"] == 0

    live = decider.decide("doc", "q?", fallback=False)
    assert live["mode"] == "logprobs"
    assert live["choice"] == "NO"
    assert calls["count"] == 1

    # Mutate returned probabilities; cached hit must remain intact.
    orig_no_prob = live["probabilities"]["NO"]
    live["probabilities"]["NO"] = 0.0

    hit = decider.decide("doc", "q?", fallback=False)
    assert hit["cached"] is True
    assert hit["probabilities"]["NO"] == orig_no_prob


def test_decide_missing_choices_never_outrank_low_observed_logprob() -> None:
    res = decide_mod.calibrate_choice_logprobs(
        [{"token": "ALPHA", "logprob": -15.0}],
        ["ALPHA", "BETA"],
    )
    assert res["matched_logprobs"] is True
    assert res["choice"] == "ALPHA"
    assert res["probabilities"]["ALPHA"] == 1.0
    assert res["probabilities"]["BETA"] == 0.0


# ── 4. quality_gates.py ──────────────────────────────────────────────────────


def test_quality_gates_extract_python_imports_with_aliases() -> None:
    src = "import os as sys_os, json as js\nfrom . import helper as h\n"
    imports = quality_gates.extract_runtime_imports(src, language="python")
    specs = {item["specifier"] for item in imports}
    assert {"os", "json", ".helper"}.issubset(specs)


def test_quality_gates_evaluate_import_ratchet_materializes_iterators() -> None:
    graph = {
        "ui/view.py": iter(["db/client.py"]),
        "db/client.py": iter(["ui/view.py"]),
    }
    rules = iter([{"id": "no-ui-db", "from": "ui/", "to": "db/"}])
    res = quality_gates.evaluate_import_ratchet(graph=graph, rules=rules)
    assert res["cycle_groups"] == [["db/client.py", "ui/view.py"]]
    assert res["layer_violations"] == {"no-ui-db": ["ui/view.py -> db/client.py"]}


def test_quality_gates_nearest_rank_percentile_decimal_exact() -> None:
    vals = list(range(1, 101))
    assert quality_gates.compute_nearest_rank_percentile(vals, 0.07) == 7.0
    assert Decimal("0.07") * Decimal(100) == Decimal("7.00")


def test_quality_gates_large_int_bounds_preserved_exact() -> None:
    big_val = (2**53) + 1
    big_max = 2**53
    ok, num = quality_gates._extract_strict_contract_number(big_val)
    assert ok is True
    assert isinstance(num, int)
    assert num == big_val

    res = quality_gates.validate_tool_output_contract(
        {"count": big_val},
        {"numeric_ranges": {"count": {"integer": True, "max": big_max}}},
    )
    assert any(d["code"] == "NUMERIC_OUT_OF_RANGE" for d in res["defects"])

    huge_val = 10**400
    huge_res = quality_gates.validate_tool_output_contract(
        {"count": huge_val},
        {"required_fields": ["count"], "numeric_ranges": {"count": {"integer": True, "max": 10**399}}},
    )
    assert any(d["code"] == "NUMERIC_OUT_OF_RANGE" for d in huge_res["defects"])


# ── 5. reasoning.py ──────────────────────────────────────────────────────────


def test_reasoning_get_engine_cache_keyed_by_checkpoint_and_device() -> None:
    from pathlib import Path

    created: list[tuple[str | None, str]] = []

    fake_mod = types.ModuleType("pre_reasoning")

    def _fake_loader(checkpoint_path=None, device="auto"):
        created.append((checkpoint_path, device))
        return {"ckpt": checkpoint_path, "device": device}

    fake_mod.get_engine = _fake_loader
    expected_a = str(Path("a").resolve())
    expected_b = str(Path("b").resolve())
    with patch.dict(reasoning._engine_cache, {}, clear=True), patch.dict(
        sys.modules, {"pre_reasoning": fake_mod}
    ):
        eng_a = reasoning.get_engine("a", device="cpu")
        eng_b = reasoning.get_engine("b", device="cpu")
        eng_a_again = reasoning.get_engine("a", device="cpu")
        eng_a_cuda = reasoning.get_engine("a", device="cuda")

    assert eng_a["ckpt"] == expected_a
    assert eng_b["ckpt"] == expected_b
    assert eng_a_again is eng_a
    assert eng_a_cuda is not eng_a
    assert len(created) == 3


def test_reasoning_relative_checkpoint_paths_isolated_across_cwds(tmp_path, monkeypatch) -> None:
    created: list[tuple[str | None, str]] = []
    fake_mod = types.ModuleType("pre_reasoning")

    def _fake_loader(checkpoint_path=None, device="auto"):
        created.append((checkpoint_path, device))
        return {"ckpt": checkpoint_path, "device": device}

    fake_mod.get_engine = _fake_loader
    dir1 = tmp_path / "dir1"
    dir2 = tmp_path / "dir2"
    dir1.mkdir()
    dir2.mkdir()
    sentinel = object()

    with patch.dict(reasoning._engine_cache, {("__sentinel__", "cpu"): sentinel}, clear=True), patch.dict(
        sys.modules, {"pre_reasoning": fake_mod}
    ):
        monkeypatch.chdir(dir1)
        eng_1 = reasoning.get_engine("model.pt", device="cpu")
        monkeypatch.chdir(dir2)
        eng_2 = reasoning.get_engine("model.pt", device="cpu")
        assert eng_1 is not eng_2
        assert eng_1["ckpt"] == str((dir1 / "model.pt").resolve())
        assert eng_2["ckpt"] == str((dir2 / "model.pt").resolve())
        assert len(created) == 2


# ── 6. swarm/{db_bridge,architect,director}.py ───────────────────────────────


def test_swarm_db_bridge_lazy_import_and_url_normalization() -> None:
    # Re-importing db_bridge must not call create_engine at import time.
    import importlib
    from krusch_toolkit.swarm import db_bridge as db_mod

    with patch("sqlalchemy.create_engine") as mock_create:
        importlib.reload(db_mod)
        assert mock_create.call_count == 0
        assert db_mod.db_bridge._instance is None

    # URL normalization selects postgresql+psycopg2 when psycopg is absent and psycopg2 exists.
    def _fake_find_spec(name: str):
        if name == "psycopg":
            return None
        if name == "psycopg2":
            return object()
        return None

    with patch("importlib.util.find_spec", side_effect=_fake_find_spec):
        assert (
            db_mod._normalize_database_url("postgres://u:p@example.invalid:5432/appdb")
            == "postgresql+psycopg2://u:p@example.invalid:5432/appdb"
        )
        with patch.object(db_mod, "create_engine") as mock_create, patch.object(
            db_mod, "sessionmaker"
        ), patch.dict("os.environ", {"DATABASE_URL": ""}, clear=False):
            db_mod.DBBridge(
                config={
                    "db_host": "example.invalid",
                    "db_port": 5432,
                    "db_user": "app",
                    "db_password": "p@ss:word/1",
                    "db_name": "appdb",
                }
            )
            built_url = mock_create.call_args.args[0]
            assert built_url.drivername == "postgresql+psycopg2"
            assert built_url.password == "p@ss:word/1"


def _make_swarm_optional_stubs() -> dict[str, types.ModuleType]:
    openai_mod = types.ModuleType("openai")

    class _StubAsyncOpenAI:
        pass

    openai_mod.AsyncOpenAI = _StubAsyncOpenAI
    psdd_mod = types.ModuleType("krusch_toolkit.swarm.psdd")
    psdd_mod.psdd_engine = SimpleNamespace(evaluate_blueprint=lambda _bp: {"status": "SAFE"})
    return {
        "openai": openai_mod,
        "krusch_toolkit.swarm.psdd": psdd_mod,
    }


def test_swarm_architect_tool_retry_closes_client_and_no_side_effect_commit() -> None:
    import hashlib

    with patch.dict(sys.modules, _make_swarm_optional_stubs()):
        from krusch_toolkit.swarm import architect

        importlib.reload(architect)
        from krusch_toolkit.swarm.blueprint_schema import ContextualConstraint

        valid_blueprint = {
            "task_goal": "Build app",
            "phase_graph": [
                {
                    "phase_order": 0,
                    "phase_name": "p1",
                    "components": [],
                }
            ],
            "global_constraints": [],
        }
        captured_kwargs: dict = {}
        recorded_messages_snapshots: list[list] = []
        closed = {"flag": False}

        resp_invalid = SimpleNamespace(
            choices=[
                SimpleNamespace(
                    message=SimpleNamespace(
                        role="assistant",
                        content=None,
                        tool_calls=[
                            SimpleNamespace(
                                id="call_bad_1",
                                function=SimpleNamespace(arguments="{not-json"),
                            )
                        ],
                    )
                )
            ]
        )
        resp_valid = SimpleNamespace(
            choices=[
                SimpleNamespace(
                    message=SimpleNamespace(
                        role="assistant",
                        content=None,
                        tool_calls=[
                            SimpleNamespace(
                                id="call_ok_2",
                                function=SimpleNamespace(arguments=json.dumps(valid_blueprint)),
                            )
                        ],
                    )
                )
            ]
        )

        class _FakeCompletions:
            def __init__(self):
                self._idx = 0

            async def create(self, **kwargs):
                recorded_messages_snapshots.append(list(kwargs["messages"]))
                out = resp_invalid if self._idx == 0 else resp_valid
                self._idx += 1
                return out

        class _FakeClient:
            def __init__(self, **kwargs):
                captured_kwargs.update(kwargs)
                self.chat = SimpleNamespace(completions=_FakeCompletions())

            async def close(self):
                closed["flag"] = True

        with patch.object(architect, "AsyncOpenAI", _FakeClient), patch.object(
            architect.psdd_engine, "evaluate_blueprint", return_value={"status": "SAFE"}
        ), patch.object(architect.db_bridge, "commit_blueprint") as mock_commit:
            bp = asyncio.run(
                architect.draft_architecture(
                    "Build app",
                    [ContextualConstraint(source_persona="sec", rule="no leaks")],
                    {
                        "api_url": "http://example.invalid/v1/chat/completions",
                        "api_key": "k123",
                        "model": "test-model",
                    },
                )
            )
            assert mock_commit.call_count == 0

            # Explicit commit=True uses deterministic sha256 task_id
            bp2 = asyncio.run(
                architect.draft_architecture(
                    "Build app",
                    [ContextualConstraint(source_persona="sec", rule="no leaks")],
                    {
                        "api_url": "http://example.invalid/v1/chat/completions",
                        "api_key": "k123",
                        "model": "test-model",
                    },
                    commit=True,
                )
            )
            expected_id = f"task_{hashlib.sha256(b'Build app').hexdigest()[:8]}"
            assert bp2 is not None
            assert mock_commit.call_count == 1
            assert mock_commit.call_args.args[0] == expected_id

    assert bp is not None
    assert closed["flag"] is True
    assert captured_kwargs["base_url"] == "http://example.invalid/v1"
    assert captured_kwargs["api_key"] == "k123"
    # Second request must carry a matching role="tool" message for call_bad_1.
    assert len(recorded_messages_snapshots) >= 2
    assert any(
        isinstance(m, dict)
        and m.get("role") == "tool"
        and m.get("tool_call_id") == "call_bad_1"
        for m in recorded_messages_snapshots[1]
    )


def test_swarm_director_sole_persistence_owner_and_test_mode_no_commit() -> None:
    with patch.dict(sys.modules, _make_swarm_optional_stubs()):
        from krusch_toolkit.swarm import architect, director

        importlib.reload(architect)
        importlib.reload(director)
        from krusch_toolkit.swarm.blueprint_schema import BlueprintState

        fake_bp = BlueprintState(task_goal="goal", phase_graph=[], global_constraints=[])

        with patch.object(director, "load_project_config", return_value={}), patch.object(
            director.db_bridge, "init_db"
        ), patch.object(
            director, "generate_constraints", new=AsyncMock(return_value=[])
        ), patch.object(
            director, "draft_architecture", new=AsyncMock(return_value=fake_bp)
        ) as mock_draft, patch.object(
            director.db_bridge, "commit_blueprint", return_value=True
        ) as mock_commit:
            assert asyncio.run(director.run_swarm_lifecycle("goal", test_mode=True)) is True
            assert mock_commit.call_count == 0
            assert mock_draft.call_args.kwargs.get("commit") is False

            assert asyncio.run(director.run_swarm_lifecycle("goal", test_mode=False)) is True
            assert mock_commit.call_count == 1
            assert mock_draft.call_args.kwargs.get("commit") is False


# ── 7. R02 Regression Tests (Batch 5B: raw_rag, decide, architect, director) ─


def test_raw_rag_r02_stable_turn_ids_unified_reservation_and_sidecar_provenance() -> None:
    index = raw_rag.create_raw_rag_index(offline=True, isolate_phases=False, window_tokens=128, overlap_tokens=16)
    index.add_turns(["raw zero", "raw one", {"turn_id": "rec_1", "content": "RawTurnSentinel_KeepMe"}])

    # Auto turn IDs are stamped stably onto turns and never renumber onto tombstoned IDs
    assert index._serialized_turns[0]["turn_id"] == "turn_0"
    assert index._serialized_turns[1]["turn_id"] == "turn_1"

    # Unified ID reservation rejects explicit sidecar ADD colliding with raw turn_id ("rec_1" or "turn_0")
    with pytest.raises(ValueError, match="Duplicate sidecar record id"):
        index.apply_write_proposal({"action": "ADD", "id": "rec_1", "text": "colliding sidecar"})
    with pytest.raises(ValueError, match="Duplicate sidecar record id"):
        index.apply_write_proposal({"action": "ADD", "id": "turn_0", "text": "colliding raw auto id"})

    # Auto-assigned sidecar skips "rec_1" because raw turn already owns it
    index.apply_write_proposal({"action": "ADD", "text": "auto sidecar note"})
    assert index._sidecar_records[0]["id"] == "rec_2"

    # Even if a colliding sidecar record is injected alongside a raw turn sharing id "rec_1",
    # erasing the sidecar removes ONLY the sidecar turn and leaves the raw turn intact.
    index._raw_turns.append({"turn_id": "rec_1", "date": "unknown", "speaker": "MemoryNote", "content": "SidecarOnlySecret"})
    index._turn_is_sidecar.append(True)
    index._sidecar_records.append({"id": "rec_1", "text": "SidecarOnlySecret", "supersedes_id": None})
    chunked = raw_rag.chunk_conversation_windows(
        index._raw_turns,
        window_tokens=index.window_tokens,
        overlap_tokens=index.overlap_tokens,
        isolate_phases=index.isolate_phases,
        id_prefix=index.id_prefix,
    )
    index._serialized_turns = chunked["serialized_turns"]
    index._turn_token_spans = chunked["turn_token_spans"]
    index._windows = chunked["windows"]
    index._embed_missing_windows()

    norm = index.apply_write_proposal(
        {"action": "DELETE", "target_id": "rec_1"},
        explicit_compliance_erase=True,
    )
    assert norm["action"] == "COMPLIANCE_TOMBSTONE"
    assert all("SidecarOnlySecret" not in str(t) for t in index._raw_turns)
    assert any("RawTurnSentinel_KeepMe" in str(t) for t in index._raw_turns)
    res = index.retrieve("RawTurnSentinel_KeepMe")
    assert "RawTurnSentinel_KeepMe" in res["context_text"]


def test_raw_rag_r02_erasure_redacts_mutation_log_and_preserves_audit_metadata() -> None:
    index = raw_rag.create_raw_rag_index(offline=True)
    index.apply_write_proposal({"action": "ADD", "id": "sec_1", "text": "TopSecretErasable_777"})
    # Duplicate proposal creates a NONE entry referencing sec_1
    dup = index.apply_write_proposal({"action": "ADD", "text": "TopSecretErasable_777"})
    assert dup["reason"] == "NOOP_IDENTICAL_TEXT"
    index.apply_write_proposal({"action": "ADD", "id": "pub_1", "text": "PublicNote_888"})

    erased = index.apply_write_proposal(
        {"action": "DELETE", "target_id": "sec_1"},
        explicit_compliance_erase=True,
    )
    assert erased["action"] == "COMPLIANCE_TOMBSTONE"
    assert all("TopSecretErasable_777" not in str(m) for m in index._mutation_log)
    # Audit metadata retained
    sec_entries = [m for m in index._mutation_log if m.get("record_id") == "sec_1" or m.get("target_id") == "sec_1"]
    assert len(sec_entries) >= 3
    assert any(m.get("redacted") is True and m.get("action") == "ADD" and m.get("text") == "" for m in sec_entries)
    assert any(m.get("action") == "COMPLIANCE_TOMBSTONE" for m in sec_entries)
    # Unrelated record remains intact
    assert any(m.get("record_id") == "pub_1" and m.get("text") == "PublicNote_888" for m in index._mutation_log)


def test_raw_rag_r02_falsy_id_zero_parity_between_audit_and_index() -> None:
    decisions = [
        {"action": "ADD", "new_id": 0, "text": "ZeroIdFact_42"},
        {"action": "DELETE", "target_id": 0},
    ]
    report = raw_rag.audit_mutation_stream(decisions, explicit_compliance_erase=True)
    assert report["effective_mutation_count"] == 1
    assert report["noop_or_malformed_mutation_count"] == 0

    index = raw_rag.create_raw_rag_index(offline=True)
    add_res = index.apply_write_proposal(decisions[0], explicit_compliance_erase=True)
    assert add_res["action"] == "ADD"
    assert index._sidecar_records[0]["id"] == "0"
    del_res = index.apply_write_proposal(decisions[1], explicit_compliance_erase=True)
    assert del_res["action"] == "COMPLIANCE_TOMBSTONE"
    assert del_res["effective_write"] is True
    assert all("ZeroIdFact_42" not in str(m) for m in index._mutation_log)


def test_raw_rag_r02_boundary_window_clips_turn_to_original_window_bounds() -> None:
    index = raw_rag.create_raw_rag_index(
        offline=True,
        isolate_phases=False,
        window_tokens=40,
        overlap_tokens=8,
    )
    long_phase1 = " ".join(f"w{i}" for i in range(180))
    index.add_turns(
        [
            {"turn_id": "p1", "phase": 1, "timestamp": 1000.0, "content": long_phase1},
            {"turn_id": "p2", "phase": 2, "timestamp": 2000.0, "content": "FutureLeak_999 tail content"},
        ]
    )
    # Find the boundary window overlapping both p1 and p2
    boundary_wins = [w for w in index._windows if set(w["turn_indices"]) == {0, 1}]
    assert boundary_wins, "expected a multi-turn boundary window"
    bw = boundary_wins[0]
    p1_span = index._turn_token_spans[0]
    expected_p1_tokens = min(bw["end_token"], p1_span[1]) - max(bw["start_token"], p1_span[0])
    assert expected_p1_tokens < 40

    res = index.retrieve("w175", max_phase=1, turn_expansion=False)
    assert "FutureLeak_999" not in res["context_text"]
    matched_bw = [w for w in res["selected_windows"] if w["window_id"] == bw["window_id"]]
    assert matched_bw
    assert matched_bw[0]["token_count"] == expected_p1_tokens
    assert raw_rag.estimate_token_count(matched_bw[0]["text"]) == expected_p1_tokens


def test_decide_r02_mock_llm_key_and_no_caching_transient_fallback() -> None:
    decider = decide_mod.System1Decider(max_cache_size=8)
    with patch.dict("os.environ", {"MOCK_LLM": "1", "CI": "", "MOCK_LLM_FORCE_DETERMINISTIC": ""}, clear=False):
        k_mock = decider._make_key("doc", "q?", ("YES", "NO"), {"http_post": None})
        res_mock = decider.decide("doc", "q?")
        assert res_mock["mode"] == "deterministic_fallback"
        assert k_mock in decider._cache

    with patch.dict("os.environ", {"MOCK_LLM": "0", "CI": "", "MOCK_LLM_FORCE_DETERMINISTIC": ""}, clear=False):
        k_live = decider._make_key("doc", "q?", ("YES", "NO"), {"http_post": None})
        assert k_mock != k_live

    # Transient failure on a live call must NOT be cached under the live key
    attempts = {"count": 0}

    def _flaky_post(_url, _payload, _timeout):
        attempts["count"] += 1
        if attempts["count"] == 1:
            raise ConnectionError("transient blip")
        return {
            "choices": [
                {
                    "message": {"content": "YES"},
                    "logprobs": {"content": [{"top_logprobs": [{"token": "YES", "logprob": -0.01}]}]},
                }
            ]
        }

    live_decider = decide_mod.System1Decider(max_cache_size=8, http_post=_flaky_post)
    with patch.dict("os.environ", {"MOCK_LLM": "0", "CI": "", "MOCK_LLM_FORCE_DETERMINISTIC": ""}, clear=False):
        r1 = live_decider.decide("doc", "q?")
        assert r1["mode"] == "deterministic_fallback"
        assert len(live_decider._cache) == 0

        r2 = live_decider.decide("doc", "q?")
        assert r2["mode"] == "logprobs"
        assert r2["cached"] is False
        assert attempts["count"] == 2

        r3 = live_decider.decide("doc", "q?")
        assert r3["cached"] is True
        assert attempts["count"] == 2


def test_swarm_architect_r02_wrong_shape_json_retries_and_commit_failure_propagates() -> None:
    with patch.dict(sys.modules, _make_swarm_optional_stubs()):
        architect = importlib.import_module("krusch_toolkit.swarm.architect")
        importlib.reload(architect)
        from krusch_toolkit.swarm.blueprint_schema import ContextualConstraint

        valid_bp = {
            "task_goal": "Goal",
            "phase_graph": [{"phase_order": 0, "phase_name": "p1", "components": []}],
            "global_constraints": [],
        }
        responses = [
            SimpleNamespace(
                choices=[
                    SimpleNamespace(
                        message=SimpleNamespace(
                            role="assistant",
                            content=None,
                            tool_calls=[
                                SimpleNamespace(
                                    id="call_list",
                                    function=SimpleNamespace(arguments="[{}]"),
                                )
                            ],
                        )
                    )
                ]
            ),
            SimpleNamespace(
                choices=[
                    SimpleNamespace(
                        message=SimpleNamespace(
                            role="assistant",
                            content="[{}]",
                            tool_calls=None,
                        )
                    )
                ]
            ),
            SimpleNamespace(
                choices=[
                    SimpleNamespace(
                        message=SimpleNamespace(
                            role="assistant",
                            content=None,
                            tool_calls=[
                                SimpleNamespace(
                                    id="call_ok",
                                    function=SimpleNamespace(arguments=json.dumps(valid_bp)),
                                )
                            ],
                        )
                    )
                ]
            ),
        ]

        class _SeqClient:
            def __init__(self, **_kwargs):
                self._i = 0
                self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

            async def _create(self, **_kwargs):
                out = responses[self._i]
                self._i += 1
                return out

            async def close(self):
                return None

        with patch.object(architect, "AsyncOpenAI", _SeqClient), patch.object(
            architect.psdd_engine, "evaluate_blueprint", return_value={"status": "SAFE"}
        ), patch.object(architect.db_bridge, "commit_blueprint", return_value=True):
            bp = asyncio.run(
                architect.draft_architecture(
                    "Goal",
                    [ContextualConstraint(source_persona="sec", rule="no leaks")],
                    {"api_url": "http://example.invalid/v1"},
                    max_retries=3,
                    commit=False,
                )
            )
            assert bp is not None

        # commit=True returning False must propagate failure (return None)
        class _AlwaysOkClient:
            def __init__(self, **_kwargs):
                self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

            async def _create(self, **_kwargs):
                return responses[2]

            async def close(self):
                return None

        with patch.object(architect, "AsyncOpenAI", _AlwaysOkClient), patch.object(
            architect.psdd_engine, "evaluate_blueprint", return_value={"status": "SAFE"}
        ), patch.object(architect.db_bridge, "commit_blueprint", return_value=False) as mock_commit:
            failed = asyncio.run(
                architect.draft_architecture(
                    "Goal",
                    [ContextualConstraint(source_persona="sec", rule="no leaks")],
                    {"api_url": "http://example.invalid/v1"},
                    commit=True,
                )
            )
            assert mock_commit.call_count == 1
            assert failed is None


def test_swarm_director_r02_env_precedence_and_test_mode_skips_init_db() -> None:
    with patch.dict(sys.modules, _make_swarm_optional_stubs()):
        architect = importlib.import_module("krusch_toolkit.swarm.architect")
        director = importlib.import_module("krusch_toolkit.swarm.director")
        importlib.reload(architect)
        importlib.reload(director)
        from krusch_toolkit.swarm.blueprint_schema import BlueprintState

        fake_bp = BlueprintState(task_goal="goal", phase_graph=[], global_constraints=[])

        with patch.dict(
            "os.environ",
            {"OLLAMA_OPENAI_URL": "http://env-host:11434/v1/chat/completions", "AGENT_API_KEY": "env-key-1"},
            clear=False,
        ), patch.object(director, "load_project_config", return_value={}), patch.object(
            director.db_bridge, "init_db"
        ) as mock_init_db, patch.object(
            director, "generate_constraints", new=AsyncMock(return_value=[])
        ), patch.object(
            director, "draft_architecture", new=AsyncMock(return_value=fake_bp)
        ) as mock_draft, patch.object(
            director.db_bridge, "commit_blueprint", return_value=True
        ) as mock_commit:
            assert asyncio.run(director.run_swarm_lifecycle("goal", test_mode=True)) is True
            assert mock_init_db.call_count == 0
            assert mock_commit.call_count == 0
            llm_cfg = mock_draft.call_args.args[2]
            assert llm_cfg["agent_base_url"] == "http://env-host:11434/v1"
            assert llm_cfg["agent_api_key"] == "env-key-1"

            # Explicit config overrides env vars
            with patch.object(
                director,
                "load_project_config",
                return_value={"ai_api_url": "http://cfg-host:9999/v1/chat/completions", "ai_api_key": "cfg-key"},
            ):
                assert asyncio.run(director.run_swarm_lifecycle("goal", test_mode=False)) is True
                assert mock_init_db.call_count == 1
                assert mock_commit.call_count == 1
                cfg_llm = mock_draft.call_args.args[2]
                assert cfg_llm["agent_base_url"] == "http://cfg-host:9999/v1"
                assert cfg_llm["agent_api_key"] == "cfg-key"


def test_reasoning_resolve_checkpoint_path_resolves_symlinks_before_dotdot(tmp_path) -> None:
    rel_a = tmp_path / "releases" / "teamA" / "v2"
    rel_b = tmp_path / "releases" / "teamB" / "v2"
    rel_a.mkdir(parents=True)
    rel_b.mkdir(parents=True)
    model_a = tmp_path / "releases" / "teamA" / "model.pt"
    model_b = tmp_path / "releases" / "teamB" / "model.pt"
    model_a.write_bytes(b"a")
    model_b.write_bytes(b"b")
    link_a = tmp_path / "teamA"
    link_b = tmp_path / "teamB"
    link_a.symlink_to(rel_a)
    link_b.symlink_to(rel_b)

    path_a = str(link_a / ".." / "model.pt")
    path_b = str(link_b / ".." / "model.pt")

    fake_pre = types.ModuleType("pre_reasoning")
    created: list[str | None] = []

    def _fake_get_engine(checkpoint_path=None, device="auto"):
        created.append(checkpoint_path)
        return SimpleNamespace(ckpt=checkpoint_path, device=device)

    fake_pre.get_engine = _fake_get_engine

    with patch.dict(sys.modules, {"pre_reasoning": fake_pre}), patch.dict(
        reasoning._engine_cache, {}, clear=True
    ):
        eng_a = reasoning.get_engine(checkpoint_path=path_a, device="cpu")
        eng_b = reasoning.get_engine(checkpoint_path=path_b, device="cpu")
        assert eng_a is not eng_b
        assert eng_a.ckpt == str(model_a.resolve())
        assert eng_b.ckpt == str(model_b.resolve())
        assert created == [str(model_a.resolve()), str(model_b.resolve())]


def test_raw_rag_add_turns_prereserves_explicit_ids_and_rejects_collisions_atomically() -> None:
    index = raw_rag.create_raw_rag_index(offline=True, window_tokens=64, overlap_tokens=8)
    index.add_turns(
        [
            {"turn_id": "external", "content": "imported"},
            "second",
            {"turn_id": "turn_0", "content": "zero"},
        ]
    )
    ids = [ser["turn_id"] for ser in index._serialized_turns]
    assert len(ids) == 3
    assert len(set(ids)) == 3
    assert ids[0] == "external"
    assert ids[2] == "turn_0"
    assert ids[1] == "turn_1"

    # Seed a sidecar record and a tombstoned id
    index.apply_write_proposal({"action": "ADD", "id": "sc_active", "text": "active sidecar"})
    index.apply_write_proposal({"action": "ADD", "id": "sc_erased", "text": "erase me"})
    index.apply_write_proposal(
        {"action": "DELETE", "target_id": "sc_erased"},
        explicit_compliance_erase=True,
    )

    prev_stats = index.get_stats()
    prev_turns = list(index._raw_turns)
    prev_serialized = list(index._serialized_turns)
    prev_next_seq = index._next_turn_seq
    prev_windows = list(index._windows)
    prev_vectors = dict(index._vector_by_hash)

    for bad_batch in (
        [{"turn_id": "turn_0", "content": "dup existing"}],
        [{"turn_id": "sc_active", "content": "collides sidecar"}],
        [{"turn_id": "sc_erased", "content": "collides tombstone"}],
        [{"turn_id": "dup_in_batch", "content": "one"}, {"turn_id": "dup_in_batch", "content": "two"}],
        ["auto_ok", {"turn_id": "dup_in_batch", "content": "one"}, {"turn_id": "dup_in_batch", "content": "two"}],
    ):
        with pytest.raises(ValueError, match="Duplicate turn_id"):
            index.add_turns(bad_batch)
        assert index.get_stats() == prev_stats
        assert index._raw_turns == prev_turns
        assert index._serialized_turns == prev_serialized
        assert index._next_turn_seq == prev_next_seq
        assert index._windows == prev_windows
        assert index._vector_by_hash == prev_vectors
