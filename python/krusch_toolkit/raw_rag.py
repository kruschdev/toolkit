"""
krusch_toolkit.raw_rag — Source-Preserving Episodic Retrieval & Append-Only Memory (Python 3.12 Stdlib).

Mirrors `@krusch/toolkit/raw-rag` (`arXiv:2610.30755`, "Is Complex Agentic Memory Always Needed?
Naive RAG Is Stronger Than We Thought", Bao et al., 2026) with zero mandatory third-party
dependencies so all Python homelab services (`krusch-law`, `krusch-biz`, `krusch-bizlaw`,
`krusch-nexus`, `krusch-fs`, `krusch-agentic-proxy`) can import it directly.

Core Invariants:
- Zero-LLM ingestion (`llm_ingestion_calls == 0`): preserves verbatim dialogue, dates, IDs, and
  multi-hop state transitions without lossy summarization or atomic extraction.
- Source-preserving 256-token sliding windows with 32-token overlap (`stride = 224`), turn
  back-pointers, and causal phase-boundary isolation (`isolate_phases`).
- Two-stage retrieval: wide dense candidate pool (`Top-128`) + cross-encoder / System-1 `YES`/`NO`
  logprob reranking (`Top-15`).
- Graceful 5,000-token context budget fallback: disables turn expansion first (`DISABLED_TURN_EXPANSION`)
  before dropping or prefix-clipping any of the selected top-k evidence windows.
- Append-only write normalization (`ADD` / `NONE`): converts destructive `UPDATE` proposals into
  non-destructive `ADD` records with `supersedes_id` lineage and blocks non-compliance `DELETE`.
- Coverage / Utilization (`C_hat`, `U_hat`) and Conditional Path Retention (`P(path|result)`)
  diagnostic evaluators, plus Appendix E (`Table 34`) RAG baseline configuration auditing.
"""

from __future__ import annotations

import copy
import hashlib
import json
import math
import os
import re
import urllib.request
from collections.abc import Callable, Mapping, Sequence
from datetime import datetime
from types import MappingProxyType
from typing import Any

from krusch_toolkit.decide import calibrate_choice_logprobs
from krusch_toolkit.embeddings import (
    DEFAULT_EMBED_DIMS,
    DEFAULT_EMBED_MODEL,
    calibrate_query_similarity,
    cosine_similarity,
    deterministic_token_vector,
    embed_batch,
    embed_text,
)

RAW_RAG_DEFAULTS: Mapping[str, Any] = MappingProxyType(
    {
        "window_tokens": 256,
        "overlap_tokens": 32,
        "stride_tokens": 224,
        "dense_candidate_k": 128,
        "final_rerank_k": 15,
        "max_evidence_tokens": 5000,
        "turn_expansion": True,
        "deduplicate_turns": False,
        "chronological_order": True,
        "llm_ingestion_calls": 0,
    }
)

RAG_BASELINE_CONSTRAINTS: Mapping[str, Any] = MappingProxyType(
    {
        "min_chunk_tokens": 64,
        "recommended_chunk_range": (128, 1024),
        "max_recommended_chunk_tokens": 1024,
        "min_recommended_top_k": 5,
        "optimal_top_k_range": (10, 30),
        "max_distractor_safe_top_k": 60,
        "recommended_dense_candidate_k": 128,
        "requires_cross_encoder_rerank": True,
        "allow_destructive_overwrite": False,
    }
)

QWEN_RERANKER_TEMPLATE: Mapping[str, str] = MappingProxyType(
    {
        "system": (
            'Judge whether the Document meets the requirements based on the Query and the Instruct provided. '
            'Note that the answer can only be "yes" or "no".'
        ),
        "instruction": (
            "Given a question and a passage, determine if the passage contains information relevant to answering "
            "the question."
        ),
    }
)

_TOKEN_OFFSET_RE = re.compile(r"[A-Za-z0-9_]+|[^\sA-Za-z0-9_]")
_ALNUM_RE = re.compile(r"[a-z0-9_]+")
_STOPWORDS = frozenset(
    {
        "the", "and", "for", "that", "this", "with", "from", "have", "has", "had",
        "what", "when", "where", "which", "who", "whom", "whose", "why", "how",
        "was", "were", "are", "been", "being", "into", "onto", "upon", "about",
        "does", "did", "doing", "would", "could", "should", "will", "shall", "may",
        "might", "must", "can", "their", "there", "they", "them", "then", "than",
        "your", "yours", "our", "ours", "his", "her", "hers", "its",
    }
)

LEGAL_BOILERPLATE_STOPWORDS = frozenset(
    {
        "agreement", "agreements", "party", "parties", "company", "contract", "contracts",
        "section", "sections", "article", "articles", "clause", "clauses", "pursuant",
        "hereof", "thereof", "herein", "therein", "hereunder", "including", "applicable",
        "provision", "provisions", "terms",
    }
)

__all__ = [
    "RAW_RAG_DEFAULTS",
    "RAG_BASELINE_CONSTRAINTS",
    "QWEN_RERANKER_TEMPLATE",
    "LEGAL_BOILERPLATE_STOPWORDS",
    "tokenize_with_offsets",
    "estimate_token_count",
    "serialize_conversation_turn",
    "chunk_conversation_windows",
    "audit_rag_baseline_config",
    "normalize_append_only_write_op",
    "audit_mutation_stream",
    "build_qwen_reranker_prompt",
    "should_narrow_candidate_sub_span",
    "score_deterministic_cross_encoder",
    "rerank_candidate_windows",
    "assemble_reader_evidence",
    "evaluate_coverage_and_utilization",
    "evaluate_conditional_path_retention",
    "RawRagIndex",
    "create_raw_rag_index",
    "build_corpus_information_index",
    "rerank_with_information_theoretic_relevance",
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
]


def tokenize_with_offsets(text: str) -> list[dict[str, Any]]:
    """Tokenize text while preserving exact `[start, end)` character spans."""
    if not isinstance(text, str) or not text:
        return []
    return [
        {"token": m.group(0), "start": m.start(), "end": m.end()}
        for m in _TOKEN_OFFSET_RE.finditer(text)
    ]


def estimate_token_count(text: str) -> int:
    """Deterministic token count matching `tokenize_with_offsets`."""
    return len(tokenize_with_offsets(text))


def _parse_iso_timestamp_ms(date_str: str) -> float | None:
    if not date_str or date_str == "unknown":
        return None
    cleaned = date_str.strip()
    if cleaned.endswith("Z"):
        cleaned = f"{cleaned[:-1]}+00:00"
    try:
        dt = datetime.fromisoformat(cleaned)
        return dt.timestamp() * 1000.0
    except ValueError:
        return None


def serialize_conversation_turn(turn: dict[str, Any] | str, index: int = 0) -> dict[str, Any]:
    """
    Serialize a single dialogue turn preserving date (`"unknown"` when missing), speaker,
    verbatim content, and optional inline image captions without LLM transformation.
    """
    if isinstance(turn, str):
        content = turn.strip()
        serialized = f"[Date: unknown] Turn {index + 1}: {content}"
        return {
            "turn_index": index,
            "turn_id": f"turn_{index}",
            "date": "unknown",
            "speaker": f"Turn {index + 1}",
            "content": content,
            "image_captions": [],
            "phase": None,
            "timestamp": None,
            "serialized": serialized,
        }

    safe_turn = turn if isinstance(turn, Mapping) else {}
    raw_id = safe_turn.get("turn_id")
    if raw_id is None:
        raw_id = safe_turn.get("turnId")
    if raw_id is None:
        raw_id = safe_turn.get("id")
    turn_id = str(raw_id) if raw_id is not None else f"turn_{index}"

    raw_date = safe_turn.get("date")
    if raw_date is None:
        raw_date = safe_turn.get("session_date") or safe_turn.get("sessionDate") or safe_turn.get("created_at") or safe_turn.get("createdAt")
    date = str(raw_date).strip() if raw_date is not None and str(raw_date).strip() else "unknown"

    raw_speaker = safe_turn.get("speaker") or safe_turn.get("role") or f"Speaker_{index + 1}"
    speaker = str(raw_speaker).strip() or f"Speaker_{index + 1}"

    raw_content = safe_turn.get("content") if safe_turn.get("content") is not None else safe_turn.get("text", "")
    content = str(raw_content).strip()

    raw_captions = safe_turn.get("image_captions") or safe_turn.get("imageCaptions")
    if isinstance(raw_captions, (list, tuple)):
        image_captions = [str(c).strip() for c in raw_captions if str(c).strip()]
    else:
        single_cap = safe_turn.get("image_caption") or safe_turn.get("imageCaption")
        image_captions = [str(single_cap).strip()] if isinstance(single_cap, str) and single_cap.strip() else []

    raw_phase = safe_turn.get("phase")
    phase: int | None = None
    if isinstance(raw_phase, (int, float)) and not isinstance(raw_phase, bool) and math.isfinite(float(raw_phase)):
        phase = int(raw_phase)

    raw_ts = safe_turn.get("timestamp")
    timestamp: float | None = None
    if isinstance(raw_ts, (int, float)) and not isinstance(raw_ts, bool) and math.isfinite(float(raw_ts)):
        timestamp = float(raw_ts)
    elif date != "unknown":
        timestamp = _parse_iso_timestamp_ms(date)

    caption_suffix = (
        "\n" + "\n".join(f"[Image Caption]: {cap}" for cap in image_captions)
        if image_captions
        else ""
    )
    serialized = f"[Date: {date}] {speaker}: {content}{caption_suffix}"

    return {
        "turn_index": index,
        "turn_id": turn_id,
        "date": date,
        "speaker": speaker,
        "content": content,
        "image_captions": image_captions,
        "phase": phase,
        "timestamp": timestamp,
        "serialized": serialized,
    }


def chunk_conversation_windows(
    turns: Sequence[dict[str, Any] | str],
    *,
    window_tokens: int = 256,
    overlap_tokens: int = 32,
    isolate_phases: bool = False,
    id_prefix: str = "win",
) -> dict[str, Any]:
    """
    Partition a conversation history `H = (m_1, ..., m_T)` into overlapping 256-token
    windows (`overlap = 32`, `stride = 224`) while retaining exact source turn indices
    for display-time turn expansion and causal phase filtering.
    """
    if not turns:
        return {"serialized_turns": [], "windows": [], "total_tokens": 0, "turn_token_spans": {}}

    win_tokens = max(16, int(window_tokens) if window_tokens and window_tokens > 0 else 256)
    ov_tokens = min(max(0, int(overlap_tokens)), win_tokens // 2)
    stride = max(1, win_tokens - ov_tokens)

    serialized_turns = [serialize_conversation_turn(t, idx) for idx, t in enumerate(turns)]

    segments: list[list[dict[str, Any]]] = []
    if not isolate_phases:
        segments.append(serialized_turns)
    else:
        current_seg: list[dict[str, Any]] = []
        for s_turn in serialized_turns:
            if (
                current_seg
                and s_turn["phase"] != current_seg[-1]["phase"]
                and (s_turn["phase"] is not None or current_seg[-1]["phase"] is not None)
            ):
                segments.append(current_seg)
                current_seg = [s_turn]
            else:
                current_seg.append(s_turn)
        if current_seg:
            segments.append(current_seg)

    windows: list[dict[str, Any]] = []
    window_index = 0
    global_token_offset = 0

    turn_token_spans: dict[int, tuple[int, int]] = {}

    for seg_turns in segments:
        pieces: list[str] = []
        turn_char_spans: list[tuple[int, int, int]] = []
        cursor = 0

        for idx, s_turn in enumerate(seg_turns):
            if idx > 0:
                pieces.append("\n")
                cursor += 1
            seg_text = s_turn["serialized"]
            start_char = cursor
            end_char = cursor + len(seg_text)
            pieces.append(seg_text)
            turn_char_spans.append((s_turn["turn_index"], start_char, end_char))
            cursor = end_char

        seg_stream = "".join(pieces)
        seg_tokens = tokenize_with_offsets(seg_stream)
        if not seg_tokens:
            continue

        tok_cursor = 0
        num_seg_tokens = len(seg_tokens)
        for t_idx, span_start, span_end in turn_char_spans:
            while tok_cursor < num_seg_tokens and seg_tokens[tok_cursor]["end"] <= span_start:
                tok_cursor += 1
            first_tok = tok_cursor
            while tok_cursor < num_seg_tokens and seg_tokens[tok_cursor]["start"] < span_end:
                tok_cursor += 1
            if tok_cursor > first_tok:
                turn_token_spans[t_idx] = (global_token_offset + first_tok, global_token_offset + tok_cursor)
            else:
                turn_token_spans[t_idx] = (global_token_offset + first_tok, global_token_offset + first_tok)

        start_tok = 0
        while start_tok < len(seg_tokens):
            end_tok = min(start_tok + win_tokens, len(seg_tokens))
            start_char = seg_tokens[start_tok]["start"]
            end_char = seg_tokens[end_tok - 1]["end"]
            text = seg_stream[start_char:end_char]
            content_hash = hashlib.sha256(text.encode("utf-8")).hexdigest()

            turn_indices = [
                t_idx
                for (t_idx, span_start, span_end) in turn_char_spans
                if span_end > start_char and span_start < end_char
            ]
            turn_ids = [serialized_turns[i]["turn_id"] for i in turn_indices]
            phases = [serialized_turns[i]["phase"] for i in turn_indices if serialized_turns[i]["phase"] is not None]
            timestamps = [
                serialized_turns[i]["timestamp"]
                for i in turn_indices
                if serialized_turns[i]["timestamp"] is not None
            ]

            windows.append(
                {
                    "window_id": f"{id_prefix}_{window_index}",
                    "window_index": window_index,
                    "text": text,
                    "content_hash": content_hash,
                    "start_token": global_token_offset + start_tok,
                    "end_token": global_token_offset + end_tok,
                    "token_count": end_tok - start_tok,
                    "turn_indices": turn_indices,
                    "turn_ids": turn_ids,
                    "min_phase": min(phases) if phases else None,
                    "max_phase": max(phases) if phases else None,
                    "min_timestamp": min(timestamps) if timestamps else None,
                    "max_timestamp": max(timestamps) if timestamps else None,
                }
            )
            window_index += 1
            if end_tok >= len(seg_tokens):
                break
            start_tok += stride

        global_token_offset += len(seg_tokens)

    return {
        "serialized_turns": serialized_turns,
        "windows": windows,
        "total_tokens": global_token_offset,
        "turn_token_spans": turn_token_spans,
    }


def audit_rag_baseline_config(config: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """
    Audit a RAG or agentic memory retrieval configuration against Appendix E (`Table 34`)
    and Section 5.4 (`Table 5`) baseline failure modes.
    """
    cfg = config or {}
    chunk_tokens = int(
        cfg.get("chunk_tokens")
        or cfg.get("window_tokens")
        or cfg.get("chunkTokens")
        or RAW_RAG_DEFAULTS["window_tokens"]
    )
    final_top_k = int(
        cfg.get("final_top_k")
        if cfg.get("final_top_k") is not None
        else (
            cfg.get("top_k")
            if cfg.get("top_k") is not None
            else (
                cfg.get("finalTopK")
                if cfg.get("finalTopK") is not None
                else RAW_RAG_DEFAULTS["final_rerank_k"]
            )
        )
    )
    dense_candidate_k = int(
        cfg.get("dense_candidate_k")
        or cfg.get("denseCandidateK")
        or RAW_RAG_DEFAULTS["dense_candidate_k"]
    )

    if "reranker_enabled" in cfg:
        reranker_enabled = bool(cfg["reranker_enabled"])
    elif "rerankerEnabled" in cfg:
        reranker_enabled = bool(cfg["rerankerEnabled"])
    elif "reranker" in cfg:
        reranker_enabled = bool(cfg["reranker"])
    else:
        reranker_enabled = True

    allow_destructive = bool(
        cfg.get("allow_destructive_overwrite")
        or cfg.get("allowDestructiveOverwrite")
        or cfg.get("allow_delete")
        or cfg.get("allowDelete")
    )
    llm_ingestion_transform = bool(
        cfg.get("llm_ingestion_transform") or cfg.get("llmIngestionTransform")
    )

    findings: list[dict[str, str]] = []

    if chunk_tokens > RAG_BASELINE_CONSTRAINTS["max_recommended_chunk_tokens"]:
        findings.append(
            {
                "code": "CHUNK_TOO_LARGE",
                "severity": "error",
                "message": (
                    f"chunk_tokens={chunk_tokens} exceeds 1024 tokens "
                    "(Appendix E Table 34 anti-pattern: dilutes dense embeddings and wastes reader budget)."
                ),
            }
        )
    elif chunk_tokens < RAG_BASELINE_CONSTRAINTS["min_chunk_tokens"]:
        findings.append(
            {
                "code": "CHUNK_TOO_SMALL",
                "severity": "warning",
                "message": f"chunk_tokens={chunk_tokens} is below 64 tokens and risks severing local coreference.",
            }
        )

    if final_top_k < RAG_BASELINE_CONSTRAINTS["min_recommended_top_k"]:
        findings.append(
            {
                "code": "TOP_K_TOO_LOW",
                "severity": "error",
                "message": f"final_top_k={final_top_k} is < 5 (starves multi-session coverage; k=1 loses -11.73 pp).",
            }
        )
    elif final_top_k > RAG_BASELINE_CONSTRAINTS["max_distractor_safe_top_k"]:
        findings.append(
            {
                "code": "TOP_K_DISTRACTOR_OVERFLOW",
                "severity": "error",
                "message": f"final_top_k={final_top_k} exceeds 60 (floods reader with distractors; k=120 loses -14.57 pp).",
            }
        )
    elif not (
        RAG_BASELINE_CONSTRAINTS["optimal_top_k_range"][0]
        <= final_top_k
        <= RAG_BASELINE_CONSTRAINTS["optimal_top_k_range"][1]
    ):
        findings.append(
            {
                "code": "TOP_K_SUBOPTIMAL_BAND",
                "severity": "warning",
                "message": f"final_top_k={final_top_k} is outside the peak [10, 30] operating band (default Top-15).",
            }
        )

    if not reranker_enabled:
        findings.append(
            {
                "code": "MISSING_RERANKER",
                "severity": "error",
                "message": "Cross-encoder reranking is disabled (-3.92 pp degradation, p_Holm=0.0012 on MemoryAgentBench).",
            }
        )
    elif dense_candidate_k < max(final_top_k * 2, 30):
        findings.append(
            {
                "code": "DENSE_POOL_TOO_NARROW",
                "severity": "warning",
                "message": f"dense_candidate_k={dense_candidate_k} narrows pre-rerank recall; Top-128 pool is recommended.",
            }
        )

    if allow_destructive:
        findings.append(
            {
                "code": "DESTRUCTIVE_MUTATION_ENABLED",
                "severity": "error",
                "message": "In-place UPDATE/DELETE mutations enabled (<2% effective write rate; ADD/NONE gains +2.06 pp).",
            }
        )

    if llm_ingestion_transform:
        findings.append(
            {
                "code": "LLM_INGESTION_BOTTLENECK",
                "severity": "warning",
                "message": "LLM ingestion extraction enabled on episodic dialogue (risks -5.78 to -19.62 pp accuracy loss).",
            }
        )

    error_count = sum(1 for f in findings if f["severity"] == "error")
    warning_count = sum(1 for f in findings if f["severity"] == "warning")
    status = (
        "WEAKENED_BASELINE"
        if error_count > 0
        else ("SUBOPTIMAL" if warning_count > 0 else "STRONG_RAW_RAG")
    )

    return {
        "valid": error_count == 0,
        "status": status,
        "findings": findings,
        "recommended_config": dict(RAW_RAG_DEFAULTS),
    }


def _normalize_comparable_text(text: Any) -> str:
    return re.sub(r"\s+", " ", str(text or "").strip().lower())


def normalize_append_only_write_op(
    proposal: Mapping[str, Any] | None = None,
    existing_records: Sequence[Mapping[str, Any]] | None = None,
    *,
    explicit_compliance_erase: bool = False,
) -> dict[str, Any]:
    """
    Enforce the `ADD` / `NONE` append-only memory write contract (Section 1, Figure 2, Table 1).
    Converts destructive `UPDATE` proposals into non-destructive `ADD` records carrying
    `supersedes_id` provenance, suppresses duplicate/no-op writes, and blocks non-compliance `DELETE`.
    """
    prop = proposal or {}
    raw_action = str(prop.get("action") or "NONE").strip().upper()
    raw_text = prop.get("text") if prop.get("text") is not None else prop.get("content", "")
    text = str(raw_text).strip()

    raw_target = prop.get("target_id") if prop.get("target_id") is not None else prop.get("targetId")
    if raw_target is None and raw_action != "ADD" and prop.get("id") is not None:
        raw_target = prop.get("id")
    target_id = str(raw_target) if raw_target is not None else None

    active_records = [
        rec for rec in (existing_records or []) if isinstance(rec, Mapping) and not rec.get("deleted")
    ]

    if raw_action == "DELETE":
        matched = next((r for r in active_records if str(r.get("id")) == target_id), None) if target_id else None
        if matched is None:
            return {
                "action": "NONE",
                "original_action": "DELETE",
                "effective_write": False,
                "supersedes_id": None,
                "target_id": target_id,
                "text": "",
                "reason": "MALFORMED_TARGET_ID",
            }
        if explicit_compliance_erase:
            return {
                "action": "COMPLIANCE_TOMBSTONE",
                "original_action": "DELETE",
                "effective_write": True,
                "supersedes_id": None,
                "target_id": target_id,
                "text": "",
                "reason": "EXPLICIT_COMPLIANCE_ERASE",
            }
        return {
            "action": "NONE",
            "original_action": "DELETE",
            "effective_write": False,
            "supersedes_id": None,
            "target_id": target_id,
            "text": "",
            "reason": "DESTRUCTIVE_DELETE_BLOCKED",
        }

    if raw_action == "NONE":
        return {
            "action": "NONE",
            "original_action": "NONE",
            "effective_write": False,
            "supersedes_id": None,
            "target_id": target_id,
            "text": text,
            "reason": "EXPLICIT_NOOP",
        }

    if not text:
        return {
            "action": "NONE",
            "original_action": raw_action,
            "effective_write": False,
            "supersedes_id": None,
            "target_id": target_id,
            "text": "",
            "reason": "EMPTY_CONTENT",
        }

    norm_cand = _normalize_comparable_text(text)
    duplicate = next(
        (
            r
            for r in active_records
            if _normalize_comparable_text(r.get("text") if r.get("text") is not None else r.get("content")) == norm_cand
        ),
        None,
    )
    if duplicate is not None:
        dup_id = duplicate.get("id")
        return {
            "action": "NONE",
            "original_action": raw_action,
            "effective_write": False,
            "supersedes_id": None,
            "target_id": str(dup_id if dup_id is not None else (target_id or "")),
            "text": text,
            "reason": "NOOP_IDENTICAL_TEXT",
        }

    if raw_action == "UPDATE":
        matched = next((r for r in active_records if str(r.get("id")) == target_id), None) if target_id else None
        if matched is None:
            return {
                "action": "ADD",
                "original_action": "UPDATE",
                "effective_write": True,
                "supersedes_id": None,
                "target_id": target_id,
                "text": text,
                "reason": "UPDATE_MISSING_TARGET_CONVERTED_TO_ADD",
            }
        matched_id = str(matched.get("id"))
        return {
            "action": "ADD",
            "original_action": "UPDATE",
            "effective_write": True,
            "supersedes_id": matched_id,
            "target_id": matched_id,
            "text": text,
            "reason": "APPEND_ONLY_SUPERSEDE",
        }

    sup_raw = prop.get("supersedes_id") or prop.get("supersedesId")
    return {
        "action": "ADD",
        "original_action": raw_action,
        "effective_write": True,
        "supersedes_id": str(sup_raw) if sup_raw is not None else None,
        "target_id": None,
        "text": text,
        "reason": "APPEND_ONLY_ADD",
    }


def _resolve_explicit_add_id(proposal: Mapping[str, Any] | None) -> tuple[bool, Any]:
    """Resolve an explicit ADD record id using `is not None` so falsy ids like `0` are preserved."""
    prop = proposal or {}
    raw_id = prop.get("new_id")
    if raw_id is None:
        raw_id = prop.get("newId")
    if raw_id is not None:
        return True, raw_id
    if str(prop.get("action") or "").strip().upper() == "ADD":
        raw_id = prop.get("id")
        if raw_id is not None:
            return True, raw_id
    return False, None


def audit_mutation_stream(
    decisions: Sequence[Mapping[str, Any]] | None = None,
    *,
    explicit_compliance_erase: bool = False,
) -> dict[str, Any]:
    """Audit a stream of controller write proposals to measure effective vs. no-op mutation rates."""
    items = list(decisions or [])
    store: list[dict[str, Any]] = []
    raw_counts: dict[str, int] = {"ADD": 0, "UPDATE": 0, "DELETE": 0, "NONE": 0}
    normalized_counts: dict[str, int] = {"ADD": 0, "NONE": 0, "COMPLIANCE_TOMBSTONE": 0}
    normalized_decisions: list[dict[str, Any]] = []

    effective_mutation_count = 0
    noop_or_malformed_count = 0
    next_id = 1

    for item in items:
        raw_action = str((item or {}).get("action") or "NONE").strip().upper()
        raw_counts[raw_action] = raw_counts.get(raw_action, 0) + 1

        norm = normalize_append_only_write_op(
            item,
            store,
            explicit_compliance_erase=explicit_compliance_erase,
        )
        normalized_decisions.append(norm)
        normalized_counts[norm["action"]] = normalized_counts.get(norm["action"], 0) + 1

        if raw_action in ("UPDATE", "DELETE"):
            had_valid_target = norm["reason"] in (
                "APPEND_ONLY_SUPERSEDE",
                "EXPLICIT_COMPLIANCE_ERASE",
            )
            if had_valid_target and norm.get("effective_write") is True:
                effective_mutation_count += 1
            else:
                noop_or_malformed_count += 1

        if norm["action"] == "ADD":
            has_explicit_id, explicit_id = _resolve_explicit_add_id(item)
            if has_explicit_id:
                new_id = explicit_id
            else:
                new_id = f"mem_{next_id}"
                next_id += 1
            store.append(
                {
                    "id": str(new_id),
                    "text": norm["text"],
                    "supersedes_id": norm["supersedes_id"],
                }
            )
        elif norm["action"] == "COMPLIANCE_TOMBSTONE" and norm["target_id"]:
            for rec in store:
                if rec["id"] == norm["target_id"]:
                    rec["deleted"] = True

    total = len(items)
    return {
        "total_decisions": total,
        "raw_counts": raw_counts,
        "normalized_counts": normalized_counts,
        "effective_add_count": normalized_counts["ADD"],
        "effective_mutation_count": effective_mutation_count,
        "effective_mutation_rate": round(effective_mutation_count / total, 6) if total > 0 else 0.0,
        "noop_or_malformed_mutation_count": noop_or_malformed_count,
        "normalized_decisions": normalized_decisions,
    }


def build_qwen_reranker_prompt(
    query: str,
    passage: str,
    *,
    instruction: str | None = None,
    system: str | None = None,
) -> dict[str, str]:
    """Format the Appendix G.1 Qwen3-Reranker binary relevance prompt (`"yes"` / `"no"`)."""
    inst = instruction or QWEN_RERANKER_TEMPLATE["instruction"]
    sys_msg = system or QWEN_RERANKER_TEMPLATE["system"]
    user_msg = f"<Instruct>: {inst}\n<Query>: {(query or '').strip()}\n<Document>: {(passage or '').strip()}"
    return {"system": sys_msg, "user": user_msg}


def should_narrow_candidate_sub_span(
    *,
    domain: str | None = None,
    allow_sub_span_narrowing: bool | None = None,
) -> bool:
    """
    Determine whether post-rerank sub-span sentence narrowing is safe for the target domain.
    Legal/contractual corpora (`domain in ('law', 'legal')`) preserve full clause windows by default.
    """
    if isinstance(allow_sub_span_narrowing, bool):
        return allow_sub_span_narrowing
    norm = (domain or "").strip().lower()
    return norm not in ("law", "legal")


def score_deterministic_cross_encoder(
    query: str,
    passage: str,
    dense_score: float = 0.0,
    *,
    domain: str | None = None,
) -> float:
    """
    Deterministic cross-encoder relevance scorer combining weighted content-word recall,
    ordered bigram overlap, identifier/number exact grounding, and dense cosine similarity.
    """
    is_legal = (domain or "").strip().lower() in ("law", "legal")
    base_q_tokens = [
        t for t in _ALNUM_RE.findall((query or "").lower()) if len(t) >= 2 and t not in _STOPWORDS
    ]
    if is_legal:
        non_boiler = [t for t in base_q_tokens if t not in LEGAL_BOILERPLATE_STOPWORDS]
        q_tokens = non_boiler if non_boiler else base_q_tokens
    else:
        q_tokens = base_q_tokens

    p_tokens = _ALNUM_RE.findall((passage or "").lower())
    p_set = set(p_tokens)

    clamped_dense = max(0.0, min(1.0, float(dense_score or 0.0)))
    if not q_tokens:
        return round(clamped_dense, 6)

    weighted_hits = 0.0
    total_weight = 0.0
    for tok in q_tokens:
        is_id_or_num = any(ch.isdigit() or ch == "_" for ch in tok) or len(tok) >= 7
        weight = 1.8 if is_id_or_num else 1.0
        total_weight += weight
        if tok in p_set:
            weighted_hits += weight
    lexical_recall = weighted_hits / total_weight if total_weight > 0 else 0.0

    total_bigrams = max(0, len(q_tokens) - 1)
    bigram_score = 0.0
    if total_bigrams > 0:
        p_bigrams = {
            f"{p_tokens[i]}_{p_tokens[i + 1]}"
            for i in range(len(p_tokens) - 1)
            if p_tokens[i] not in _STOPWORDS
            and p_tokens[i + 1] not in _STOPWORDS
            and (not is_legal or (p_tokens[i] not in LEGAL_BOILERPLATE_STOPWORDS and p_tokens[i + 1] not in LEGAL_BOILERPLATE_STOPWORDS))
        }
        hits = sum(
            1 for i in range(total_bigrams) if f"{q_tokens[i]}_{q_tokens[i + 1]}" in p_bigrams
        )
        bigram_score = hits / total_bigrams

    combined = (
        0.72 * clamped_dense + 0.20 * lexical_recall + 0.08 * bigram_score
        if is_legal
        else 0.52 * lexical_recall + 0.23 * bigram_score + 0.25 * clamped_dense
    )
    return round(max(0.0, min(1.0, combined)), 6)


def _score_via_logprob_endpoint(
    query: str,
    passage: str,
    *,
    endpoint: str,
    reranker_model: str,
    timeout_s: float = 4.0,
) -> tuple[float, str] | None:
    prompt = build_qwen_reranker_prompt(query, passage)
    base_url = endpoint.split(",")[0].strip().rstrip("/")
    if base_url.endswith("/v1/chat/completions"):
        url = base_url
    elif base_url.endswith("/v1"):
        url = f"{base_url}/chat/completions"
    else:
        url = f"{base_url}/v1/chat/completions"
    payload = {
        "model": reranker_model,
        "messages": [
            {"role": "system", "content": prompt["system"]},
            {"role": "user", "content": prompt["user"]},
        ],
        "max_tokens": 1,
        "temperature": 0,
        "logprobs": True,
        "top_logprobs": 6,
        "keep_alive": -1,
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=max(0.25, timeout_s)) as resp:
        data = json.loads(resp.read().decode("utf-8"))

    first_choice = (data.get("choices") or [{}])[0]
    logprobs_obj = first_choice.get("logprobs") or {}
    content_lp = logprobs_obj.get("content")
    top_logprobs = None
    if isinstance(content_lp, list) and content_lp:
        top_logprobs = content_lp[0].get("top_logprobs")
    elif isinstance(logprobs_obj.get("top_logprobs"), list) and logprobs_obj["top_logprobs"]:
        top_logprobs = logprobs_obj["top_logprobs"][0]

    if isinstance(top_logprobs, list) and top_logprobs:
        calibrated = calibrate_choice_logprobs(top_logprobs, ("YES", "NO"))
        if calibrated["matched_logprobs"]:
            return (float(calibrated["probabilities"]["YES"]), "logprobs")

    raw_tok = str((first_choice.get("message") or {}).get("content") or first_choice.get("text") or "").strip().upper()
    if raw_tok.startswith("YES"):
        return (0.9, "token")
    if raw_tok.startswith("NO"):
        return (0.1, "token")
    return None


def rerank_candidate_windows(
    query: str,
    candidates: Sequence[Mapping[str, Any]],
    *,
    top_k: int = 15,
    domain: str | None = None,
    offline: bool = False,
    reranker_fn: Callable[[str, Mapping[str, Any]], Any] | None = None,
    endpoint: str | None = None,
    reranker_model: str | None = None,
    timeout_s: float = 4.0,
) -> list[dict[str, Any]]:
    """
    Rerank dense candidate windows (`D_q`, default 128) down to `S_q` (`Top-15`, Eq. 2).
    Supports custom `reranker_fn` (float score or `{"top_logprobs": [...]}`), live System-1
    `YES`/`NO` logprob scoring, and hermetic deterministic cross-encoder scoring.
    """
    if not candidates:
        return []

    limit_k = max(1, int(top_k) if top_k and top_k > 0 else 15)
    use_live = bool(
        reranker_fn is None
        and not offline
        and endpoint
        and os.environ.get("CI") != "true"
        and os.environ.get("MOCK_LLM") != "1"
    )
    resolved_model = reranker_model or os.environ.get("OLLAMA_FAST_MODEL") or "qwen2.5-coder:7b"

    scored: list[dict[str, Any]] = []
    for cand in candidates:
        item = dict(cand)
        dense_score = float(item.get("dense_score", item.get("denseScore", item.get("score", 0.0))) or 0.0)
        item["dense_score"] = dense_score

        if reranker_fn is not None:
            raw_out = reranker_fn(query, item)
            if isinstance(raw_out, (int, float)) and not isinstance(raw_out, bool):
                item["rerank_score"] = round(float(raw_out) + dense_score * 1e-4, 6)
                item["rerank_mode"] = "custom_fn"
                scored.append(item)
                continue
            if isinstance(raw_out, Mapping):
                top_lp = raw_out.get("top_logprobs") or raw_out.get("topLogprobs")
                if isinstance(top_lp, list):
                    calibrated = calibrate_choice_logprobs(top_lp, ("YES", "NO"))
                    prob_yes = float(calibrated["probabilities"]["YES"]) if calibrated["matched_logprobs"] else 0.5
                    item["rerank_score"] = round(prob_yes + dense_score * 1e-4, 6)
                    item["rerank_mode"] = "logprobs"
                    scored.append(item)
                    continue
                if isinstance(raw_out.get("score"), (int, float)):
                    item["rerank_score"] = round(float(raw_out["score"]) + dense_score * 1e-4, 6)
                    item["rerank_mode"] = "custom_fn"
                    scored.append(item)
                    continue

        if use_live and endpoint:
            try:
                live = _score_via_logprob_endpoint(
                    query,
                    str(item.get("text") or ""),
                    endpoint=endpoint,
                    reranker_model=resolved_model,
                    timeout_s=timeout_s,
                )
                if live is not None:
                    score_val, mode = live
                    item["rerank_score"] = round(score_val + dense_score * 1e-4, 6)
                    item["rerank_mode"] = mode
                    scored.append(item)
                    continue
            except Exception:
                pass

        det = score_deterministic_cross_encoder(
            query,
            str(item.get("text") or ""),
            dense_score,
            domain=domain,
        )
        item["rerank_score"] = det
        item["rerank_mode"] = "deterministic_cross_encoder"
        scored.append(item)

    scored.sort(
        key=lambda x: (
            -float(x.get("rerank_score", 0.0)),
            -float(x.get("dense_score", 0.0)),
            int(x.get("window_index", x.get("windowIndex", 0)) or 0),
        )
    )
    return scored[:limit_k]


def _build_expanded_entries(
    selected_windows: Sequence[Mapping[str, Any]],
    serialized_turns: Sequence[Mapping[str, Any]],
    deduplicate_turns: bool,
    chronological_order: bool,
) -> list[dict[str, Any]]:
    ordered_windows = (
        sorted(selected_windows, key=lambda w: int(w.get("window_index", w.get("windowIndex", 0)) or 0))
        if chronological_order
        else list(selected_windows)
    )

    if deduplicate_turns:
        seen: set[int] = set()
        collected: list[int] = []
        for win in ordered_windows:
            t_indices = win.get("turn_indices") if win.get("turn_indices") is not None else win.get("turnIndices", [])
            for t_idx in t_indices:
                if 0 <= t_idx < len(serialized_turns) and t_idx not in seen:
                    seen.add(t_idx)
                    collected.append(t_idx)
        if chronological_order:
            collected.sort()
        entries: list[dict[str, Any]] = []
        for t_idx in collected:
            turn = serialized_turns[t_idx]
            text = str(turn.get("serialized") or serialize_conversation_turn(dict(turn), t_idx)["serialized"])
            entries.append(
                {
                    "entry_id": str(turn.get("turn_id") or f"turn_{t_idx}"),
                    "source_type": "expanded_turn",
                    "turn_indices": [t_idx],
                    "order_key": t_idx,
                    "text": text,
                    "token_count": estimate_token_count(text),
                }
            )
        return entries

    entries = []
    for idx, win in enumerate(ordered_windows):
        raw_indices = win.get("turn_indices") if win.get("turn_indices") is not None else win.get("turnIndices", [])
        valid_indices = [t_idx for t_idx in raw_indices if 0 <= t_idx < len(serialized_turns)]
        if valid_indices:
            text = "\n".join(
                str(
                    serialized_turns[t_idx].get("serialized")
                    or serialize_conversation_turn(dict(serialized_turns[t_idx]), t_idx)["serialized"]
                )
                for t_idx in valid_indices
            )
            source_type = "expanded_window_turns"
        else:
            text = str(win.get("text") or "")
            source_type = "raw_window"

        win_id = str(win.get("window_id") or win.get("windowId") or f"win_{idx}")
        raw_order_key = win.get("window_index")
        if raw_order_key is None:
            raw_order_key = win.get("windowIndex")
        order_key = int(raw_order_key) if raw_order_key is not None else idx
        entries.append(
            {
                "entry_id": win_id,
                "source_type": source_type,
                "window_id": win_id,
                "turn_indices": valid_indices,
                "order_key": order_key,
                "text": text,
                "token_count": estimate_token_count(text),
            }
        )
    return entries


def _build_unexpanded_entries(
    selected_windows: Sequence[Mapping[str, Any]],
    chronological_order: bool,
) -> list[dict[str, Any]]:
    ordered_windows = (
        sorted(selected_windows, key=lambda w: int(w.get("window_index", w.get("windowIndex", 0)) or 0))
        if chronological_order
        else list(selected_windows)
    )
    entries: list[dict[str, Any]] = []
    for idx, win in enumerate(ordered_windows):
        text = str(win.get("text") or "")
        tok_count = win.get("token_count") if win.get("token_count") is not None else win.get("tokenCount")
        win_id = str(win.get("window_id") or win.get("windowId") or f"win_{idx}")
        t_indices = win.get("turn_indices") if win.get("turn_indices") is not None else win.get("turnIndices", [])
        raw_order_key = win.get("window_index")
        if raw_order_key is None:
            raw_order_key = win.get("windowIndex")
        order_key = int(raw_order_key) if raw_order_key is not None else idx
        entries.append(
            {
                "entry_id": win_id,
                "source_type": "raw_window",
                "window_id": win_id,
                "turn_indices": list(t_indices),
                "order_key": order_key,
                "text": text,
                "token_count": int(tok_count) if isinstance(tok_count, int) and tok_count > 0 else estimate_token_count(text),
            }
        )
    return entries


def assemble_reader_evidence(
    selected_windows: Sequence[Mapping[str, Any]],
    turns: Sequence[Mapping[str, Any] | str] | None = None,
    *,
    max_evidence_tokens: int = 5000,
    turn_expansion: bool = True,
    deduplicate_turns: bool = False,
    chronological_order: bool = True,
) -> dict[str, Any]:
    """
    Assemble reader context with Appendix A.4.4 graceful 5,000-token budget degradation:
    disables turn expansion first (`DISABLED_TURN_EXPANSION`) so all selected windows remain
    intact before falling back to complete-window prefix packing (`PREFIX_COMPLETE_WINDOWS`).
    """
    if not selected_windows:
        return {
            "context_text": "",
            "entries": [],
            "token_count": 0,
            "selected_window_count": 0,
            "retained_entry_count": 0,
            "turn_expansion_applied": False,
            "budget_policy_triggered": "NONE",
        }

    budget = max(32, int(max_evidence_tokens) if max_evidence_tokens and max_evidence_tokens > 0 else 5000)
    normalized_turns = [
        t if (isinstance(t, Mapping) and isinstance(t.get("serialized"), str)) else serialize_conversation_turn(t, idx)
        for idx, t in enumerate(turns or [])
    ]

    if turn_expansion and normalized_turns:
        expanded = _build_expanded_entries(
            selected_windows,
            normalized_turns,
            deduplicate_turns,
            chronological_order,
        )
        expanded_tokens = sum(e["token_count"] for e in expanded)
        if expanded_tokens <= budget:
            return {
                "context_text": "\n\n".join(e["text"] for e in expanded),
                "entries": expanded,
                "token_count": expanded_tokens,
                "selected_window_count": len(selected_windows),
                "retained_entry_count": len(expanded),
                "turn_expansion_applied": True,
                "budget_policy_triggered": "NONE",
            }

    unexpanded_by_rank = _build_unexpanded_entries(selected_windows, False)
    unexpanded_tokens = sum(e["token_count"] for e in unexpanded_by_rank)
    disabled_expansion = bool(turn_expansion and normalized_turns)

    if unexpanded_tokens <= budget:
        ordered = (
            _build_unexpanded_entries(selected_windows, True)
            if chronological_order
            else unexpanded_by_rank
        )
        return {
            "context_text": "\n\n".join(e["text"] for e in ordered),
            "entries": ordered,
            "token_count": unexpanded_tokens,
            "selected_window_count": len(selected_windows),
            "retained_entry_count": len(ordered),
            "turn_expansion_applied": False,
            "budget_policy_triggered": "DISABLED_TURN_EXPANSION" if disabled_expansion else "NONE",
        }

    packed_by_rank: list[dict[str, Any]] = []
    running_tokens = 0
    for entry in unexpanded_by_rank:
        if packed_by_rank and running_tokens + entry["token_count"] > budget:
            break
        packed_by_rank.append(entry)
        running_tokens += entry["token_count"]
        if running_tokens >= budget:
            break

    final_entries = (
        sorted(packed_by_rank, key=lambda e: int(e["order_key"]))
        if chronological_order
        else packed_by_rank
    )
    return {
        "context_text": "\n\n".join(e["text"] for e in final_entries),
        "entries": final_entries,
        "token_count": running_tokens,
        "selected_window_count": len(selected_windows),
        "retained_entry_count": len(final_entries),
        "turn_expansion_applied": False,
        "budget_policy_triggered": "PREFIX_COMPLETE_WINDOWS",
    }


def evaluate_coverage_and_utilization(records: Sequence[Mapping[str, Any]] | None = None) -> dict[str, Any]:
    """Compute Coverage (`C_hat`), Utilization (`U_hat`), and Uncovered Residual (Section 5.1 Eq. 3)."""
    items = list(records or [])
    if not items:
        return {
            "total_questions": 0,
            "covered_count": 0,
            "coverage": 0.0,
            "utilization": 0.0,
            "covered_contribution": 0.0,
            "uncovered_residual": 0.0,
            "overall_accuracy": 0.0,
            "decomposition_error": 0.0,
        }

    n = len(items)
    covered_count = 0
    covered_acc_sum = 0.0
    uncovered_acc_sum = 0.0
    total_acc_sum = 0.0

    for rec in items:
        covered = bool(rec.get("covered"))
        raw_acc = rec.get("accurate")
        y = (1.0 if raw_acc else 0.0) if isinstance(raw_acc, bool) else max(0.0, min(1.0, float(raw_acc or 0.0)))
        total_acc_sum += y
        if covered:
            covered_count += 1
            covered_acc_sum += y
        else:
            uncovered_acc_sum += y

    coverage = covered_count / n
    utilization = covered_acc_sum / covered_count if covered_count > 0 else 0.0
    covered_contribution = covered_acc_sum / n
    uncovered_residual = uncovered_acc_sum / n
    overall_accuracy = total_acc_sum / n
    decomp_error = abs(overall_accuracy - (coverage * utilization + uncovered_residual))

    return {
        "total_questions": n,
        "covered_count": covered_count,
        "coverage": round(coverage, 6),
        "utilization": round(utilization, 6),
        "covered_contribution": round(covered_contribution, 6),
        "uncovered_residual": round(uncovered_residual, 6),
        "overall_accuracy": round(overall_accuracy, 6),
        "decomposition_error": round(decomp_error, 12),
    }


def evaluate_conditional_path_retention(records: Sequence[Mapping[str, Any]] | None = None) -> dict[str, Any]:
    """Compute Result Coverage, Path Coverage, and `P(path | result)` (Section 5.3 Table 9)."""
    items = list(records or [])
    if not items:
        return {
            "total_questions": 0,
            "result_count": 0,
            "joint_path_and_result_count": 0,
            "result_coverage": 0.0,
            "path_coverage": 0.0,
            "conditional_path_given_result": 0.0,
        }

    n = len(items)
    result_count = 0
    path_count = 0
    joint_count = 0

    for rec in items:
        has_result = bool(rec.get("has_result") if "has_result" in rec else rec.get("hasResult"))
        has_path = bool(rec.get("has_path") if "has_path" in rec else rec.get("hasPath"))
        if has_result:
            result_count += 1
        if has_path:
            path_count += 1
        if has_result and has_path:
            joint_count += 1

    return {
        "total_questions": n,
        "result_count": result_count,
        "joint_path_and_result_count": joint_count,
        "result_coverage": round(result_count / n, 6),
        "path_coverage": round(path_count / n, 6),
        "conditional_path_given_result": round(joint_count / result_count, 6) if result_count > 0 else 0.0,
    }


class RawRagIndex:
    """
    Stateful source-preserving `Raw-RAG` index (`0` LLM ingestion calls) with incremental
    256/32-token hash-cached embeddings, causal phase cutoffs, `Top-128` dense recall,
    `Top-15` cross-encoder reranking, and `5,000`-token reader assembly.
    """

    def __init__(
        self,
        *,
        window_tokens: int = 256,
        overlap_tokens: int = 32,
        dense_candidate_k: int = 128,
        final_rerank_k: int = 15,
        max_evidence_tokens: int = 5000,
        turn_expansion: bool = True,
        deduplicate_turns: bool = False,
        chronological_order: bool = True,
        model: str = DEFAULT_EMBED_MODEL,
        dimensions: int = DEFAULT_EMBED_DIMS,
        ollama_url: str | None = None,
        domain: str = "memory",
        offline: bool = False,
        isolate_phases: bool = True,
        id_prefix: str = "raw_win",
        reranker_fn: Callable[[str, Mapping[str, Any]], Any] | None = None,
        reranker_endpoint: str | None = None,
        reranker_model: str | None = None,
    ) -> None:
        self.window_tokens = window_tokens
        self.overlap_tokens = overlap_tokens
        self.dense_candidate_k = dense_candidate_k
        self.final_rerank_k = final_rerank_k
        self.max_evidence_tokens = max_evidence_tokens
        self.turn_expansion = turn_expansion
        self.deduplicate_turns = deduplicate_turns
        self.chronological_order = chronological_order
        self.model = model
        self.dimensions = dimensions
        self.ollama_url = ollama_url
        self.domain = domain or "memory"
        self.offline = bool(offline or os.environ.get("MOCK_EMBEDDINGS") == "1")
        self.isolate_phases = isolate_phases
        self.id_prefix = id_prefix
        self.reranker_fn = reranker_fn
        self.reranker_endpoint = reranker_endpoint
        self.reranker_model = reranker_model

        self._raw_turns: list[dict[str, Any] | str] = []
        self._turn_is_sidecar: list[bool] = []
        self._next_turn_seq: int = 0
        self._serialized_turns: list[dict[str, Any]] = []
        self._turn_token_spans: dict[int, tuple[int, int]] = {}
        self._windows: list[dict[str, Any]] = []
        self._vector_by_hash: dict[str, list[float]] = {}
        self._sidecar_records: list[dict[str, Any]] = []
        self._tombstoned_turn_ids: set[str] = set()
        self._tombstoned_sidecar_ids: set[str] = set()
        self._mutation_log: list[dict[str, Any]] = []

    def _all_reserved_ids(self) -> set[str]:
        reserved: set[str] = set(self._tombstoned_turn_ids) | set(self._tombstoned_sidecar_ids)
        for rec in self._sidecar_records:
            reserved.add(str(rec["id"]))
        for ser in self._serialized_turns:
            reserved.add(str(ser["turn_id"]))
        return reserved

    def _extract_turn_id(self, turn: dict[str, Any] | str) -> str | None:
        if not isinstance(turn, Mapping):
            return None
        raw_id = turn.get("turn_id")
        if raw_id is None:
            raw_id = turn.get("turnId")
        if raw_id is None:
            raw_id = turn.get("id")
        return str(raw_id) if raw_id is not None else None

    def _stamp_turn_with_stable_id(
        self,
        turn: dict[str, Any] | str,
        reserved: set[str],
        next_seq: int,
    ) -> tuple[dict[str, Any] | str, int]:
        existing_id = self._extract_turn_id(turn)
        if existing_id is not None:
            reserved.add(existing_id)
            return turn, next_seq
        while f"turn_{next_seq}" in reserved:
            next_seq += 1
        stable_id = f"turn_{next_seq}"
        display_num = next_seq + 1
        next_seq += 1
        reserved.add(stable_id)
        if isinstance(turn, Mapping):
            stamped = dict(turn)
            stamped["turn_id"] = stable_id
            return stamped, next_seq
        return {
            "turn_id": stable_id,
            "date": "unknown",
            "speaker": f"Turn {display_num}",
            "content": str(turn).strip(),
        }, next_seq

    def _snapshot_turn(self, turn: dict[str, Any] | str) -> dict[str, Any] | str:
        if isinstance(turn, Mapping):
            return copy.deepcopy(dict(turn))
        return turn

    def _compute_missing_vectors(
        self,
        windows: Sequence[Mapping[str, Any]],
        existing_vectors: Mapping[str, list[float]],
    ) -> dict[str, list[float]]:
        missing_by_hash: dict[str, Mapping[str, Any]] = {}
        for win in windows:
            content_hash = win["content_hash"]
            if content_hash not in existing_vectors and content_hash not in missing_by_hash:
                missing_by_hash[content_hash] = win
        if not missing_by_hash:
            return {}
        missing = list(missing_by_hash.values())
        if self.offline:
            return {
                win["content_hash"]: deterministic_token_vector(win["text"], dim=self.dimensions)
                for win in missing
            }

        vectors = embed_batch(
            [w["text"] for w in missing],
            model=self.model,
            ollama_url=self.ollama_url,
            dimensions=self.dimensions,
            mode="document",
            domain=self.domain,
        )
        return {
            win["content_hash"]: vec
            for win, vec in zip(missing, vectors, strict=True)
        }

    def _embed_missing_windows(self) -> None:
        new_vectors = self._compute_missing_vectors(self._windows, self._vector_by_hash)
        if new_vectors:
            self._vector_by_hash.update(new_vectors)

    def _compute_query_vector(self, query_text: str) -> list[float] | None:
        if self.offline:
            return deterministic_token_vector(query_text, dim=self.dimensions)
        return embed_text(
            query_text,
            model=self.model,
            ollama_url=self.ollama_url,
            dimensions=self.dimensions,
            mode="query",
            domain=self.domain,
        )

    def _add_turns_internal(
        self,
        new_turns: Sequence[dict[str, Any] | str],
        *,
        is_sidecar: bool = False,
    ) -> dict[str, Any]:
        if not new_turns:
            return {
                "added_turns": 0,
                "total_turns": len(self._raw_turns),
                "total_windows": len(self._windows),
                "llm_ingestion_calls": 0,
            }
        reserved = self._all_reserved_ids()
        staged_next_seq = self._next_turn_seq
        snapshots = [self._snapshot_turn(t) for t in new_turns]
        for snap in snapshots:
            explicit_id = self._extract_turn_id(snap)
            if explicit_id is not None:
                if explicit_id in reserved:
                    raise ValueError(f"Duplicate turn_id: {explicit_id}")
                reserved.add(explicit_id)
        snapshotted: list[dict[str, Any] | str] = []
        for snap in snapshots:
            stamped, staged_next_seq = self._stamp_turn_with_stable_id(snap, reserved, staged_next_seq)
            snapshotted.append(stamped)
        staged_raw_turns = [*self._raw_turns, *snapshotted]
        staged_origins = [*self._turn_is_sidecar, *([is_sidecar] * len(snapshotted))]
        chunked = chunk_conversation_windows(
            staged_raw_turns,
            window_tokens=self.window_tokens,
            overlap_tokens=self.overlap_tokens,
            isolate_phases=self.isolate_phases,
            id_prefix=self.id_prefix,
        )
        new_vectors = self._compute_missing_vectors(chunked["windows"], self._vector_by_hash)
        self._raw_turns = staged_raw_turns
        self._turn_is_sidecar = staged_origins
        self._next_turn_seq = staged_next_seq
        self._serialized_turns = chunked["serialized_turns"]
        self._turn_token_spans = chunked["turn_token_spans"]
        self._windows = chunked["windows"]
        if new_vectors:
            self._vector_by_hash.update(new_vectors)
        return {
            "added_turns": len(snapshotted),
            "total_turns": len(self._raw_turns),
            "total_windows": len(self._windows),
            "llm_ingestion_calls": 0,
        }

    def add_turns(self, new_turns: Sequence[dict[str, Any] | str]) -> dict[str, Any]:
        """Append verbatim turns and incrementally embed only newly formed windows (`0` LLM calls)."""
        return self._add_turns_internal(new_turns, is_sidecar=False)

    def apply_write_proposal(
        self,
        proposal: Mapping[str, Any],
        *,
        explicit_compliance_erase: bool = False,
    ) -> dict[str, Any]:
        """Apply a memory write proposal under the `ADD` / `NONE` non-destructive policy."""
        norm = normalize_append_only_write_op(
            proposal,
            self._sidecar_records,
            explicit_compliance_erase=explicit_compliance_erase,
        )

        if norm["action"] == "ADD":
            existing_ids = self._all_reserved_ids()
            explicit_id_provided, raw_id = _resolve_explicit_add_id(proposal)
            if explicit_id_provided:
                record_id = str(raw_id)
                if record_id in existing_ids:
                    raise ValueError(f"Duplicate sidecar record id: {record_id}")
            else:
                next_num = len(self._sidecar_records) + 1
                while f"rec_{next_num}" in existing_ids:
                    next_num += 1
                record_id = f"rec_{next_num}"
            entry = {
                "id": record_id,
                "text": norm["text"],
                "supersedes_id": norm["supersedes_id"],
                "date": proposal.get("date") or "unknown",
                "speaker": proposal.get("speaker") or "MemoryNote",
                "phase": proposal.get("phase"),
            }
            content = (
                f"[Supersedes {norm['supersedes_id']}] {entry['text']}"
                if norm["supersedes_id"]
                else entry["text"]
            )
            self._add_turns_internal(
                [
                    {
                        "turn_id": record_id,
                        "date": entry["date"],
                        "speaker": entry["speaker"],
                        "content": content,
                        "phase": entry["phase"],
                    }
                ],
                is_sidecar=True,
            )
            self._sidecar_records.append(entry)
            self._mutation_log.append({**norm, "record_id": record_id})
        elif norm["action"] == "COMPLIANCE_TOMBSTONE" and norm["target_id"]:
            target_id = str(norm["target_id"])
            staged_raw_turns: list[dict[str, Any] | str] = []
            staged_origins: list[bool] = []
            for idx, turn in enumerate(self._raw_turns):
                ser_id = (
                    self._serialized_turns[idx]["turn_id"]
                    if idx < len(self._serialized_turns)
                    else serialize_conversation_turn(turn, idx)["turn_id"]
                )
                is_sidecar = self._turn_is_sidecar[idx] if idx < len(self._turn_is_sidecar) else False
                if is_sidecar and ser_id == target_id:
                    continue
                staged_raw_turns.append(turn)
                staged_origins.append(is_sidecar)
            chunked = chunk_conversation_windows(
                staged_raw_turns,
                window_tokens=self.window_tokens,
                overlap_tokens=self.overlap_tokens,
                isolate_phases=self.isolate_phases,
                id_prefix=self.id_prefix,
            )
            new_vectors = self._compute_missing_vectors(chunked["windows"], self._vector_by_hash)
            active_hashes = {w["content_hash"] for w in chunked["windows"]}
            merged_vectors = {**self._vector_by_hash, **new_vectors}
            self._tombstoned_sidecar_ids.add(target_id)
            self._tombstoned_turn_ids.add(target_id)
            self._raw_turns = staged_raw_turns
            self._turn_is_sidecar = staged_origins
            self._serialized_turns = chunked["serialized_turns"]
            self._turn_token_spans = chunked["turn_token_spans"]
            self._windows = chunked["windows"]
            self._vector_by_hash = {
                h: v for h, v in merged_vectors.items() if h in active_hashes
            }
            for rec in self._sidecar_records:
                if str(rec["id"]) == target_id:
                    rec["deleted"] = True
                    rec["text"] = ""
            for log_entry in self._mutation_log:
                if str(log_entry.get("record_id") or "") == target_id or (
                    log_entry.get("action") == "NONE" and str(log_entry.get("target_id") or "") == target_id
                ):
                    log_entry["text"] = ""
                    log_entry["redacted"] = True
            self._mutation_log.append({**norm, "record_id": target_id})
        else:
            self._mutation_log.append({**norm, "record_id": norm.get("target_id")})

        return norm

    def retrieve(
        self,
        query: str,
        *,
        max_phase: int | None = None,
        max_timestamp: float | None = None,
        dense_candidate_k: int | None = None,
        final_rerank_k: int | None = None,
        max_evidence_tokens: int | None = None,
        turn_expansion: bool | None = None,
        deduplicate_turns: bool | None = None,
        chronological_order: bool | None = None,
        reranker_fn: Callable[[str, Mapping[str, Any]], Any] | None = None,
    ) -> dict[str, Any]:
        """Execute `Top-128` dense + `Top-15` rerank + `5,000`-token budget-safe turn assembly."""
        clean_query = (query or "").strip()
        if not clean_query or not self._windows:
            return {
                "query": clean_query,
                "context_text": "",
                "entries": [],
                "selected_windows": [],
                "dense_candidate_count": 0,
                "token_count": 0,
                "turn_expansion_applied": False,
                "budget_policy_triggered": "NONE",
                "llm_ingestion_calls": 0,
            }

        visible: list[dict[str, Any]] = []
        boundary_candidates: list[dict[str, Any]] = []
        for win in self._windows:
            orig_indices = list(win["turn_indices"])
            eligible_indices = [
                t_idx
                for t_idx in orig_indices
                if 0 <= t_idx < len(self._serialized_turns)
                and not (
                    (
                        t_idx < len(self._turn_is_sidecar)
                        and self._turn_is_sidecar[t_idx]
                        and self._serialized_turns[t_idx]["turn_id"] in self._tombstoned_sidecar_ids
                    )
                    or (
                        (t_idx >= len(self._turn_is_sidecar) or not self._turn_is_sidecar[t_idx])
                        and self._serialized_turns[t_idx]["turn_id"] in self._tombstoned_turn_ids
                        and self._serialized_turns[t_idx]["turn_id"] not in self._tombstoned_sidecar_ids
                    )
                )
                and (
                    max_phase is None
                    or self._serialized_turns[t_idx]["phase"] is None
                    or self._serialized_turns[t_idx]["phase"] <= max_phase
                )
                and (
                    max_timestamp is None
                    or self._serialized_turns[t_idx]["timestamp"] is None
                    or self._serialized_turns[t_idx]["timestamp"] <= max_timestamp
                )
            ]
            if not eligible_indices:
                continue
            if len(eligible_indices) == len(orig_indices):
                visible.append(copy.deepcopy(win))
            else:
                win_start = int(win.get("start_token", 0))
                win_end = int(win.get("end_token", win_start + int(win.get("token_count", 0))))
                clipped_pieces: list[str] = []
                clipped_indices: list[int] = []
                eligible_turns: list[dict[str, Any]] = []
                b_token_count = 0
                for i in eligible_indices:
                    turn_obj = self._serialized_turns[i]
                    t_text = turn_obj["serialized"]
                    span = self._turn_token_spans.get(i)
                    if span is None:
                        clipped_pieces.append(t_text)
                        clipped_indices.append(i)
                        eligible_turns.append(turn_obj)
                        b_token_count += estimate_token_count(t_text)
                        continue
                    t_start, t_end = span
                    clip_start = max(win_start, t_start)
                    clip_end = min(win_end, t_end)
                    if clip_end <= clip_start:
                        continue
                    t_toks = tokenize_with_offsets(t_text)
                    rel_start = clip_start - t_start
                    rel_end = min(clip_end - t_start, len(t_toks))
                    if rel_end <= rel_start or rel_start >= len(t_toks):
                        continue
                    s_char = t_toks[rel_start]["start"]
                    e_char = t_toks[rel_end - 1]["end"]
                    clipped_pieces.append(t_text[s_char:e_char])
                    clipped_indices.append(i)
                    eligible_turns.append(turn_obj)
                    b_token_count += rel_end - rel_start
                if not clipped_pieces:
                    continue
                b_text = "\n".join(clipped_pieces)
                b_hash = hashlib.sha256(b_text.encode("utf-8")).hexdigest()
                b_phases = [t["phase"] for t in eligible_turns if t["phase"] is not None]
                b_timestamps = [t["timestamp"] for t in eligible_turns if t["timestamp"] is not None]
                b_win = {
                    **copy.deepcopy(win),
                    "text": b_text,
                    "content_hash": b_hash,
                    "token_count": b_token_count,
                    "turn_indices": list(clipped_indices),
                    "turn_ids": [t["turn_id"] for t in eligible_turns],
                    "min_phase": min(b_phases) if b_phases else None,
                    "max_phase": max(b_phases) if b_phases else None,
                    "min_timestamp": min(b_timestamps) if b_timestamps else None,
                    "max_timestamp": max(b_timestamps) if b_timestamps else None,
                }
                visible.append(b_win)
                boundary_candidates.append(b_win)

        if not visible:
            return {
                "query": clean_query,
                "context_text": "",
                "entries": [],
                "selected_windows": [],
                "dense_candidate_count": 0,
                "token_count": 0,
                "turn_expansion_applied": False,
                "budget_policy_triggered": "NONE",
                "llm_ingestion_calls": 0,
            }

        ephemeral_vectors = (
            self._compute_missing_vectors(boundary_candidates, self._vector_by_hash)
            if boundary_candidates
            else {}
        )
        q_vec = self._compute_query_vector(clean_query) or [0.0] * self.dimensions
        cand_k = max(1, int(dense_candidate_k or self.dense_candidate_k))
        rerank_k = max(1, int(final_rerank_k or self.final_rerank_k))

        dense_scored: list[dict[str, Any]] = []
        for win in visible:
            doc_vec = self._vector_by_hash.get(win["content_hash"])
            if doc_vec is None:
                doc_vec = ephemeral_vectors.get(win["content_hash"], [])
            raw_cos = cosine_similarity(q_vec, doc_vec) if doc_vec else 0.0
            calibrated = (
                max(0.0, raw_cos)
                if self.offline
                else calibrate_query_similarity(raw_cos, model=self.model, query_vec=q_vec)
            )
            dense_scored.append(
                {
                    **copy.deepcopy(win),
                    "raw_cosine": round(raw_cos, 6),
                    "dense_score": round(calibrated, 6),
                }
            )

        dense_scored.sort(key=lambda w: (-w["dense_score"], w["window_index"]))
        dense_pool = dense_scored[:cand_k]

        selected = rerank_candidate_windows(
            clean_query,
            dense_pool,
            top_k=rerank_k,
            domain=self.domain,
            offline=self.offline,
            reranker_fn=reranker_fn or self.reranker_fn,
            endpoint=self.reranker_endpoint,
            reranker_model=self.reranker_model,
        )
        assembled = assemble_reader_evidence(
            selected,
            self._serialized_turns,
            max_evidence_tokens=max_evidence_tokens if max_evidence_tokens is not None else self.max_evidence_tokens,
            turn_expansion=self.turn_expansion if turn_expansion is None else turn_expansion,
            deduplicate_turns=self.deduplicate_turns if deduplicate_turns is None else deduplicate_turns,
            chronological_order=self.chronological_order if chronological_order is None else chronological_order,
        )
        return {
            "query": clean_query,
            **assembled,
            "selected_windows": selected,
            "dense_candidate_count": len(dense_pool),
            "llm_ingestion_calls": 0,
        }

    def get_stats(self) -> dict[str, Any]:
        return {
            "turn_count": len(self._raw_turns),
            "window_count": len(self._windows),
            "cached_vectors": len(self._vector_by_hash),
            "sidecar_record_count": sum(1 for r in self._sidecar_records if not r.get("deleted")),
            "mutation_proposal_count": len(self._mutation_log),
            "llm_ingestion_calls": 0,
        }


def create_raw_rag_index(**kwargs: Any) -> RawRagIndex:
    """Factory helper mirroring `@krusch/toolkit/raw-rag` `createRawRagIndex`."""
    return RawRagIndex(**kwargs)


# ============================================================================
# Harvested QM Patterns: Prompt-Injection-Safe Untrusted Block Framing,
# Multi-Source Round-Robin Recall Fusion & Cross-Turn Recall-Delta Tracking
# ============================================================================

_RECALL_DENIED_CODES = frozenset(
    {"denied", "disabled", "forbidden", "unauthorized", "access_denied", "revoked", "withheld"}
)
_UNICODE_LINEBREAK_RE = re.compile(r"\r\n?|[\u0085\u2028\u2029]")
_COLLAPSE_WS_RE = re.compile(r"[\s\u0085\u2028\u2029]+")
_UNSAFE_FENCE_CHARS_RE = re.compile(r"[`\s\r\n<>]")


def _short_fact_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def _normalize_recall_claim(text: Any) -> str:
    return _COLLAPSE_WS_RE.sub(" ", "" if text is None else str(text)).strip().lower()


def escape_untrusted_prompt_text(value: Any) -> str:
    """
    Neutralize prompt-escape vectors inside untrusted text:
    - Replaces triple backticks with modifier apostrophes (`ʼʼʼ`)
    - Normalizes CR, CRLF, and Unicode line breaks to `\\n`
    - Escapes XML closing tags (`</` -> `<\\/`)
    """
    if value is None:
        return ""
    text = str(value).replace("```", "\u02bc\u02bc\u02bc")
    text = _UNICODE_LINEBREAK_RE.sub("\n", text)
    return text.replace("</", "<\\/")


def quote_untrusted_block(value: Any, fence_label: str = "untrusted-data") -> str:
    """Quote untrusted text inside a fenced block, neutralizing fences, XML close tags, and Markdown headings."""
    safe_fence = _UNSAFE_FENCE_CHARS_RE.sub("", fence_label.strip()) if isinstance(fence_label, str) else ""
    if not safe_fence:
        safe_fence = "untrusted-data"
    escaped = escape_untrusted_prompt_text(value)
    lines: list[str] = []
    for line in escaped.split("\n"):
        trimmed = line.lstrip()
        if trimmed.startswith("#") and (len(trimmed) == 1 or trimmed[1] in "# \t"):
            lines.append("\\" + line)
        else:
            lines.append(line)
    return "\n".join([f"```{safe_fence}", *lines, "```"])


def _format_recall_heading(scope: str, provider: str, labels: Mapping[str, str] | None) -> str:
    raw_scope = labels.get(scope, scope) if isinstance(labels, Mapping) else scope
    clean_scope = _COLLAPSE_WS_RE.sub(" ", escape_untrusted_prompt_text(raw_scope)).strip() or "default"
    if provider and provider != "default":
        clean_prov = _COLLAPSE_WS_RE.sub(" ", escape_untrusted_prompt_text(provider)).strip()
        return f"### {clean_scope} · {clean_prov}"
    return f"### {clean_scope}"


def _render_grouped_recall_blocks(
    facts: Sequence[Mapping[str, Any]],
    labels: Mapping[str, str] | None,
    fence_label: str,
) -> str:
    blocks: dict[tuple[str, str], list[str]] = {}
    for fact in facts:
        scope = str(fact.get("scope") or "default")
        provider = str(fact.get("provider") or "default")
        blocks.setdefault((scope, provider), []).append(str(fact.get("text") or ""))
    rendered_parts: list[str] = []
    for (scope, provider), rows in blocks.items():
        heading = _format_recall_heading(scope, provider, labels)
        body = quote_untrusted_block("\n".join(rows), fence_label)
        rendered_parts.append(f"{heading}\n{body}")
    return "\n\n".join(rendered_parts)


def fuse_heterogeneous_recall(
    entries: Sequence[Mapping[str, Any]] | None = None,
    *,
    max_chars: int = 12_000,
    labels: Mapping[str, str] | None = None,
    fence_label: str = "untrusted-data",
    include_also_suffix: bool = False,
) -> dict[str, Any]:
    """
    Fuse recalled facts from heterogeneous scopes/providers WITHOUT comparing raw similarity scores:
    deduplicates normalized claims (preferring canonical ID-bearing rows), interleaves round-robin
    across `(scope, provider)` buckets, and enforces exact framed `max_chars` budget.
    """
    budget = max(0, int(max_chars)) if isinstance(max_chars, int) and not isinstance(max_chars, bool) else 12_000
    if not entries or budget == 0:
        return {"selected": [], "rendered": "", "total_chars": 0, "dropped_count": len(entries or [])}

    normalized: list[dict[str, Any]] = []
    for raw in entries:
        if not isinstance(raw, Mapping):
            continue
        raw_text = raw.get("text")
        if not isinstance(raw_text, str) or not raw_text.strip():
            continue
        scope = str(raw.get("scope") or "default")
        provider = str(raw.get("provider") or "default")
        raw_id = raw.get("id")
        fact_id = str(raw_id) if raw_id is not None and str(raw_id) else None
        raw_ref = raw.get("ref")
        ref = str(raw_ref) if raw_ref is not None and str(raw_ref) else None
        claim_key = _normalize_recall_claim(raw.get("claim") if raw.get("claim") is not None else raw_text)
        if not claim_key:
            continue
        normalized.append(
            {
                "scope": scope,
                "provider": provider,
                "id": fact_id,
                "ref": ref,
                "claim_key": claim_key,
                "text": raw_text.strip(),
                "has_claim": raw.get("claim") is not None,
            }
        )

    by_claim: dict[str, list[dict[str, Any]]] = {}
    for row in normalized:
        by_claim.setdefault(row["claim_key"], []).append(row)

    kept_ids: set[int] = set()
    for group in by_claim.values():
        canonical = next((r for r in group if r["id"] is not None), group[0])
        kept_ids.add(id(canonical))

    buckets: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for row in normalized:
        if id(row) not in kept_ids:
            continue
        buckets.setdefault((row["scope"], row["provider"]), []).append(row)

    bucket_lists = list(buckets.values())
    max_rounds = max((len(lst) for lst in bucket_lists), default=0)
    ordered_groups: list[list[dict[str, Any]]] = []
    for r_idx in range(max_rounds):
        for lst in bucket_lists:
            if r_idx < len(lst):
                primary = lst[r_idx]
                copies = [c for c in by_claim[primary["claim_key"]] if c is not primary]
                ordered_groups.append([primary, *copies])

    block_frame_len = len(quote_untrusted_block("", fence_label))

    def _quoted_body_len(text: str) -> int:
        return len(quote_untrusted_block(text, fence_label)) - block_frame_len

    def _fmt_addr(row: Mapping[str, Any]) -> str:
        if row.get("ref"):
            return str(row["ref"])
        if row["provider"] != "default" and row["id"] is not None:
            return f"{row['provider']}:{row['id']}"
        if row["id"] is not None:
            return f"[{row['scope']}] #{row['id']}"
        return f"{row['provider']}@{row['scope']}"

    selected: list[dict[str, Any]] = []
    opened_blocks: set[tuple[str, str]] = set()
    used_chars = 0
    dropped_count = 0

    for group in ordered_groups:
        placed = False

        for candidate in group:
            cand_addr = _fmt_addr(candidate)
            also: list[str] = []
            for copy in group:
                if copy is candidate:
                    continue
                addr = _fmt_addr(copy)
                if addr != cand_addr and addr not in also:
                    also.append(addr)

            b_key = (candidate["scope"], candidate["provider"])
            heading_str = _format_recall_heading(candidate["scope"], candidate["provider"], labels)
            overhead = (
                1
                if b_key in opened_blocks
                else (2 if opened_blocks else 0) + len(heading_str) + 1 + block_frame_len
            )
            room = max(0, budget - used_chars - overhead)
            if room <= 0:
                continue

            base_text = (
                f"{candidate['text']} (also {', '.join(also)})"
                if include_also_suffix and also
                else candidate["text"]
            )
            text_to_place = base_text
            if _quoted_body_len(base_text) > room:
                if candidate["id"] is not None or candidate["has_claim"]:
                    continue
                clipped = base_text[:room]
                escaped_len = _quoted_body_len(clipped)
                while clipped and escaped_len > room:
                    excess = escaped_len - room
                    clipped = clipped[: max(0, len(clipped) - excess)]
                    escaped_len = _quoted_body_len(clipped)
                text_to_place = clipped.strip()
                if not text_to_place:
                    continue

            cost = _quoted_body_len(text_to_place) + overhead
            if used_chars + cost > budget:
                continue

            used_chars += cost
            opened_blocks.add(b_key)
            item: dict[str, Any] = {
                "scope": candidate["scope"],
                "provider": candidate["provider"],
                "text": text_to_place,
                "also": also,
            }
            if candidate["id"] is not None:
                item["id"] = candidate["id"]
            selected.append(item)
            placed = True
            break
        if not placed:
            dropped_count += 1

    rendered = _render_grouped_recall_blocks(selected, labels, fence_label)
    return {
        "selected": selected,
        "rendered": rendered,
        "total_chars": len(rendered),
        "dropped_count": dropped_count,
    }


def compute_recall_delta(
    current_facts: Sequence[Mapping[str, Any]] | None = None,
    previous_snapshot: Mapping[str, Any] | None = None,
    *,
    held: Mapping[str, Mapping[str, Any]] | None = None,
    outcomes: Sequence[Mapping[str, Any]] | None = None,
    labels: Mapping[str, str] | None = None,
    fence_label: str = "untrusted-data",
) -> dict[str, Any]:
    """
    Compute cross-turn recall delta: emits only newly recalled/updated facts, reports per-scope
    withdrawn/consolidated counts, and raises an authorization-revocation notice when a prior
    scope or provider becomes denied or withheld.
    """
    current_norm: list[dict[str, Any]] = []
    for f in current_facts or []:
        if not isinstance(f, Mapping):
            continue
        raw_text = f.get("text")
        if not isinstance(raw_text, str) or not raw_text.strip():
            continue
        entry: dict[str, Any] = {
            "scope": str(f.get("scope") or "default"),
            "provider": str(f.get("provider") or "default"),
            "text": raw_text.strip(),
        }
        if f.get("id") is not None and str(f["id"]):
            entry["id"] = str(f["id"])
        current_norm.append(entry)

    current_shown = [
        {
            "scope": f["scope"],
            "provider": f["provider"],
            **({"id": f["id"]} if "id" in f else {}),
            "hash": _short_fact_hash(f["text"]),
        }
        for f in current_norm
    ]

    def _entry_key(s: Mapping[str, Any]) -> tuple[str, str | None, str, str]:
        return (str(s.get("scope")), s.get("id"), str(s.get("provider") or "default"), str(s.get("hash")))

    if not isinstance(previous_snapshot, Mapping) or not isinstance(previous_snapshot.get("shown"), list):
        rendered = _render_grouped_recall_blocks(current_norm, labels, fence_label)
        return {
            "text": rendered,
            "snapshot": {"shown": current_shown},
            "added_count": len(current_norm),
            "withdrawn_by_scope": {},
            "unauthorized": False,
        }

    prev_map = {_entry_key(s): s for s in previous_snapshot["shown"] if isinstance(s, Mapping)}
    curr_set = {_entry_key(s) for s in current_shown}
    curr_id_set = {(s["scope"], s["id"]) for s in current_shown if "id" in s}

    added_facts = [
        fact for idx, fact in enumerate(current_norm) if _entry_key(current_shown[idx]) not in prev_map
    ]
    added_text = _render_grouped_recall_blocks(added_facts, labels, fence_label)

    answered_by_source: dict[tuple[str, str], int] = {}
    for s in current_shown:
        if "id" not in s:
            sk = (s["scope"], s["provider"])
            answered_by_source[sk] = answered_by_source.get(sk, 0) + 1

    outcome_list = list(outcomes or [])

    def _find_outcome(scope: str, provider: str) -> Mapping[str, Any] | None:
        for o in outcome_list:
            if isinstance(o, Mapping) and str(o.get("scope")) == scope and str(o.get("provider") or "default") == provider:
                return o
        return None

    def _is_refused(outcome: Mapping[str, Any] | None) -> bool:
        if not outcome:
            return False
        out = str(outcome.get("outcome") or "").lower()
        code = str(outcome.get("code") or "").lower()
        return out in ("denied", "disabled") or code in _RECALL_DENIED_CODES

    next_shown = list(current_shown)
    kept_by_source: dict[tuple[str, str], int] = {}
    withdrawn_by_scope: dict[str, int] = {}
    unauthorized = False

    for key, prev in prev_map.items():
        if key in curr_set:
            continue
        p_scope = str(prev.get("scope") or "default")
        p_prov = str(prev.get("provider") or "default")
        if held is not None and p_scope not in held:
            unauthorized = True
            continue
        outcome = _find_outcome(p_scope, p_prov)
        if _is_refused(outcome):
            unauthorized = True
            continue
        if prev.get("id") is not None:
            if (p_scope, str(prev["id"])) in curr_id_set:
                continue
            if held is not None:
                scope_map = held.get(p_scope) or {}
                raw_held = scope_map.get(str(prev["id"]))
                held_text = (
                    raw_held
                    if isinstance(raw_held, str)
                    else raw_held.get("text") if isinstance(raw_held, Mapping) else None
                )
                held_hash = _short_fact_hash(held_text) if isinstance(held_text, str) else None
                if held_hash != prev.get("hash"):
                    withdrawn_by_scope[p_scope] = withdrawn_by_scope.get(p_scope, 0) + 1
                    continue
            next_shown.append(dict(prev))
        else:
            if outcome_list and p_prov != "default" and outcome is None:
                unauthorized = True
                continue
            sk = (p_scope, p_prov)
            room = max(1, answered_by_source.get(sk, 0)) if outcome and outcome.get("outcome") == "ok" else float("inf")
            kept = kept_by_source.get(sk, 0)
            if kept < room:
                next_shown.append(dict(prev))
                kept_by_source[sk] = kept + 1

    parts: list[str] = []
    if added_text:
        parts.append(f"New or updated memory facts:\n\n{added_text}")
    if withdrawn_by_scope:
        w_lines = []
        for scope, count in withdrawn_by_scope.items():
            raw_lbl = labels.get(scope, scope) if isinstance(labels, Mapping) else scope
            clean_lbl = _COLLAPSE_WS_RE.sub(" ", escape_untrusted_prompt_text(raw_lbl)).strip() or scope
            noun = "fact was" if count == 1 else "facts were"
            w_lines.append(f"{clean_lbl}: {count} earlier {noun} consolidated or removed; rely only on the current list.")
        parts.append("\n".join(w_lines))
    if unauthorized:
        parts.append(
            "Some previously recalled memory sources are no longer included. Do not rely on memory from sources that are not currently authorized."
        )

    return {
        "text": "\n\n".join(parts),
        "snapshot": {"shown": next_shown},
        "added_count": len(added_facts),
        "withdrawn_by_scope": withdrawn_by_scope,
        "unauthorized": unauthorized,
    }


# ── Information-Theoretic Relevance Re-Ranker (arXiv:2611.28231, Memanto) ────

_INFO_TOKEN_RE = re.compile(r"[a-zA-Z0-9_'-]{2,}")
_INFO_EXTRA_STOPWORDS = frozenset(
    {
        "please", "need", "needs", "want", "wants", "make", "just", "also",
        "appropriate", "today", "right", "now", "yours", "ours", "hers",
    }
)


def _tokenize_info_terms(text: Any, extra_stopwords: frozenset[str] | set[str] | None = None) -> list[str]:
    if not isinstance(text, str) or not text:
        return []
    out: list[str] = []
    for raw in _INFO_TOKEN_RE.findall(text):
        clean = raw.lower().strip("'_-")
        if len(clean) < 2:
            continue
        if clean in _STOPWORDS or clean in _INFO_EXTRA_STOPWORDS:
            continue
        if extra_stopwords and clean in extra_stopwords:
            continue
        out.append(clean)
    return out


def _parse_finite_float(value: Any, fallback: float | None = None) -> float | None:
    if isinstance(value, bool) or value is None:
        return fallback
    if isinstance(value, str) and not value.strip():
        return fallback
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return fallback
    return parsed if math.isfinite(parsed) else fallback


def _normalized_shannon_entropy(weights: Sequence[Any]) -> float:
    if len(weights) <= 1:
        return 0.0
    valid = [
        v for v in (_parse_finite_float(w, None) for w in weights)
        if v is not None and v >= 0.0
    ]
    if len(valid) <= 1:
        return 0.0
    positives = [v for v in valid if v > 0.0]
    if len(positives) <= 1:
        return 0.0
    total = sum(positives)
    if total <= 0.0:
        return 0.0
    entropy = -sum((w / total) * math.log2(w / total) for w in positives)
    return min(1.0, entropy / math.log2(len(valid)))


def build_corpus_information_index(
    documents: Sequence[str | Mapping[str, Any]] | None = None,
    *,
    stopwords: Sequence[str] | set[str] | frozenset[str] | None = None,
) -> dict[str, Any]:
    """Build an unsupervised corpus Shannon self-information (IDF) index (`I(w) = log2((N+1)/(df(w)+1))`)."""
    docs = list(documents or [])
    extra = frozenset(str(s).strip().lower() for s in stopwords if str(s).strip()) if stopwords else None
    df: dict[str, int] = {}
    for doc in docs:
        if isinstance(doc, str):
            text = doc
        elif isinstance(doc, Mapping):
            raw_content = doc.get("content")
            raw_text = doc.get("text")
            text = raw_content if isinstance(raw_content, str) else (raw_text if isinstance(raw_text, str) else "")
        else:
            text = ""
        for tok in set(_tokenize_info_terms(text, extra)):
            df[tok] = df.get(tok, 0) + 1
    doc_count = max(1, len(docs))
    idf = {tok: math.log2((doc_count + 1.0) / (count + 1.0)) for tok, count in df.items()}
    return {
        "doc_count": doc_count,
        "default_idf": math.log2(doc_count + 1.0),
        "idf": idf,
    }


def rerank_with_information_theoretic_relevance(
    query: str,
    candidates: Sequence[Mapping[str, Any]] | None = None,
    *,
    corpus_index: Mapping[str, Any] | None = None,
    info_weight: float | None = 0.40,
    top_k: int | None = None,
    head_limit: int | None = None,
    stopwords: Sequence[str] | set[str] | frozenset[str] | None = None,
) -> list[dict[str, Any]]:
    """Re-rank retrieval candidates via unsupervised information-theoretic relevance (`arXiv:2611.28231`)."""
    cand_list = list(candidates or [])
    if not cand_list:
        return []
    parsed_weight = _parse_finite_float(info_weight, None)
    weight = max(0.0, min(1.0, parsed_weight)) if parsed_weight is not None else 0.40
    extra = frozenset(str(s).strip().lower() for s in stopwords if str(s).strip()) if stopwords else None

    def _get_text(cand: Any) -> str:
        if not isinstance(cand, Mapping):
            return cand if isinstance(cand, str) else ""
        raw_t = cand.get("text")
        if isinstance(raw_t, str):
            return raw_t
        raw_c = cand.get("content")
        return raw_c if isinstance(raw_c, str) else ""

    if isinstance(corpus_index, Mapping) and isinstance(corpus_index.get("idf"), Mapping):
        idx_map = corpus_index["idf"]
        raw_def = corpus_index.get("default_idf")
        if raw_def is None:
            raw_def = corpus_index.get("defaultIdf")
        parsed_def = _parse_finite_float(raw_def, None)
        default_idf = parsed_def if parsed_def is not None else math.log2(len(cand_list) + 1.0)
    else:
        built = build_corpus_information_index([_get_text(c) for c in cand_list], stopwords=extra)
        idx_map = built["idf"]
        default_idf = float(built["default_idf"])

    q_tokens = set(_tokenize_info_terms(query, extra))
    q_total_info = sum(_parse_finite_float(idx_map.get(tok), default_idf) or default_idf for tok in q_tokens) or 1.0

    pool_df: dict[str, int] = {}
    cand_token_sets: list[set[str]] = []
    for cand in cand_list:
        toks = set(_tokenize_info_terms(_get_text(cand), extra))
        cand_token_sets.append(toks)
        for tok in toks:
            pool_df[tok] = pool_df.get(tok, 0) + 1
    pool_n = max(1, len(cand_list))

    dense_vals: list[float] = []
    for cand in cand_list:
        if isinstance(cand, Mapping):
            raw_d = cand.get("dense_score")
            if raw_d is None:
                raw_d = cand.get("denseScore")
            if raw_d is None:
                raw_d = cand.get("similarity")
        else:
            raw_d = 0.0
        dense_vals.append(_parse_finite_float(raw_d, 0.0) or 0.0)

    dense_mean = sum(dense_vals) / len(dense_vals)
    dense_var = sum((v - dense_mean) ** 2 for v in dense_vals) / len(dense_vals)
    dense_std = max(math.sqrt(dense_var), 1e-4)

    scored_entries: list[tuple[int, float, dict[str, Any]]] = []
    for idx, cand in enumerate(cand_list):
        safe_cand: dict[str, Any] = dict(cand) if isinstance(cand, Mapping) else {"text": _get_text(cand)}
        c_toks = cand_token_sets[idx]
        shared = q_tokens & c_toks

        corpus_info_gain = min(
            1.0,
            sum(_parse_finite_float(idx_map.get(tok), default_idf) or default_idf for tok in shared) / q_total_info,
        )
        pool_info = sum(math.log2((pool_n + 1.0) / (pool_df.get(tok, 0) + 1.0)) for tok in shared)
        pool_denom = max(1.0, math.log2(pool_n + 1.0) * max(1.0, min(len(q_tokens), 4)))
        pool_info_gain = min(1.0, pool_info / pool_denom)

        token_len = max(12, len(c_toks))
        info_density = min(1.0, (corpus_info_gain * 18.0) / math.log2(token_len + 2.0))

        raw_channels = safe_cand.get("channel_scores", safe_cand.get("channelScores"))
        signal_consensus = 0.5
        if isinstance(raw_channels, Sequence) and not isinstance(raw_channels, (str, bytes)) and len(raw_channels) > 0:
            valid_channels = [
                v for v in (_parse_finite_float(c, None) for c in raw_channels)
                if v is not None and v >= 0.0
            ]
            if valid_channels:
                active = sum(1 for v in valid_channels if v > 0.0)
                signal_consensus = (active / len(valid_channels)) * (0.5 + 0.5 * _normalized_shannon_entropy(valid_channels))

        z_dense = max(-6.0, min(6.0, (dense_vals[idx] - dense_mean) / dense_std))
        dense_surprisal = 1.0 / (1.0 + math.exp(-z_dense))

        info_rel = round(
            max(
                0.0,
                min(
                    1.0,
                    0.35 * corpus_info_gain
                    + 0.25 * pool_info_gain
                    + 0.15 * info_density
                    + 0.15 * signal_consensus
                    + 0.10 * dense_surprisal,
                ),
            ),
            6,
        )

        raw_base = None
        for key in ("base_score", "baseScore", "rerank_score", "rerankScore", "score"):
            if key in safe_cand and safe_cand[key] is not None:
                raw_base = safe_cand[key]
                break
        parsed_base = _parse_finite_float(raw_base, dense_vals[idx])
        base_score = max(0.0, min(1.0, parsed_base if parsed_base is not None else dense_vals[idx]))

        blended_score = round(max(0.0, min(1.0, (1.0 - weight) * base_score + weight * info_rel)), 6)
        safe_cand["info_relevance_score"] = info_rel
        safe_cand["blended_score"] = blended_score
        safe_cand["info_breakdown"] = {
            "corpus_info_gain": round(corpus_info_gain, 6),
            "pool_info_gain": round(pool_info_gain, 6),
            "info_density": round(info_density, 6),
            "signal_consensus": round(signal_consensus, 6),
            "dense_surprisal": round(dense_surprisal, 6),
        }
        scored_entries.append((idx, base_score, dense_vals[idx], safe_cand))

    scored_entries.sort(key=lambda entry: (-float(entry[3]["blended_score"]), -entry[2], entry[0]))
    ordered_entries = scored_entries
    if (
        isinstance(head_limit, int)
        and not isinstance(head_limit, bool)
        and 0 < head_limit < len(scored_entries)
    ):
        head = scored_entries[:head_limit]
        tail = sorted(scored_entries[head_limit:], key=lambda entry: (-entry[1], -entry[2], entry[0]))
        ordered_entries = head + tail

    scored = [entry[3] for entry in ordered_entries]
    if isinstance(top_k, int) and not isinstance(top_k, bool) and top_k > 0:
        return scored[:top_k]
    return scored


# ===========================================================================
# Harvested KITE Patterns (memoket/memoket-kite, Apache-2.0, arXiv:2610.41521)
# 1. Zero-LLM Premise Gate & Hedge-Contradiction Refusal Guard
# 2. Observation-Only ChannelLedger & Token-Neutral Evidence Displacement
# 3. Dead-Value Pruning + Ordered RELAX_ORDER & Dual-Date Relative-Time Rendering
# 4. Governed Topic DAG Lifecycle & Entity Digit-Guard Merge Proposals
# ===========================================================================

KITE_CANONICAL_REFUSAL: str = "No information"

KITE_POSTPROC_RULES: tuple[str, ...] = ("premise", "hedge")

KITE_DEFAULT_RELAX_ORDER: tuple[str, ...] = (
    "grep",
    "event",
    "obj",
    "kind",
    "place",
    "who",
    "entities",
    "time",
    "topics",
)

_KITE_POSSESSIVE_RE = re.compile(r"\b([A-Z][a-z]{2,})'s\s+\w+")
_KITE_PROPER_RUN_RE = re.compile(r"\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z0-9]{1,})*\b")
_KITE_ASCII_WORD_RE = re.compile(r"[a-zA-Z][a-zA-Z']{2,}")
_KITE_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]{2,}")
_KITE_ADVICE_QUESTION_RE = re.compile(
    r"\b(?:suggest|recommend(?:ations?)?|advice|advise|help me choose"
    r"|what would (?:be a good|suit|you recommend)|should i|could i)\b"
    r"|\bwould\s+\S+(?:\s+\S+){0,4}\s+(?:enjoy|like|prefer|suit)\b",
    re.I,
)
_KITE_REFUSAL_LIKE_RE = re.compile(
    r"\b(?:no information|cannot be determined|not mentioned|not specified|not stated"
    r"|insufficient (?:evidence|information)|no record|don't know|do not know"
    r"|does not mention|never mentioned)\b",
    re.I,
)
_KITE_HEDGE_RE = re.compile(
    r"there is no (?:evidence|information|record)"
    r"|no (?:evidence|information) (?:that|about|of)"
    r"|it is not (?:mentioned|specified|stated)",
    re.I,
)
_KITE_RELATIVE_TIME_RE = re.compile(
    r"\b(?:yesterday|today|tomorrow|tonight"
    r"|last\s+(?:night|week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend)"
    r"|next\s+(?:week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend)"
    r"|this\s+(?:morning|afternoon|evening|week|month|year|weekend)"
    r"|(?:\d+|a|an|few|several|couple\s+of)\s+(?:days?|weeks?|months?|years?)\s+(?:ago|later|earlier|from\s+now)"
    r"|in\s+(?:\d+|a|an|few|several)\s+(?:days?|weeks?|months?|years?)"
    r"|earlier\s+this\s+(?:week|month|year)|recently)\b",
    re.I,
)
_KITE_ISO_DATE_PREFIX_RE = re.compile(r"^\d{4}-\d{2}(?:-\d{2})?")

_KITE_QUESTION_STARTERS = frozenset(
    "what when where which who whom whose how why did do does have has had was "
    "were is are am can could would should will the".split()
)


def stem_lexical_tokens(text: Any) -> list[str]:
    """Language-agnostic lexical stemmer: 6-char lowercase ASCII prefixes + CJK bigrams."""
    if not isinstance(text, str) or not text:
        return []
    out = [w[:6] for w in _KITE_ASCII_WORD_RE.findall(text.lower())]
    for run in _KITE_CJK_RUN_RE.findall(text):
        out.extend(run[i : i + 2] for i in range(len(run) - 1))
    return out


_KITE_TIME_WORD_STEMS = frozenset(
    stem_lexical_tokens(
        "monday tuesday wednesday thursday friday saturday sunday january "
        "february march april may june july august september october november "
        "december today tomorrow yesterday weekend"
    )
)


def build_document_frequency_index(
    documents: Sequence[str | Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    """Build a deterministic per-stem document frequency index over a corpus."""
    by_token: dict[str, int] = {}
    doc_count = 0
    if not isinstance(documents, Sequence) or isinstance(documents, (str, bytes)):
        return {"doc_count": 0, "by_token": {}}
    for doc in documents:
        if isinstance(doc, str):
            text = doc
        elif isinstance(doc, Mapping):
            text = str(doc.get("text") if doc.get("text") is not None else doc.get("content") or "")
        else:
            text = ""
        doc_count += 1
        for stem in set(stem_lexical_tokens(text)):
            by_token[stem] = by_token.get(stem, 0) + 1
    return {"doc_count": doc_count, "by_token": by_token}


def _lookup_stem_df(stem: str, df_index: Any) -> int:
    if not df_index or not isinstance(stem, str) or not stem:
        return 0
    table = df_index
    if isinstance(df_index, Mapping):
        if isinstance(df_index.get("by_token"), Mapping):
            table = df_index["by_token"]
        elif isinstance(df_index.get("byToken"), Mapping):
            table = df_index["byToken"]
    if not isinstance(table, Mapping) or stem not in table:
        return 0
    val = table[stem]
    if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val):
        return max(0, int(val))
    if isinstance(val, (set, frozenset, list, tuple)):
        return len(val)
    return 0


def evaluate_premise_gate(
    question: Any,
    df_index: Any,
    *,
    intent: str = "",
    advice_pattern: re.Pattern[str] | None = None,
) -> dict[str, Any]:
    """Zero-LLM false-premise gate checking whether factual subject anchors have zero DF."""
    q = question if isinstance(question, str) else ""
    norm_intent = str(intent or "").strip().lower()
    advice_re = advice_pattern if isinstance(advice_pattern, re.Pattern) else _KITE_ADVICE_QUESTION_RE

    candidates: list[str] = list(_KITE_POSSESSIVE_RE.findall(q))
    for match in _KITE_PROPER_RUN_RE.finditer(q):
        if match.start() == 0:
            continue
        candidates.append(match.group(0))

    subjects: list[str] = []
    seen: set[str] = set()
    for raw_name in candidates:
        cleaned = raw_name.strip()
        key = cleaned.lower()
        if not key or key in seen or key in _KITE_QUESTION_STARTERS:
            continue
        seen.add(key)
        subjects.append(cleaned)

    absent_subjects: list[str] = []
    for subject in subjects:
        stems = [
            stem
            for stem in stem_lexical_tokens(subject)
            if len(stem) >= 3 and stem not in _KITE_TIME_WORD_STEMS
        ]
        if stems and all(_lookup_stem_df(stem, df_index) == 0 for stem in stems):
            absent_subjects.append(subject)

    premise_risk = bool(absent_subjects)
    stood_down_reason: str | None = None
    if premise_risk and (norm_intent == "speculative" or bool(advice_re.search(q))):
        premise_risk = False
        stood_down_reason = "speculative_intent" if norm_intent == "speculative" else "advice_question"

    return {
        "subjects": subjects,
        "absent_subjects": absent_subjects,
        "premise_risk": premise_risk,
        "stood_down_reason": stood_down_reason,
    }


def apply_epistemic_postproc(
    question: Any,
    answer: Any,
    *,
    premise_gate: Mapping[str, Any] | None = None,
    rules: Sequence[str] | str | None = None,
    allow_refusal: bool = True,
    advice_pattern: re.Pattern[str] | None = None,
    canonical_refusal: str = KITE_CANONICAL_REFUSAL,
) -> dict[str, Any]:
    """Deterministic zero-LLM answer post-processing with closed registry (`premise`, `hedge`)."""
    refusal = (
        canonical_refusal.strip()
        if isinstance(canonical_refusal, str) and canonical_refusal.strip()
        else KITE_CANONICAL_REFUSAL
    )
    if rules is None:
        raw_rules = list(KITE_POSTPROC_RULES)
    elif isinstance(rules, str):
        raw_rules = [part.strip() for part in rules.split(",") if part.strip()]
    elif isinstance(rules, Sequence) and not isinstance(rules, (bytes, bytearray)):
        raw_rules = [str(part).strip() for part in rules if str(part).strip()]
    else:
        raise TypeError("rules must be a string or sequence of rule names")

    enabled: set[str] = set()
    unknown: list[str] = []
    for rule_name in raw_rules:
        norm = rule_name.lower()
        if norm not in KITE_POSTPROC_RULES:
            unknown.append(norm)
        else:
            enabled.add(norm)
    if unknown:
        joined = ", ".join(sorted(unknown))
        raise ValueError(f"unknown post-processing rule(s): {joined}")

    q = question if isinstance(question, str) else ""
    original_answer = answer if isinstance(answer, str) else ""
    advice_re = advice_pattern if isinstance(advice_pattern, re.Pattern) else _KITE_ADVICE_QUESTION_RE
    is_advice = bool(advice_re.search(q))
    refusal_allowed = allow_refusal is not False

    if not enabled or not refusal_allowed or is_advice:
        return {
            "answer": original_answer,
            "pre_postproc_answer": original_answer,
            "refused_by_postproc": False,
            "fired": [],
        }

    fired: list[dict[str, Any]] = []
    current = original_answer
    gate = premise_gate if isinstance(premise_gate, Mapping) else None

    for rule_name in KITE_POSTPROC_RULES:
        if rule_name not in enabled or fired:
            continue
        if rule_name == "premise":
            trimmed = current.strip()
            gate_risk = bool(gate and (gate.get("premise_risk") is True or gate.get("premiseRisk") is True))
            if gate_risk and trimmed and not _KITE_REFUSAL_LIKE_RE.search(trimmed):
                current = refusal
                raw_subjects = gate.get("subjects") if gate else None
                raw_absent = (
                    gate.get("absent_subjects")
                    if gate and gate.get("absent_subjects") is not None
                    else (gate.get("absentSubjects") if gate else None)
                )
                fired.append(
                    {
                        "rule": "premise_refusal",
                        "subjects": list(raw_subjects) if isinstance(raw_subjects, Sequence) and not isinstance(raw_subjects, (str, bytes)) else [],
                        "absent_subjects": list(raw_absent) if isinstance(raw_absent, Sequence) and not isinstance(raw_absent, (str, bytes)) else [],
                    }
                )
        elif rule_name == "hedge":
            trimmed = current.strip()
            if len(trimmed) >= 40:
                match = _KITE_HEDGE_RE.search(trimmed)
                if match is not None:
                    remainder = (trimmed[: match.start()] + trimmed[match.end() :]).strip(" .,;\u2014-")
                    if len(remainder) >= 25 and _KITE_REFUSAL_LIKE_RE.match(trimmed) is None:
                        current = refusal
                        fired.append({"rule": "hedge_refusal", "hedge": match.group(0)})

    return {
        "answer": current,
        "pre_postproc_answer": original_answer,
        "refused_by_postproc": bool(fired),
        "fired": fired,
    }


def _non_neg_int(value: Any, fallback: int = 0) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return fallback
    return max(0, int(value))


class ChannelLedger:
    """Observation-only per-query channel token ledger excluding subset channels from totals."""

    def __init__(
        self,
        *,
        token_counter: Callable[[str], int] | None = None,
        subset_channels: Sequence[str] | set[str] | frozenset[str] | None = None,
    ) -> None:
        self._token_counter = token_counter if callable(token_counter) else estimate_token_count
        self._subset_channels = (
            frozenset(str(c) for c in subset_channels)
            if subset_channels is not None
            else frozenset({"bound_rows"})
        )
        self._channels: dict[str, dict[str, int]] = {}
        self._calls: list[dict[str, Any]] = []
        self._notes: dict[str, Any] = {}

    def charge(self, channel: str, *, compact: int = 0, real: int = 0, count: int = 1) -> None:
        name = str(channel or "").strip()
        if not name:
            raise ValueError("channel name must be non-empty")
        entry = self._channels.setdefault(name, {"compact": 0, "real": 0, "n": 0})
        entry["compact"] += _non_neg_int(compact, 0)
        entry["real"] += _non_neg_int(real, 0)
        entry["n"] += _non_neg_int(count, 0)

    def record_call(self, site: str, prompt_text: str = "") -> int:
        site_name = str(site or "").strip() or "unknown"
        tokens = _non_neg_int(self._token_counter(prompt_text if isinstance(prompt_text, str) else ""), 0)
        self._calls.append({"site": site_name, "prompt_tokens": tokens})
        return tokens

    def note(self, key: str, value: Any) -> None:
        k = str(key or "").strip()
        if not k:
            return
        self._notes[k] = value

    def snapshot(self) -> dict[str, Any]:
        channels_copy: dict[str, dict[str, int]] = {}
        compact_total = 0
        real_total = 0
        for name, entry in self._channels.items():
            channels_copy[name] = {
                "compact": entry["compact"],
                "real": entry["real"],
                "n": entry["n"],
            }
            if name not in self._subset_channels:
                compact_total += entry["compact"]
                real_total += entry["real"]
        reader_calls = [{"site": c["site"], "prompt_tokens": c["prompt_tokens"]} for c in self._calls]
        prompt_tokens_max = max((c["prompt_tokens"] for c in reader_calls), default=0)
        return {
            "channels": channels_copy,
            "reader_calls": reader_calls,
            "compact_total": compact_total,
            "real_total": real_total,
            "call_total": len(reader_calls),
            "prompt_tokens_max": prompt_tokens_max,
            "notes": dict(self._notes),
        }

    def reset(self) -> None:
        self._channels.clear()
        self._calls.clear()
        self._notes.clear()


def create_channel_ledger(
    *,
    token_counter: Callable[[str], int] | None = None,
    subset_channels: Sequence[str] | set[str] | frozenset[str] | None = None,
) -> ChannelLedger:
    """Create a fresh observation-only ChannelLedger."""
    return ChannelLedger(token_counter=token_counter, subset_channels=subset_channels)


def displace_evidence_token_neutral(
    existing_rows: Sequence[Mapping[str, Any]] | None = None,
    incoming_rows: Sequence[Mapping[str, Any]] | None = None,
    *,
    token_cap: int = 0,
    strict_swap: bool | None = None,
    enforce_hard_cap: bool = True,
    max_incoming: int = 8,
    row_overhead_tokens: int = 8,
    chronological_order: bool = False,
    token_counter: Callable[[Mapping[str, Any]], int] | None = None,
) -> dict[str, Any]:
    """Token-neutral second-round evidence displacement protecting bound/pinned rows."""
    existing = [
        row for row in (existing_rows or ()) if isinstance(row, Mapping)
    ]
    incoming = [
        row for row in (incoming_rows or ()) if isinstance(row, Mapping)
    ]
    cap = _non_neg_int(token_cap, 0)
    use_strict_swap = bool(strict_swap) if strict_swap is not None else (cap == 0)
    limit_in = (
        max_incoming
        if isinstance(max_incoming, int) and not isinstance(max_incoming, bool) and max_incoming > 0
        else 8
    )
    overhead = (
        int(row_overhead_tokens)
        if isinstance(row_overhead_tokens, (int, float))
        and not isinstance(row_overhead_tokens, bool)
        and math.isfinite(row_overhead_tokens)
        and row_overhead_tokens >= 0
        else 8
    )

    def _row_id(row: Mapping[str, Any], fallback_idx: int) -> str:
        for key in ("id", "entry_id", "entryId", "window_id", "windowId"):
            raw = row.get(key)
            if raw is not None and str(raw).strip() != "":
                return str(raw)
        return f"__row_{fallback_idx}"

    def _row_cost(row: Mapping[str, Any]) -> int:
        if callable(token_counter):
            return _non_neg_int(token_counter(row), 0)
        for key in ("token_count", "tokenCount"):
            raw = row.get(key)
            if isinstance(raw, (int, float)) and not isinstance(raw, bool) and math.isfinite(raw) and raw >= 0:
                return int(raw) + overhead
        text = str(row.get("text") if row.get("text") is not None else row.get("content") or "")
        return estimate_token_count(text) + overhead

    existing_id_set: set[str] = set()
    existing_meta: list[dict[str, Any]] = []
    for idx, row in enumerate(existing):
        rid = _row_id(row, idx)
        existing_id_set.add(rid)
        raw_score = None
        for key in ("score", "blended_score", "blendedScore", "rerank_score", "rerankScore", "dense_score", "denseScore"):
            if row.get(key) is not None:
                raw_score = row.get(key)
                break
        score = _parse_finite_float(raw_score, 0.0)
        existing_meta.append(
            {
                "row": row,
                "id": rid,
                "cost": _row_cost(row),
                "score": score if score is not None else 0.0,
                "pinned": bool(row.get("bound") or row.get("pinned")),
                "orig_idx": idx,
            }
        )

    dedup_incoming: list[dict[str, Any]] = []
    seen_incoming: set[str] = set()
    for i, row in enumerate(incoming):
        if len(dedup_incoming) >= limit_in:
            break
        rid = _row_id(row, len(existing) + i)
        if rid in existing_id_set or rid in seen_incoming:
            continue
        seen_incoming.add(rid)
        dedup_incoming.append({"row": row, "id": rid, "cost": _row_cost(row)})

    current_total = sum(item["cost"] for item in existing_meta)
    if not dedup_incoming:
        return {
            "rows": [item["row"] for item in existing_meta],
            "added_rows": [],
            "dropped_rows": [],
            "added_ids": [],
            "dropped_ids": [],
            "incoming_tokens": 0,
            "freed_tokens": 0,
            "total_tokens": current_total,
        }

    removable = sorted(
        (item for item in existing_meta if not item["pinned"]),
        key=lambda item: (item["score"], item["id"], item["orig_idx"]),
    )
    max_evictable = sum(item["cost"] for item in removable)
    pinned_total = current_total - max_evictable

    admitted = dedup_incoming
    max_incoming_budget: int | None = None
    if cap > 0 and enforce_hard_cap:
        max_incoming_budget = max(0, cap - pinned_total)
    if use_strict_swap:
        max_incoming_budget = (
            max_evictable
            if max_incoming_budget is None
            else min(max_incoming_budget, max_evictable)
        )
    if max_incoming_budget is not None:
        admitted = []
        acc = 0
        for item in dedup_incoming:
            if acc + item["cost"] <= max_incoming_budget:
                admitted.append(item)
                acc += item["cost"]

    incoming_tokens = sum(item["cost"] for item in admitted)
    if not admitted:
        return {
            "rows": [item["row"] for item in existing_meta],
            "added_rows": [],
            "dropped_rows": [],
            "added_ids": [],
            "dropped_ids": [],
            "incoming_tokens": 0,
            "freed_tokens": 0,
            "total_tokens": current_total,
        }

    overflow = max(0, current_total + incoming_tokens - cap) if cap > 0 else 0
    to_free = max(overflow, incoming_tokens) if use_strict_swap else overflow

    dropped_idx_set: set[int] = set()
    dropped_rows: list[Mapping[str, Any]] = []
    dropped_ids: list[str] = []
    freed_tokens = 0
    if to_free > 0:
        for item in removable:
            if freed_tokens >= to_free:
                break
            dropped_idx_set.add(item["orig_idx"])
            dropped_rows.append(item["row"])
            dropped_ids.append(item["id"])
            freed_tokens += item["cost"]

    kept_entries = [item for item in existing_meta if item["orig_idx"] not in dropped_idx_set]
    combined_entries = kept_entries + admitted

    if chronological_order:
        def _sort_key(item: dict[str, Any]) -> tuple[str, int, float, str]:
            r = item["row"]
            dt = str(r.get("date") or r.get("event_date") or r.get("eventDate") or r.get("session_date") or r.get("sessionDate") or "")
            raw_num = r.get("timestamp") if r.get("timestamp") is not None else r.get("order_key", r.get("orderKey"))
            num = _parse_finite_float(raw_num, None)
            return (dt, 0 if num is not None else 1, num if num is not None else 0.0, item["id"])

        combined_entries.sort(key=_sort_key)

    total_tokens = sum(item["cost"] for item in combined_entries)
    return {
        "rows": [item["row"] for item in combined_entries],
        "added_rows": [item["row"] for item in admitted],
        "dropped_rows": dropped_rows,
        "added_ids": [item["id"] for item in admitted],
        "dropped_ids": dropped_ids,
        "incoming_tokens": incoming_tokens,
        "freed_tokens": freed_tokens,
        "total_tokens": total_tokens,
    }


def has_relative_time_phrase(text: Any) -> bool:
    """Return True when text carries relative temporal phrasing."""
    if not isinstance(text, str) or not text:
        return False
    return bool(_KITE_RELATIVE_TIME_RE.search(text))


def execute_constraint_relaxation(
    query_constraints: Mapping[str, Any],
    *,
    match_fn: Callable[[dict[str, Any]], Sequence[str] | set[str]],
    has_postings_fn: Callable[[str, Any], bool] | None = None,
    relax_step_fn: Callable[[dict[str, Any], str], dict[str, Any] | None] | None = None,
    min_hits: int = 1,
    relax_order: Sequence[str] | None = None,
    posting_keys: Sequence[str] | None = None,
    pinned_keys: Sequence[str] | None = None,
    content_keys: Sequence[str] | None = None,
    require_content_anchor: bool = True,
) -> dict[str, Any]:
    """Two-phase symbolic constraint execution: dead-value pruning then ordered RELAX_ORDER."""
    if not callable(match_fn):
        raise TypeError("match_fn must be callable")
    min_needed = max(1, _non_neg_int(min_hits, 1))
    order = tuple(relax_order) if relax_order is not None else KITE_DEFAULT_RELAX_ORDER
    p_keys = set(posting_keys if posting_keys is not None else ("topics", "kind", "entities", "obj", "place", "event"))
    pin_keys = set(pinned_keys if pinned_keys is not None else ("units",))
    c_keys = set(
        content_keys
        if content_keys is not None
        else ("topics", "entities", "obj", "place", "event", "kind", "units", "grep", "grep_all", "grepAll", "entity_kind", "entityKind")
    )

    def _clone(src: Mapping[str, Any]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for k, v in (src.items() if isinstance(src, Mapping) else ()):
            if isinstance(v, list):
                out[k] = [dict(x) if isinstance(x, Mapping) else x for x in v]
            elif isinstance(v, tuple):
                out[k] = [dict(x) if isinstance(x, Mapping) else x for x in v]
            elif isinstance(v, Mapping):
                out[k] = dict(v)
            else:
                out[k] = v
        return out

    def _is_active(c: Mapping[str, Any], key: str) -> bool:
        if key not in c:
            return False
        v = c[key]
        if v is None or v == "":
            return False
        if isinstance(v, (list, tuple, set)):
            if key == "time":
                return any(isinstance(part, str) and part.strip() != "" for part in v)
            return len(v) > 0
        return True

    def _count_content(c: Mapping[str, Any]) -> int:
        return sum(1 for key in c_keys if _is_active(c, key))

    def _default_relax(c: dict[str, Any], key: str) -> dict[str, Any] | None:
        if not _is_active(c, key):
            return None
        nxt = _clone(c)
        if key == "topics" and isinstance(nxt.get("topics"), list):
            has_closed = any(isinstance(t, Mapping) and t.get("closure") is False for t in nxt["topics"])
            if has_closed:
                nxt["topics"] = [
                    {**t, "closure": True} if isinstance(t, Mapping) else t
                    for t in nxt["topics"]
                ]
                return nxt
            nxt["topics"] = []
            return nxt
        if key == "time":
            nxt["time"] = ["", ""]
            return nxt
        if isinstance(nxt.get(key), list):
            nxt[key] = []
            return nxt
        nxt[key] = ""
        return nxt

    def _norm_ids(res: Any) -> list[str]:
        if isinstance(res, (set, frozenset)):
            return sorted(str(x) for x in res)
        if isinstance(res, Sequence) and not isinstance(res, (str, bytes)):
            out: list[str] = []
            seen_ids: set[str] = set()
            for x in res:
                s = str(x)
                if s not in seen_ids:
                    seen_ids.add(s)
                    out.append(s)
            return out
        return []

    active = _clone(query_constraints)
    had_content = _count_content(active) > 0
    trace: list[dict[str, Any]] = []
    pruned_values: dict[str, list[Any]] = {}

    if callable(has_postings_fn):
        for key in sorted(p_keys):
            vals = active.get(key)
            if not isinstance(vals, list) or not vals:
                continue
            if key in pin_keys:
                missing_pinned = [val for val in vals if not has_postings_fn(key, val)]
                if missing_pinned:
                    trace.append({"stage": "halt_empty_pinned", "key": key, "missing": missing_pinned, "hits": 0})
                    return {
                        "ids": [],
                        "active_constraints": active,
                        "pruned_values": pruned_values,
                        "relaxed_keys": [],
                        "exhausted": True,
                        "trace": trace,
                    }
                continue
            live: list[Any] = []
            dead: list[Any] = []
            for val in vals:
                if has_postings_fn(key, val):
                    live.append(val)
                else:
                    dead.append(val)
            if dead:
                active[key] = live
                pruned_values[key] = dead
        if pruned_values:
            trace.append({"stage": "prune_dead", "pruned": pruned_values})

    if require_content_anchor and had_content and _count_content(active) == 0:
        trace.append({"stage": "halt_empty_anchor", "hits": 0})
        return {
            "ids": [],
            "active_constraints": active,
            "pruned_values": pruned_values,
            "relaxed_keys": [],
            "exhausted": True,
            "trace": trace,
        }

    ids = _norm_ids(match_fn(_clone(active)))
    trace.append({"stage": "initial_match", "hits": len(ids)})

    relaxed_keys: list[str] = []
    if len(ids) < min_needed:
        for key in order:
            if len(ids) >= min_needed:
                break
            if key in pin_keys or not _is_active(active, key):
                continue
            candidate = relax_step_fn(_clone(active), key) if callable(relax_step_fn) else _default_relax(active, key)
            if candidate is None:
                continue
            if require_content_anchor and had_content and _count_content(candidate) == 0:
                trace.append({"stage": "skip_last_anchor", "key": key})
                continue
            active = candidate
            relaxed_keys.append(key)
            ids = _norm_ids(match_fn(_clone(active)))
            trace.append({"stage": "relax", "key": key, "hits": len(ids)})

    return {
        "ids": ids,
        "active_constraints": active,
        "pruned_values": pruned_values,
        "relaxed_keys": relaxed_keys,
        "exhausted": len(ids) < min_needed,
        "trace": trace,
    }


def render_dual_date_fact(
    record: Mapping[str, Any],
    *,
    dual_date: bool = True,
    annotate_all: bool = False,
    speaker_label: bool = False,
    max_speaker_chars: int = 32,
) -> dict[str, Any]:
    """Dual-date + bounded speaker-label fact renderer preventing relative-date double shifts."""
    rec = record if isinstance(record, Mapping) else {}
    max_spk = (
        int(max_speaker_chars)
        if isinstance(max_speaker_chars, (int, float))
        and not isinstance(max_speaker_chars, bool)
        and math.isfinite(max_speaker_chars)
        and int(max_speaker_chars) >= 1
        else 32
    )
    text = str(rec.get("text") if rec.get("text") is not None else rec.get("content") or "").strip()

    raw_event = str(rec.get("event_date") or rec.get("eventDate") or "").strip()
    raw_session = str(rec.get("session_date") or rec.get("sessionDate") or "").strip()
    event_match = _KITE_ISO_DATE_PREFIX_RE.match(raw_event)
    session_match = _KITE_ISO_DATE_PREFIX_RE.match(raw_session)
    event_date = event_match.group(0) if event_match else ""
    session_date = session_match.group(0) if session_match else ""
    has_rel = has_relative_time_phrase(text)

    dates_differ = bool(event_date and session_date and event_date != session_date)
    dual_applied = bool(dual_date and dates_differ and (annotate_all or has_rel))
    effective_date = event_date or session_date

    if dual_applied:
        date_tag = f"[event: {event_date} | said: {session_date}]"
    elif effective_date:
        date_tag = f"[{effective_date}]"
    else:
        date_tag = ""

    raw_id = rec.get("id")
    id_part = f"({str(raw_id).strip()})" if raw_id is not None and str(raw_id).strip() else ""
    raw_src = rec.get("src")
    if isinstance(raw_src, str):
        src_list = [part for part in raw_src.strip().split() if part]
    elif isinstance(raw_src, Sequence) and not isinstance(raw_src, (bytes, bytearray)):
        src_list = [str(part).strip() for part in raw_src if str(part).strip()]
    else:
        src_list = []
    src_part = f"(src={' '.join(src_list)})" if src_list else ""

    body = text
    raw_speaker = rec.get("speaker")
    if speaker_label and raw_speaker:
        clean_speaker = re.sub(r"\s+", " ", str(raw_speaker)).strip()[:max_spk]
        if clean_speaker:
            body = f"{clean_speaker}: {body}"

    prefix = " ".join(part for part in (date_tag, id_part, src_part) if part)
    rendered = f"{prefix} {body}".strip() if prefix else body
    return {
        "rendered": rendered,
        "dual_date_applied": dual_applied,
        "has_relative_phrase": has_rel,
        "effective_date": effective_date,
    }


def normalize_vocab_code(value: Any) -> str:
    """Normalize a governed vocabulary / entity code (lowercase ASCII + CJK, `_` separator)."""
    s = str("" if value is None else value).strip().lower()
    return re.sub(r"[^a-z0-9_\u4e00-\u9fff]+", "_", s).strip("_")


class GovernedTopicDag:
    """Governed Topic DAG with admission caps, promotion, acyclicity, and merge rewrite maps."""

    def __init__(
        self,
        *,
        admission_k: int = 5,
        promote_units: int = 3,
        promote_buckets: int = 2,
        pool_max: int = 60,
    ) -> None:
        self.admission_k = max(1, _non_neg_int(admission_k, 5))
        self.promote_units = max(1, _non_neg_int(promote_units, 3))
        self.promote_buckets = max(1, _non_neg_int(promote_buckets, 2))
        self.pool_max = max(1, _non_neg_int(pool_max, 60))
        self._topics: dict[str, dict[str, Any]] = {}
        self._alias_to_topic: dict[str, str] = {}
        self._oplog: list[str] = []

    def _assert_acyclic(self) -> None:
        color: dict[str, int] = {}
        for start in sorted(self._topics):
            if color.get(start, 0) != 0:
                continue
            start_topic = self._topics.get(start)
            start_parents = sorted(start_topic["parents"]) if start_topic is not None else []
            color[start] = 1
            stack: list[tuple[str, list[str], int]] = [(start, start_parents, 0)]
            while stack:
                code, parents, idx = stack[-1]
                if idx >= len(parents):
                    color[code] = 2
                    stack.pop()
                    continue
                parent = parents[idx]
                stack[-1] = (code, parents, idx + 1)
                if parent not in self._topics:
                    continue
                st = color.get(parent, 0)
                if st == 1:
                    raise ValueError(f"taxonomy cycle at {parent}")
                if st == 0:
                    p_topic = self._topics.get(parent)
                    p_parents = sorted(p_topic["parents"]) if p_topic is not None else []
                    color[parent] = 1
                    stack.append((parent, p_parents, 0))

    def _children_of(self, code: str) -> list[str]:
        return sorted(c for c, t in self._topics.items() if code in t["parents"])

    def _touch(self, code: str, unit_id: str, bucket: str = "") -> None:
        topic = self._topics.get(code)
        if topic is not None and unit_id:
            topic["usage"][unit_id] = str("" if bucket is None else bucket)

    def define_root(self, code: str) -> str:
        norm = normalize_vocab_code(code)
        if not norm:
            raise ValueError("root topic code must be non-empty")
        if norm in self._topics:
            return norm
        self._topics[norm] = {
            "code": norm,
            "parents": set(),
            "status": "canonical",
            "aliases": set(),
            "born": "",
            "usage": {},
        }
        self._oplog.append(f"define_root {norm}")
        return norm

    def resolve_topic(self, surface: str) -> str | None:
        s = normalize_vocab_code(surface)
        if not s:
            return None
        direct = self._topics.get(s)
        if direct is not None and direct["status"] != "deprecated":
            return s
        return self._alias_to_topic.get(s)

    def propose_topic(self, code: str, parent: str, unit_id: str, bucket: str = "") -> str | None:
        norm = normalize_vocab_code(code)
        norm_parent = normalize_vocab_code(parent)
        unit = str("" if unit_id is None else unit_id).strip()
        if not norm:
            return None
        existing = self.resolve_topic(norm)
        if existing is not None:
            self._touch(existing, unit, bucket)
            return existing
        parent_code = self.resolve_topic(norm_parent)
        if parent_code is None:
            return None
        if unit:
            admitted = sum(1 for t in self._topics.values() if t["born"] == unit)
            if admitted >= self.admission_k:
                self._touch(parent_code, unit, bucket)
                return parent_code
        usage = {unit: str("" if bucket is None else bucket)} if unit else {}
        self._topics[norm] = {
            "code": norm,
            "parents": {parent_code},
            "status": "candidate",
            "aliases": set(),
            "born": unit,
            "usage": usage,
        }
        self._oplog.append(f"propose {norm} < {parent_code} @{unit}")
        return norm

    def alias_topic(self, surface: str, target_code: str) -> None:
        s = normalize_vocab_code(surface)
        code = normalize_vocab_code(target_code)
        if not s:
            raise ValueError("alias surface must be non-empty")
        if code not in self._topics:
            raise ValueError(f"alias target missing: {code}")
        if s in self._topics and s != code:
            raise ValueError(f"alias conflicts with existing topic code: {s}")
        if s != code:
            old_target = self._alias_to_topic.get(s)
            if old_target is not None and old_target != code and old_target in self._topics:
                self._topics[old_target]["aliases"].discard(s)
            self._topics[code]["aliases"].add(s)
            self._alias_to_topic[s] = code
            self._oplog.append(f"alias {s} -> {code}")

    def downset(
        self,
        code: str,
        *,
        max_depth: int = 3,
        max_width: int = 40,
        include_candidates: bool = False,
    ) -> list[str]:
        root = normalize_vocab_code(code)
        if root not in self._topics:
            return []
        bounded_width = max(1, _non_neg_int(max_width, 40))
        bounded_depth = _non_neg_int(max_depth, 3)
        out = {root}
        frontier = [root]
        for _ in range(bounded_depth):
            if not frontier:
                break
            nxt: set[str] = set()
            for c in frontier:
                for ch in self._children_of(c):
                    t = self._topics[ch]
                    if t["status"] == "deprecated":
                        continue
                    if t["status"] == "candidate" and not include_candidates:
                        continue
                    if ch not in out:
                        nxt.add(ch)
            remaining = bounded_width - len(out)
            if remaining <= 0:
                break
            sorted_nxt = sorted(nxt)
            admitted = sorted_nxt[:remaining]
            out.update(admitted)
            if len(admitted) < len(sorted_nxt):
                break
            frontier = admitted
        return sorted(out)

    def run_promotion_pass(self) -> list[str]:
        promoted: list[str] = []
        for code in sorted(self._topics):
            t = self._topics[code]
            if t["status"] != "candidate":
                continue
            distinct_buckets = {b for b in t["usage"].values() if b != ""}
            if len(t["usage"]) >= self.promote_units and len(distinct_buckets) >= self.promote_buckets:
                t["status"] = "canonical"
                promoted.append(code)
                self._oplog.append(f"promote {code}")
        return promoted

    def has_consolidation_pressure(self, pool_max: int | None = None) -> bool:
        limit = self.pool_max if pool_max is None else max(1, _non_neg_int(pool_max, self.pool_max))
        return sum(1 for t in self._topics.values() if t["status"] == "candidate") > limit

    def propose_topic_merges(self, *, min_shared: int = 2) -> list[tuple[str, str]]:
        by_parent: dict[str, list[dict[str, Any]]] = {}
        for t in self._topics.values():
            if t["status"] != "candidate":
                continue
            for parent in t["parents"]:
                by_parent.setdefault(parent, []).append(t)
        seen: set[tuple[str, str]] = set()
        pairs: list[tuple[str, str]] = []
        for group in by_parent.values():
            group.sort(key=lambda item: item["code"])
            for i, a in enumerate(group):
                for b in group[i + 1 :]:
                    key = (a["code"], b["code"])
                    if key in seen:
                        continue
                    shared = len(set(a["usage"]) & set(b["usage"]))
                    affix = (
                        a["code"].startswith(b["code"])
                        or b["code"].startswith(a["code"])
                        or a["code"].endswith(b["code"])
                        or b["code"].endswith(a["code"])
                    )
                    if shared >= min_shared or affix:
                        seen.add(key)
                        pairs.append(key)
        pairs.sort()
        return pairs

    def merge_topics(self, losers: Sequence[str], winner: str) -> dict[str, str]:
        win_code = normalize_vocab_code(winner)
        if win_code not in self._topics:
            raise ValueError(f"merge winner missing: {win_code}")

        backup_topics = {
            k: {
                "code": t["code"],
                "parents": set(t["parents"]),
                "status": t["status"],
                "aliases": set(t["aliases"]),
                "born": t["born"],
                "usage": dict(t["usage"]),
            }
            for k, t in self._topics.items()
        }
        backup_aliases = dict(self._alias_to_topic)
        backup_oplog_len = len(self._oplog)

        try:
            rewrite: dict[str, str] = {}
            win_obj = self._topics[win_code]
            for raw_lo in losers or ():
                lo = normalize_vocab_code(raw_lo)
                if not lo or lo == win_code or lo not in self._topics:
                    continue
                lo_obj = self._topics[lo]
                for ch in self._children_of(lo):
                    ch_obj = self._topics[ch]
                    ch_obj["parents"].discard(lo)
                    if ch == win_code:
                        for gp in lo_obj["parents"]:
                            if gp != win_code and gp != lo and gp in self._topics:
                                ch_obj["parents"].add(gp)
                    else:
                        ch_obj["parents"].add(win_code)
                win_obj["usage"].update(lo_obj["usage"])
                for alias in lo_obj["aliases"] | {lo}:
                    if alias != win_code:
                        prev_target = self._alias_to_topic.get(alias)
                        if prev_target is not None and prev_target != win_code and prev_target in self._topics:
                            self._topics[prev_target]["aliases"].discard(alias)
                        win_obj["aliases"].add(alias)
                        self._alias_to_topic[alias] = win_code
                for surf, tgt in list(self._alias_to_topic.items()):
                    if tgt == lo:
                        if surf == win_code:
                            del self._alias_to_topic[surf]
                            win_obj["aliases"].discard(surf)
                        else:
                            win_obj["aliases"].add(surf)
                            self._alias_to_topic[surf] = win_code
                del self._topics[lo]
                rewrite[lo] = win_code
                self._oplog.append(f"merge {lo} -> {win_code}")
            problems = self.check_invariants()
            if problems:
                raise ValueError(f"merge violates taxonomy invariants: {'; '.join(problems)}")
            return rewrite
        except Exception:
            self._topics = backup_topics
            self._alias_to_topic = backup_aliases
            del self._oplog[backup_oplog_len:]
            raise

    def check_invariants(self) -> list[str]:
        problems: list[str] = []
        try:
            self._assert_acyclic()
        except ValueError as exc:
            problems.append(str(exc))
        for code in sorted(self._topics):
            t = self._topics[code]
            for parent in sorted(t["parents"]):
                if parent not in self._topics:
                    problems.append(f"missing parent {parent} of {code}")
            if t["status"] == "candidate" and not t["parents"]:
                problems.append(f"orphan candidate {code}")
        for surf in sorted(self._alias_to_topic):
            target = self._alias_to_topic[surf]
            if target not in self._topics:
                problems.append(f"dangling topic alias {surf}->{target}")
            if surf in self._topics:
                problems.append(f"topic alias conflicts with topic code {surf}")
        return problems

    def render_tree(self, *, max_lines: int = 200, include_candidates: bool = True) -> str:
        roots = sorted(
            c for c, t in self._topics.items() if not t["parents"] and t["status"] != "deprecated"
        )
        lines: list[str] = []
        children_map: dict[str, list[str]] = {c: [] for c in self._topics}
        for c, t in self._topics.items():
            for p in t["parents"]:
                if p in children_map:
                    children_map[p].append(c)
        for p in children_map:
            children_map[p].sort()

        stack: list[tuple[str, int]] = [(root, 0) for root in reversed(roots)]
        while stack and len(lines) < max_lines:
            code, depth = stack.pop()
            t = self._topics.get(code)
            if t is None or t["status"] == "deprecated":
                continue
            if t["status"] == "candidate" and not include_candidates:
                continue
            suffix = "?" if t["status"] == "candidate" else ""
            lines.append("  " * depth + code + suffix)
            for ch in reversed(children_map.get(code, ())):
                stack.append((ch, depth + 1))
        return "\n".join(lines)

    def snapshot(self) -> dict[str, Any]:
        return {
            "topics": {
                c: {
                    "code": t["code"],
                    "status": t["status"],
                    "parents": sorted(t["parents"]),
                    "aliases": sorted(t["aliases"]),
                    "born": t["born"],
                    "usage": dict(sorted(t["usage"].items())),
                }
                for c, t in sorted(self._topics.items())
            },
            "aliases": dict(sorted(self._alias_to_topic.items())),
            "oplog": list(self._oplog),
        }


def create_governed_topic_dag(
    *,
    admission_k: int = 5,
    promote_units: int = 3,
    promote_buckets: int = 2,
    pool_max: int = 60,
) -> GovernedTopicDag:
    """Create a governed Topic DAG with bounded admission, promotion, and merge rewrites."""
    return GovernedTopicDag(
        admission_k=admission_k,
        promote_units=promote_units,
        promote_buckets=promote_buckets,
        pool_max=pool_max,
    )


def propose_entity_merges(
    entity_codes: Sequence[str] | None = None,
    *,
    min_len: int = 2,
    min_contain_len: int = 3,
    min_hamming_len: int = 4,
) -> list[dict[str, Any]]:
    """Deterministic entity alias-merge proposals with digit-bearing value guardrail."""
    if not isinstance(entity_codes, Sequence) or isinstance(entity_codes, (str, bytes)):
        return []
    m_len = max(1, _non_neg_int(min_len, 2))
    m_contain = max(1, _non_neg_int(min_contain_len, 3))
    m_hamming = max(1, _non_neg_int(min_hamming_len, 4))

    cleaned = sorted(
        {
            norm
            for raw in entity_codes
            if (norm := normalize_vocab_code(raw))
            and len(norm) >= m_len
            and not re.search(r"\d", norm)
        }
    )
    proposals: list[dict[str, Any]] = []
    for i, a in enumerate(cleaned):
        for b in cleaned[i + 1 :]:
            if a in b or b in a:
                if min(len(a), len(b)) >= m_contain:
                    proposals.append({"pair": (a, b), "reason": "containment"})
            elif len(a) == len(b) and len(a) >= m_hamming:
                if sum(x != y for x, y in zip(a, b)) == 1:
                    proposals.append({"pair": (a, b), "reason": "hamming_1"})
    return proposals
