"""Parity and edge-case tests for the 4 harvested KITE patterns in krusch_toolkit.raw_rag."""

from __future__ import annotations

import pytest

import krusch_toolkit
from krusch_toolkit.raw_rag import (
    KITE_CANONICAL_REFUSAL,
    KITE_DEFAULT_RELAX_ORDER,
    KITE_POSTPROC_RULES,
    ChannelLedger,
    GovernedTopicDag,
    apply_epistemic_postproc,
    build_document_frequency_index,
    create_channel_ledger,
    create_governed_topic_dag,
    displace_evidence_token_neutral,
    evaluate_premise_gate,
    execute_constraint_relaxation,
    has_relative_time_phrase,
    normalize_vocab_code,
    propose_entity_merges,
    render_dual_date_fact,
    stem_lexical_tokens,
)


def test_root_barrel_reexports_all_kite_patterns() -> None:
    expected = (
        "KITE_CANONICAL_REFUSAL",
        "KITE_POSTPROC_RULES",
        "KITE_DEFAULT_RELAX_ORDER",
        "stem_lexical_tokens",
        "build_document_frequency_index",
        "evaluate_premise_gate",
        "apply_epistemic_postproc",
        "ChannelLedger",
        "create_channel_ledger",
        "displace_evidence_token_neutral",
        "has_relative_time_phrase",
        "execute_constraint_relaxation",
        "render_dual_date_fact",
        "normalize_vocab_code",
        "GovernedTopicDag",
        "create_governed_topic_dag",
        "propose_entity_merges",
    )
    for name in expected:
        assert hasattr(krusch_toolkit, name), f"Missing root export: {name}"
    assert KITE_CANONICAL_REFUSAL == "No information"
    assert KITE_POSTPROC_RULES == ("premise", "hedge")
    assert KITE_DEFAULT_RELAX_ORDER[0] == "grep"


def test_premise_gate_and_stemming_parity() -> None:
    assert stem_lexical_tokens("Henderson moved to Tokyo") == ["hender", "moved", "tokyo"]
    assert stem_lexical_tokens("东京塔很美") == ["东京", "京塔", "塔很", "很美"]

    idx = build_document_frequency_index(
        [
            "Dana manages the Henderson account.",
            {"content": "Marcus visited Tokyo on Tuesday."},
        ]
    )
    assert idx["doc_count"] == 2
    assert idx["by_token"]["hender"] == 1

    absent = evaluate_premise_gate("When did Zephyrus acquire Acme Corp?", idx)
    assert absent["premise_risk"] is True
    assert "Zephyrus" in absent["absent_subjects"]
    assert absent["stood_down_reason"] is None

    possessive = evaluate_premise_gate("Elena's laptop broke when?", idx)
    assert possessive["premise_risk"] is True
    assert possessive["absent_subjects"] == ["Elena"]

    known_with_time = evaluate_premise_gate("What happened with Henderson in November?", idx)
    assert known_with_time["premise_risk"] is False

    spec = evaluate_premise_gate("Would Marcus enjoy Hemingway?", idx, intent="speculative")
    assert spec["premise_risk"] is False
    assert spec["stood_down_reason"] == "speculative_intent"

    advice = evaluate_premise_gate("Can you recommend a Kyoto hotel for Marcus?", idx)
    assert advice["premise_risk"] is False
    assert advice["stood_down_reason"] == "advice_question"


def test_apply_epistemic_postproc_rules_and_fail_closed() -> None:
    with pytest.raises(ValueError, match="unknown post-processing rule"):
        apply_epistemic_postproc("q", "a", rules="premise,bogus")

    prem = apply_epistemic_postproc(
        "Where is Zephyrus located?",
        "Zephyrus is headquartered in Austin.",
        premise_gate={"subjects": ["Zephyrus"], "absent_subjects": ["Zephyrus"], "premise_risk": True},
        rules="premise,hedge",
    )
    assert prem["refused_by_postproc"] is True
    assert prem["answer"] == KITE_CANONICAL_REFUSAL
    assert prem["fired"][0]["rule"] == "premise_refusal"

    hedge = apply_epistemic_postproc(
        "What is the quarterly revenue?",
        "The quarterly revenue was probably $12M, although there is no evidence of the exact revenue figure in the logs.",
        rules=("hedge",),
    )
    assert hedge["refused_by_postproc"] is True
    assert hedge["answer"] == KITE_CANONICAL_REFUSAL
    assert hedge["fired"][0]["rule"] == "hedge_refusal"

    stand_down = apply_epistemic_postproc(
        "Where is Zephyrus located?",
        "Austin.",
        premise_gate={"subjects": ["Zephyrus"], "absent_subjects": ["Zephyrus"], "premise_risk": True},
        allow_refusal=False,
    )
    assert stand_down["refused_by_postproc"] is False
    assert stand_down["answer"] == "Austin."


def test_channel_ledger_and_token_neutral_displacement() -> None:
    ledger = create_channel_ledger(subset_channels=("bound_rows",))
    assert isinstance(ledger, ChannelLedger)
    ledger.charge("symbolic_rows", compact=120, real=180, count=4)
    ledger.charge("lexical_rows", compact=80, real=110, count=3)
    ledger.charge("bound_rows", compact=60, real=90, count=2)
    ledger.record_call("answer", "Answer with evidence rows.")
    ledger.record_call("round2_answer", "Answer with expanded second round evidence rows and context.")
    ledger.note("premise", {"risk": False})

    snap = ledger.snapshot()
    assert snap["compact_total"] == 200
    assert snap["real_total"] == 290
    assert snap["call_total"] == 2
    assert snap["channels"]["bound_rows"]["compact"] == 60

    existing = [
        {"id": "f1", "text": "pinned anchor", "score": 0.1, "bound": True, "token_count": 20, "date": "2026-01-01"},
        {"id": "f2", "text": "weak tail", "score": 0.2, "token_count": 22, "date": "2026-01-05"},
        {"id": "f3", "text": "medium hit", "score": 0.5, "token_count": 22, "date": "2026-01-10"},
        {"id": "f4", "text": "strong hit", "score": 0.9, "token_count": 22, "date": "2026-01-15"},
    ]
    incoming = [
        {"id": "f5", "text": "targeted round2", "score": 0.8, "token_count": 22, "date": "2026-01-03"},
        {"id": "f5", "text": "duplicate incoming", "score": 0.8, "token_count": 22, "date": "2026-01-03"},
    ]
    res = displace_evidence_token_neutral(
        existing,
        incoming,
        token_cap=120,
        strict_swap=True,
        chronological_order=True,
    )
    assert res["added_ids"] == ["f5"]
    assert res["dropped_ids"] == ["f2"]
    assert res["freed_tokens"] == 30
    assert res["incoming_tokens"] == 30
    assert res["total_tokens"] == 118
    assert [r["id"] for r in res["rows"]] == ["f1", "f5", "f3", "f4"]


def test_constraint_relaxation_and_dual_date_rendering() -> None:
    constraints = {
        "units": ["s1"],
        "topics": [{"code": "travel", "closure": False}, {"code": "dead_topic", "closure": True}],
        "grep": "unmatched",
        "who": ["alice"],
    }

    def _has_postings(key: str, val: object) -> bool:
        if key == "topics" and isinstance(val, dict):
            return val.get("code") == "travel"
        return True

    def _match(c: dict) -> list[str]:
        if "s1" not in (c.get("units") or ()):
            return []
        if c.get("grep"):
            return []
        topics = c.get("topics") or ()
        if not any(isinstance(t, dict) and t.get("code") == "travel" and t.get("closure") is True for t in topics):
            return []
        return ["s1F1", "s1F2"]

    res = execute_constraint_relaxation(constraints, match_fn=_match, has_postings_fn=_has_postings)
    assert res["ids"] == ["s1F1", "s1F2"]
    assert res["exhausted"] is False
    assert len(res["pruned_values"]["topics"]) == 1
    assert "grep" in res["relaxed_keys"]
    assert "topics" in res["relaxed_keys"]
    assert res["active_constraints"]["units"] == ["s1"]

    # Guardrail against relaxing last anchor
    full_scan = False

    def _match_empty(c: dict) -> list[str]:
        nonlocal full_scan
        if not c.get("grep"):
            full_scan = True
        return []

    guarded = execute_constraint_relaxation({"grep": "missing", "who": ["alice"]}, match_fn=_match_empty)
    assert full_scan is False
    assert guarded["exhausted"] is True

    assert has_relative_time_phrase("Visited last Tuesday.") is True
    assert has_relative_time_phrase("Lives in Kyoto.") is False
    rendered = render_dual_date_fact(
        {
            "id": "s3F2",
            "src": ["s3L4"],
            "event_date": "2026-05-12",
            "session_date": "2026-05-19",
            "speaker": "assistant\nline",
            "text": "You visited Kyoto last week.",
        },
        dual_date=True,
        speaker_label=True,
        max_speaker_chars=20,
    )
    assert rendered["dual_date_applied"] is True
    assert "[event: 2026-05-12 | said: 2026-05-19]" in rendered["rendered"]
    assert "assistant line: You visited Kyoto last week." in rendered["rendered"]


def test_governed_topic_dag_and_entity_digit_guard() -> None:
    dag = create_governed_topic_dag(admission_k=2, promote_units=3, promote_buckets=2)
    assert isinstance(dag, GovernedTopicDag)
    dag.define_root("travel")
    assert dag.propose_topic("hotels", "missing_root", "u1", "2026-01") is None
    assert dag.propose_topic("flights", "travel", "u1", "2026-01") == "flights"
    assert dag.propose_topic("flight_deals", "travel", "u1", "2026-01") == "flight_deals"
    assert dag.propose_topic("trains", "travel", "u1", "2026-01") == "travel"

    dag.propose_topic("flights", "travel", "u2", "2026-01")
    dag.propose_topic("flights", "travel", "u3", "2026-02")
    assert dag.run_promotion_pass() == ["flights"]
    assert dag.downset("travel", include_candidates=False) == ["flights", "travel"]

    dag.propose_topic("hotel", "travel", "u2", "2026-01")
    dag.propose_topic("hotel_booking", "travel", "u3", "2026-02")
    assert ("hotel", "hotel_booking") in dag.propose_topic_merges(min_shared=2)
    rewrite = dag.merge_topics(["hotel_booking"], "hotel")
    assert rewrite == {"hotel_booking": "hotel"}
    assert dag.resolve_topic("hotel_booking") == "hotel"
    assert dag.check_invariants() == []

    proposals = propose_entity_merges(
        [
            "rtx_3060",
            "rtx_3070",
            "gpt_4",
            "gpt_5",
            "acmedev",
            "acmedav",
            "henderson",
            "henderson_account",
            "ca",
            "co",
        ]
    )
    keys = {f"{p['pair'][0]}:{p['pair'][1]}:{p['reason']}" for p in proposals}
    assert "acmedav:acmedev:hamming_1" in keys
    assert "henderson:henderson_account:containment" in keys
    assert not any("3060" in k or "gpt_4" in k or "ca:co" in k for k in keys)
    assert normalize_vocab_code("  RTX-2080 Ti! ") == "rtx_2080_ti"


def test_audit_fix_regressions_parity() -> None:
    # 1. Duplicate existing IDs evict by orig_idx only + invalid max_incoming / row_overhead_tokens default to 8
    dup_existing = [
        {"id": "dup", "text": "low copy", "score": 0.1, "token_count": 12, "date": "2026-01-01", "timestamp": None},
        {"id": "dup", "text": "high copy", "score": 0.9, "token_count": 12, "date": "2026-01-01", "timestamp": 100},
    ]
    disp = displace_evidence_token_neutral(
        dup_existing,
        [{"id": "new1", "text": "incoming", "score": 0.5, "token_count": 12, "date": "2026-01-01", "timestamp": 50}],
        strict_swap=True,
        max_incoming=0,
        row_overhead_tokens=-1,
        chronological_order=True,
    )
    assert len(disp["dropped_rows"]) == 1
    assert disp["dropped_rows"][0]["text"] == "low copy"
    assert [r["id"] for r in disp["rows"]] == ["new1", "dup"]
    assert disp["incoming_tokens"] == 20  # 12 + default 8 overhead

    # 2. render_dual_date_fact: partial ISO prefix does not slice trailing garbage; id=0 preserved; fractional max_speaker_chars
    dual = render_dual_date_fact(
        {
            "id": 0,
            "event_date": "2026-05 foo",
            "session_date": "2026-06 bar",
            "speaker": "alice",
            "text": "We met last month.",
        },
        dual_date=True,
        speaker_label=True,
        max_speaker_chars=0.5,
    )
    assert dual["dual_date_applied"] is True
    assert "[event: 2026-05 | said: 2026-06]" in dual["rendered"]
    assert "(0)" in dual["rendered"]
    assert "alice: We met last month." in dual["rendered"]

    # 3. merge_topics: merging parent into child inherits grandparents (0 invariant violations)
    dag = create_governed_topic_dag()
    dag.define_root("tech")
    dag.propose_topic("ai", "tech", "u1", "2026-01")
    dag.propose_topic("llm_agents", "ai", "u2", "2026-02")
    rw = dag.merge_topics(["ai"], "llm_agents")
    assert rw == {"ai": "llm_agents"}
    assert dag.check_invariants() == []
    assert dag.snapshot()["topics"]["llm_agents"]["parents"] == ["tech"]

    # 4. normalize_vocab_code: exact JS/Python Unicode parity
    assert normalize_vocab_code("café") == "caf"
    assert normalize_vocab_code("东京_cafe") == "东京_cafe"

    # 5. apply_epistemic_postproc: allow_refusal=None behaves like default True (matches JS !== false)
    res = apply_epistemic_postproc(
        "Where is Zephyrus?",
        "Zephyrus is in Boston.",
        premise_gate={"subjects": ["Zephyrus"], "absent_subjects": ["Zephyrus"], "premise_risk": True},
        allow_refusal=None,  # type: ignore[arg-type]
    )
    assert res["refused_by_postproc"] is True

