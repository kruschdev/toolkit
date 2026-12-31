"""
krusch_toolkit.decide — Sovereign System 1 Decision Primitive (Python Parity).

Provides zero-dependency, non-autoregressive classification ("State + Typed Questions -> Probabilities")
over local `llama.cpp` `/v1/systemone` decision models (`vllm-d3`, `vllm-d3-flash`, `clef`) or
OpenAI-compatible 1-token `top_logprobs` endpoints with log-sum-exp variant marginalization, softmax
calibration, bounded LRU caching, and sub-millisecond deterministic fallback for offline CI environments
(krusch-law, krusch-authority-packs, krusch-biz).
"""

from __future__ import annotations

import base64
import copy
import hashlib
import json
import math
import os
import re
import time
import urllib.request
from collections import OrderedDict
from typing import Any, Callable, Dict, List, Optional, Sequence, Union

_STOPWORDS = frozenset({
    "does", "this", "that", "with", "from", "have", "what", "when", "where", "should", "which", "under"
})
_NEGATION_RE = re.compile(r"\b(not|never|prohibited|void|invalid|missing|false)\b", re.IGNORECASE)


def _normalize_system_one_url(raw_url: Optional[str]) -> str:
    first = next((part.strip() for part in str(raw_url or "").split(",") if part.strip()), "http://127.0.0.1:18080")
    base = first.rstrip("/").removesuffix("/v1/chat/completions") or "http://127.0.0.1:18080"
    return base if base.endswith("/v1/systemone") else f"{base}/v1/systemone"


def _safe_serialize_state(value: Any, fallback_empty: Optional[Dict[str, Any]] = None) -> str:
    if isinstance(value, str):
        return value
    try:
        return json.dumps(fallback_empty or {} if value is None else value, sort_keys=True, default=str)
    except Exception:
        return str(value if value is not None else "")


def _to_finite_prob(val: Any, fallback: float = 0.0) -> float:
    if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(float(val)):
        return fallback
    return max(0.0, min(1.0, float(val)))


def _detect_image_mime_type(raw_bytes: Union[bytes, bytearray, memoryview]) -> str:
    b = bytes(raw_bytes[:12])
    if len(b) >= 8 and b[:4] == b"\x89PNG":
        return "image/png"
    if len(b) >= 3 and b[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if len(b) >= 12 and b[:4] == b"RIFF" and b[8:12] == b"WEBP":
        return "image/webp"
    return "image/png"


def to_system_one_image_data_url(item: Union[str, bytes, bytearray, memoryview, Dict[str, Any]]) -> str:
    """
    Normalize an image input (data URL string, raw base64 string, bytes/bytearray, or `{"data", "mime_type"}`)
    into a `data:image/<ext>;base64,...` URI accepted by `/v1/systemone`.
    """
    if isinstance(item, str):
        trimmed = item.strip()
        if not trimmed:
            raise ValueError("Image string must not be empty")
        if trimmed.startswith("data:image/"):
            return trimmed
        return f"data:image/png;base64,{trimmed}"
    if isinstance(item, (bytes, bytearray, memoryview)):
        raw = bytes(item)
        if not raw:
            raise ValueError("Image buffer must not be empty")
        mime = _detect_image_mime_type(raw)
        return f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"
    if isinstance(item, dict) and "data" in item and item["data"] is not None:
        raw_mime = item.get("mime_type") or item.get("mimeType")
        mime = raw_mime if isinstance(raw_mime, str) and raw_mime.startswith("image/") else None
        inner = item["data"]
        if isinstance(inner, str):
            trimmed = inner.strip()
            if not trimmed:
                raise ValueError("Image string must not be empty")
            if trimmed.startswith("data:image/"):
                return trimmed
            return f"data:{mime or 'image/png'};base64,{trimmed}"
        if isinstance(inner, (bytes, bytearray, memoryview)):
            raw = bytes(inner)
            if not raw:
                raise ValueError("Image buffer must not be empty")
            resolved_mime = mime or _detect_image_mime_type(raw)
            return f"data:{resolved_mime};base64,{base64.b64encode(raw).decode('ascii')}"
    raise ValueError("Unsupported image input for system_one(); expected data URL, base64 string, or bytes")


def _extract_safe_choice_result(ans: Any, allowed_choices: Sequence[str]) -> Optional[Dict[str, Any]]:
    if not isinstance(ans, dict):
        return None
    choice = ans.get("choice")
    probs_obj = ans.get("probabilities")
    if not isinstance(choice, str) or choice not in allowed_choices or not isinstance(probs_obj, dict):
        return None
    probabilities = {
        c: round(_to_finite_prob(probs_obj[c] if c in probs_obj else 0.0, 0.0), 4)
        for c in allowed_choices
    }
    chosen_prob = probabilities[choice] if choice in probabilities else _to_finite_prob(ans.get("confidence"), 0.0)
    return {
        "choice": choice,
        "confidence": round(chosen_prob, 4),
        "probabilities": probabilities,
    }


def system_one(
    state: Union[str, Dict[str, Any], None],
    questions: Dict[str, Dict[str, Any]],
    images: Optional[Sequence[Union[str, bytes, bytearray, memoryview, Dict[str, Any]]]] = None,
    videos: Optional[Sequence[str]] = None,
    model: Optional[str] = None,
    endpoint: Optional[str] = None,
    timeout_s: float = 30.0,
    http_post: Optional[Callable[[str, Dict[str, Any], float], Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """
    Execute a native Jev / System One request (`POST /v1/systemone`) over a single shared state
    (plus optional multimodal `images` / `videos`) and one or more typed questions (`choice`, `noul`, `score`)
    in one prefill-only forward pass.
    """
    t0 = time.perf_counter()
    if not isinstance(questions, dict) or not questions:
        raise ValueError("system_one() requires a non-empty questions dict")

    resolved_model = model if model is not None else (os.environ.get("SYSTEM_ONE_MODEL") or "vllm-d3:q4_k_m")
    resolved_endpoint = endpoint if endpoint is not None else (os.environ.get("SYSTEM_ONE_URL") or "http://127.0.0.1:18080")
    normalized_images = [to_system_one_image_data_url(img) for img in images] if images else None
    normalized_videos = [str(v).strip() for v in videos if str(v).strip()] if videos else None

    payload: Dict[str, Any] = {
        "state": _safe_serialize_state(state, {}),
        "questions": questions,
    }
    if resolved_model:
        payload["model"] = resolved_model
    if normalized_images:
        payload["images"] = normalized_images
    if normalized_videos:
        payload["videos"] = normalized_videos

    url = _normalize_system_one_url(resolved_endpoint)
    if http_post is not None:
        data = http_post(url, payload, timeout_s)
    else:
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            data = json.loads(resp.read().decode("utf-8"))

    if not isinstance(data, dict) or not isinstance(data.get("answers"), dict):
        raise ValueError('System One response missing required "answers" object')

    usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
    return {
        "ok": True,
        "model": str(data.get("model") or resolved_model or ""),
        "answers": data["answers"],
        "usage": {
            "input_tokens": int(usage.get("input_tokens") or 0),
            "output_tokens": int(usage.get("output_tokens") or 0),
        },
        "latency_ms": round((time.perf_counter() - t0) * 1000, 2),
        "mode": "systemone",
    }


def classify_architectural_sheet(
    image: Union[str, bytes, bytearray, memoryview, Dict[str, Any]],
    state: str = "Inspect this architectural sheet, blueprint page, or 3D building render.",
    model: Optional[str] = None,
    endpoint: Optional[str] = None,
    timeout_s: float = 120.0,
    http_post: Optional[Callable[[str, Dict[str, Any], float], Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """
    Classify an architectural blueprint sheet, CAD elevation/plan drawing, or 3D house render
    in a single zero-CoT `/v1/systemone` multimodal pass (`output_tokens: 0`).
    """
    if image is None:
        raise ValueError("classify_architectural_sheet() requires an image")
    res = system_one(
        state=state,
        images=[image],
        model=model,
        endpoint=endpoint,
        timeout_s=timeout_s,
        http_post=http_post,
        questions={
            "view_type": {
                "type": "choice",
                "instructions": "What primary architectural view or projection does this image show?",
                "criteria": {
                    "floor_plan": "2D top-down orthographic floor plan showing rooms, walls, doors, and dimensions",
                    "exterior_elevation": "2D flat orthographic exterior building elevation views (Front/Rear/Left/Right or North/South/East/West)",
                    "cross_section": "2D vertical building cross-section cut showing floor levels, roof framing, and wall heights",
                    "roof_plan": "2D top-down roof plan showing ridges, valleys, hips, and roof pitch slopes",
                    "site_plan": "2D site/lot plan showing property lines, setbacks, grading, driveway, or landscaping",
                    "isometric_3d_render": "3D perspective, isometric, or cutaway shaded architectural model render",
                    "detail_or_callout": "Enlarged construction assembly detail (foundation footing, stair section, flashing, framing joint)",
                    "schedule_or_cover": "Cover sheet, general code notes, legend, or tabular door/window/finish schedule",
                },
            },
            "elevation_angle": {
                "type": "choice",
                "instructions": "If this image shows exterior elevation(s) or a 3D exterior view, which facade angle is depicted?",
                "criteria": {
                    "north_or_front": "Single front or North facade view (main entry / street-facing)",
                    "south_or_rear": "Single rear or South backyard facade view",
                    "east_or_right": "Single right-side or East facade view",
                    "west_or_left": "Single left-side or West facade view",
                    "multi_elevation_sheet": "Sheet containing multiple stacked or side-by-side elevation angles (e.g. North, South, East, West)",
                    "oblique_3d_corner": "3D oblique corner/isometric angle showing two facades and roof simultaneously",
                    "not_an_elevation": "Top-down plan, interior section, schedule, or cover sheet with no exterior facade view",
                },
            },
            "discipline": {
                "type": "choice",
                "instructions": "Which AEC trade discipline does this drawing or render primarily belong to?",
                "criteria": {
                    "architectural": "Architectural layout, elevations, sections, renderings, or door/window schedules (A-sheets)",
                    "structural": "Foundation slab/footings, framing plans, beams, shear walls, or structural details (S-sheets)",
                    "electrical": "Lighting, receptacles, circuits, panel schedules, or conduit routing (E-sheets)",
                    "plumbing": "Supply/DWV piping, fixtures, water heater, or riser diagrams (P-sheets)",
                    "mechanical_hvac": "HVAC ductwork, equipment, vents, or thermal zones (M-sheets)",
                    "civil_site": "Grading, storm drainage, utilities, or site survey (C-sheets)",
                },
            },
            "orientation": {
                "type": "choice",
                "instructions": "How is the image oriented relative to normal upright reading position?",
                "criteria": {
                    "upright_0": "Upright and readable without rotation (0 degrees)",
                    "rotated_90_cw": "Sideways, rotated 90 degrees clockwise",
                    "upside_down_180": "Upside down (180 degrees)",
                    "rotated_270_cw": "Sideways, rotated 90 degrees counter-clockwise (270 degrees clockwise)",
                },
            },
            "is_2d_blueprint": {
                "type": "noul",
                "instructions": "Is this a flat 2D orthographic CAD/blueprint line drawing rather than a 3D shaded render or photograph?",
            },
            "has_visual_defect": {
                "type": "noul",
                "instructions": "Are there obvious visual defects such as severe geometry clipping, floating building parts, corrupted/illegible scan lines, or missing roof/walls?",
            },
        },
    )
    a = res["answers"]
    vt = a.get("view_type") if isinstance(a.get("view_type"), dict) else {}
    ea = a.get("elevation_angle") if isinstance(a.get("elevation_angle"), dict) else {}
    disc = a.get("discipline") if isinstance(a.get("discipline"), dict) else {}
    orient = a.get("orientation") if isinstance(a.get("orientation"), dict) else {}
    is_2d = a.get("is_2d_blueprint") if isinstance(a.get("is_2d_blueprint"), dict) else {}
    defect = a.get("has_visual_defect") if isinstance(a.get("has_visual_defect"), dict) else {}

    view_choice = vt.get("choice") if isinstance(vt.get("choice"), str) else None
    view_probs = vt.get("probabilities") if isinstance(vt.get("probabilities"), dict) else {}
    raw_conf = view_probs[view_choice] if view_choice and view_choice in view_probs else vt.get("confidence")

    return {
        "ok": True,
        "model": res["model"],
        "view_type": view_choice,
        "view_probabilities": view_probs,
        "view_confidence": _to_finite_prob(raw_conf, 0.0),
        "elevation_angle": ea.get("choice") if isinstance(ea.get("choice"), str) else None,
        "elevation_probabilities": ea.get("probabilities") if isinstance(ea.get("probabilities"), dict) else {},
        "discipline": disc.get("choice") if isinstance(disc.get("choice"), str) else None,
        "discipline_probabilities": disc.get("probabilities") if isinstance(disc.get("probabilities"), dict) else {},
        "orientation": orient.get("choice") if isinstance(orient.get("choice"), str) else None,
        "is_2d_blueprint_prob": _to_finite_prob(is_2d.get("noul"), 0.0),
        "has_visual_defect_prob": _to_finite_prob(defect.get("noul"), 0.0),
        "answers": res["answers"],
        "usage": res["usage"],
        "latency_ms": res["latency_ms"],
        "mode": "systemone",
    }


def classify_jobsite_photo(
    image: Union[str, bytes, bytearray, memoryview, Dict[str, Any]],
    state: str = "Inspect this construction jobsite photograph or room capture.",
    model: Optional[str] = None,
    endpoint: Optional[str] = None,
    timeout_s: float = 120.0,
    http_post: Optional[Callable[[str, Dict[str, Any], float], Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """
    Classify a construction jobsite photo or room capture in a single zero-CoT `/v1/systemone`
    multimodal pass (`output_tokens: 0`).
    """
    if image is None:
        raise ValueError("classify_jobsite_photo() requires an image")
    res = system_one(
        state=state,
        images=[image],
        model=model,
        endpoint=endpoint,
        timeout_s=timeout_s,
        http_post=http_post,
        questions={
            "trade": {
                "type": "choice",
                "instructions": "Which primary construction trade does this jobsite photo depict?",
                "criteria": {
                    "electrical": "Electrical panels, wiring, conduit, junction boxes, lighting rough-in, or receptacles",
                    "plumbing": "Supply/DWV drain pipes, valves, manifolds, water heaters, tubs, or plumbing rough-in",
                    "framing_structural": "Wood/steel wall studs, joists, rafters, trusses, beams, sheathing, or foundation rebar/concrete",
                    "hvac_mechanical": "Ductwork, air handlers, furnaces, heat pumps, condensers, vents, or refrigerant lines",
                    "drywall_finishes": "Drywall hanging/taping, paint, tile, cabinetry, flooring, trim, or interior finish carpentry",
                    "exterior_site": "Roofing, siding, windows/doors exterior envelope, grading, trenching, or hardscape",
                    "general": "General room overview, material staging, or multi-trade jobsite condition",
                },
            },
            "phase": {
                "type": "choice",
                "instructions": "Which construction phase is shown in this photo?",
                "criteria": {
                    "pre_construction": "Existing condition prior to demolition, or active demolition/site clearing",
                    "foundation_slab": "Excavation, footings, rebar, under-slab plumbing, or concrete slab pour",
                    "rough_in": "Open wall/ceiling framing with exposed rough-in electrical, plumbing, or HVAC",
                    "insulation_drywall": "Installed batt/spray-foam insulation, vapor barrier, or unfinished drywall boarding/mudding",
                    "trim_finishes": "Painted walls, finished flooring, fixtures, trim, cabinets, or final punch-list state",
                },
            },
            "capture_quality": {
                "type": "choice",
                "instructions": "Evaluate the visual clarity and framing quality of this capture.",
                "criteria": {
                    "usable_sharp": "Sharp, adequately lit, and clearly framed for inspection or estimating",
                    "motion_blur": "Severely blurred due to camera shake or motion",
                    "underexposed_or_glare": "Too dark, blown-out flash glare, or illegible contrast",
                    "occluded_or_too_close": "Blocked by fingers/obstacles or extreme close-up lacking spatial context",
                },
            },
            "is_blurry_or_unusable": {
                "type": "noul",
                "instructions": "Is this photo too blurry, dark, glared, or occluded to reliably inspect construction work?",
            },
            "has_code_or_safety_hazard": {
                "type": "noul",
                "instructions": "Are there visible safety or building-code hazards (e.g., unguarded openings, exposed live wires, missing nail plates, over-notched joists, water intrusion, or improper support)?",
            },
            "shows_exposed_mep": {
                "type": "noul",
                "instructions": "Are exposed behind-the-wall MEP utilities (pipes, wires, conduits, or ducts) directly visible inside open framing cavities?",
            },
        },
    )
    a = res["answers"]
    tr = a.get("trade") if isinstance(a.get("trade"), dict) else {}
    ph = a.get("phase") if isinstance(a.get("phase"), dict) else {}
    cq = a.get("capture_quality") if isinstance(a.get("capture_quality"), dict) else {}
    blur = a.get("is_blurry_or_unusable") if isinstance(a.get("is_blurry_or_unusable"), dict) else {}
    haz = a.get("has_code_or_safety_hazard") if isinstance(a.get("has_code_or_safety_hazard"), dict) else {}
    mep = a.get("shows_exposed_mep") if isinstance(a.get("shows_exposed_mep"), dict) else {}

    trade_choice = tr.get("choice") if isinstance(tr.get("choice"), str) else None
    trade_probs = tr.get("probabilities") if isinstance(tr.get("probabilities"), dict) else {}
    raw_conf = trade_probs[trade_choice] if trade_choice and trade_choice in trade_probs else tr.get("confidence")

    return {
        "ok": True,
        "model": res["model"],
        "trade": trade_choice,
        "trade_probabilities": trade_probs,
        "trade_confidence": _to_finite_prob(raw_conf, 0.0),
        "phase": ph.get("choice") if isinstance(ph.get("choice"), str) else None,
        "phase_probabilities": ph.get("probabilities") if isinstance(ph.get("probabilities"), dict) else {},
        "capture_quality": cq.get("choice") if isinstance(cq.get("choice"), str) else None,
        "capture_quality_probabilities": cq.get("probabilities") if isinstance(cq.get("probabilities"), dict) else {},
        "is_blurry_or_unusable_prob": _to_finite_prob(blur.get("noul"), 0.0),
        "has_safety_or_code_hazard_prob": _to_finite_prob(haz.get("noul"), 0.0),
        "shows_exposed_mep_prob": _to_finite_prob(mep.get("noul"), 0.0),
        "answers": res["answers"],
        "usage": res["usage"],
        "latency_ms": res["latency_ms"],
        "mode": "systemone",
    }


def classify_blueprint_crop(
    image: Union[str, bytes, bytearray, memoryview, Dict[str, Any]],
    state: str = "Inspect this cropped region or callout extracted from an architectural or engineering drawing sheet.",
    model: Optional[str] = None,
    endpoint: Optional[str] = None,
    timeout_s: float = 120.0,
    http_post: Optional[Callable[[str, Dict[str, Any], float], Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """
    Classify a cropped region or callout from an architectural/engineering blueprint sheet
    in a single zero-CoT `/v1/systemone` multimodal pass (`output_tokens: 0`).
    """
    if image is None:
        raise ValueError("classify_blueprint_crop() requires an image")
    res = system_one(
        state=state,
        images=[image],
        model=model,
        endpoint=endpoint,
        timeout_s=timeout_s,
        http_post=http_post,
        questions={
            "crop_kind": {
                "type": "choice",
                "instructions": "What type of architectural drawing region or callout is shown in this crop?",
                "criteria": {
                    "detail_callout": "Enlarged construction assembly detail, section detail, footing/framing/flashing callout",
                    "schedule_table": "Tabular door, window, finish, fixture, panel, or structural schedule grid",
                    "title_block": "Sheet title block containing project name, architect stamp, revision dates, and sheet number (e.g. A1.01)",
                    "north_arrow_or_scale": 'Graphic scale bar, architectural scale notation (e.g. 1/4" = 1\'-0"), or North arrow symbol',
                    "room_plan_region": "Cropped 2D floor-plan room/zone layout showing walls, door swings, fixtures, and room labels",
                    "elevation_facade_region": "Cropped 2D exterior or interior elevation view showing facade materials, windows, or cabinetry",
                    "general_notes": "Text-heavy code compliance notes, abbreviations legend, or specification paragraphs",
                },
            },
            "orientation": {
                "type": "choice",
                "instructions": "How is this crop oriented relative to normal upright reading position?",
                "criteria": {
                    "upright_0": "Upright and readable without rotation (0 degrees)",
                    "rotated_90_cw": "Sideways, rotated 90 degrees clockwise",
                    "upside_down_180": "Upside down (180 degrees)",
                    "rotated_270_cw": "Sideways, rotated 90 degrees counter-clockwise (270 degrees clockwise)",
                },
            },
            "has_scale_bar_or_text": {
                "type": "noul",
                "instructions": 'Does this crop contain an explicit graphic scale bar or printed architectural scale ratio (such as 1/4" = 1\'-0" or 1:50)?',
            },
            "has_dimension_strings": {
                "type": "noul",
                "instructions": "Does this crop contain explicit numeric architectural dimension callouts or tick-marked dimension lines?",
            },
        },
    )
    a = res["answers"]
    ck = a.get("crop_kind") if isinstance(a.get("crop_kind"), dict) else {}
    orient = a.get("orientation") if isinstance(a.get("orientation"), dict) else {}
    sb = a.get("has_scale_bar_or_text") if isinstance(a.get("has_scale_bar_or_text"), dict) else {}
    dm = a.get("has_dimension_strings") if isinstance(a.get("has_dimension_strings"), dict) else {}

    crop_choice = ck.get("choice") if isinstance(ck.get("choice"), str) else None
    crop_probs = ck.get("probabilities") if isinstance(ck.get("probabilities"), dict) else {}
    raw_conf = crop_probs[crop_choice] if crop_choice and crop_choice in crop_probs else ck.get("confidence")

    return {
        "ok": True,
        "model": res["model"],
        "crop_kind": crop_choice,
        "crop_probabilities": crop_probs,
        "crop_confidence": _to_finite_prob(raw_conf, 0.0),
        "orientation": orient.get("choice") if isinstance(orient.get("choice"), str) else None,
        "has_scale_bar_or_text_prob": _to_finite_prob(sb.get("noul"), 0.0),
        "has_dimension_strings_prob": _to_finite_prob(dm.get("noul"), 0.0),
        "answers": res["answers"],
        "usage": res["usage"],
        "latency_ms": res["latency_ms"],
        "mode": "systemone",
    }


def calibrate_choice_logprobs(
    top_logprobs: Optional[Sequence[Dict[str, Any]]] = None,
    choices: Sequence[str] = ("YES", "NO"),
) -> Dict[str, Any]:
    """
    Numerically stable softmax over log-probabilities for a fixed set of choices.
    Marginalizes across casing/whitespace surface token variants ("YES", "Yes", " YES") via log-sum-exp.
    """
    valid_choices = [str(c) for c in choices] if choices and len(choices) >= 2 else ["YES", "NO"]
    logprob_map: Dict[str, float] = {}

    if top_logprobs:
        norm_choices = [(raw, re.sub(r"[^A-Z0-9_-]", "", raw.strip().upper())) for raw in valid_choices]
        for entry in top_logprobs:
            if not isinstance(entry, dict):
                continue
            token = entry.get("token")
            logprob = entry.get("logprob")
            if (
                not isinstance(token, str)
                or isinstance(logprob, bool)
                or not isinstance(logprob, (int, float))
                or not math.isfinite(float(logprob))
            ):
                continue
            clean_token = re.sub(r"[^A-Z0-9_-]", "", token.strip().upper())
            if not clean_token:
                continue

            exact = [(raw, norm) for raw, norm in norm_choices if norm and clean_token == norm]
            super_matches = [(raw, norm) for raw, norm in norm_choices if norm and clean_token.startswith(norm)]
            if exact:
                targets = exact
            elif super_matches:
                max_len = max(len(norm) for _, norm in super_matches)
                targets = [(raw, norm) for raw, norm in super_matches if len(norm) == max_len]
            else:
                targets = [(raw, norm) for raw, norm in norm_choices if norm and norm.startswith(clean_token)]
            for c, _norm in targets:
                prev = logprob_map.get(c)
                lp = float(logprob)
                if prev is None:
                    logprob_map[c] = lp
                else:
                    m = max(prev, lp)
                    logprob_map[c] = m + math.log(math.exp(prev - m) + math.exp(lp - m))

    if not logprob_map:
        uniform = round(1.0 / len(valid_choices), 4)
        return {
            "choice": valid_choices[0],
            "confidence": 0.0,
            "probabilities": {c: uniform for c in valid_choices},
            "matched_logprobs": False,
        }

    observed_logits = [logprob_map[c] for c in valid_choices if c in logprob_map]
    max_logit = max(observed_logits)
    exps = [math.exp(logprob_map[c] - max_logit) if c in logprob_map else 0.0 for c in valid_choices]
    sum_exp = sum(exps) or 1.0

    probabilities: Dict[str, float] = {}
    best_idx = 0
    best_prob = -1.0
    for i, c in enumerate(valid_choices):
        p = exps[i] / sum_exp
        probabilities[c] = round(p, 4)
        if p > best_prob:
            best_prob = p
            best_idx = i

    return {
        "choice": valid_choices[best_idx],
        "confidence": round(best_prob, 4),
        "probabilities": probabilities,
        "matched_logprobs": True,
    }


def evaluate_deterministic_decision(
    state: Union[str, Dict[str, Any], None],
    question: str,
    choices: Sequence[str] = ("YES", "NO"),
) -> Dict[str, Any]:
    """
    Sub-millisecond deterministic lexical/negation fallback when LLM is unreachable or CI=true / MOCK_LLM=1.
    """
    valid_choices = [str(c) for c in choices] if choices and len(choices) >= 2 else ["YES", "NO"]
    state_str = _safe_serialize_state(state, {})
    combined = f"{state_str}\n{question or ''}".lower()

    scores: List[float] = []
    for choice in valid_choices:
        lower_choice = choice.lower()
        if lower_choice in ("yes", "true"):
            q_tokens = [
                t for t in re.sub(r"[^a-z0-9\s]", " ", (question or "").lower()).split()
                if len(t) > 3 and t not in _STOPWORDS
            ]
            if not q_tokens:
                scores.append(0.5)
                continue
            lower_state = state_str.lower()
            hits = sum(1 for t in q_tokens if t in lower_state)
            has_negation = bool(_NEGATION_RE.search(lower_state)) and not bool(_NEGATION_RE.search(question or ""))
            ratio = hits / len(q_tokens)
            scores.append(max(0.1, ratio - 0.45) if has_negation else ratio)
        elif lower_choice in ("no", "false"):
            scores.append(0.45)
        else:
            tokens = [t for t in re.split(r"[^a-z0-9]+", lower_choice) if len(t) >= 2]
            match_score = 0.1 + sum(0.6 for t in tokens if t in combined)
            scores.append(match_score)

    max_score = max(scores)
    exps = [math.exp((s - max_score) * 3.0) for s in scores]
    sum_exp = sum(exps) or 1.0

    probabilities: Dict[str, float] = {}
    best_idx = 0
    best_prob = -1.0
    for i, c in enumerate(valid_choices):
        p = exps[i] / sum_exp
        probabilities[c] = round(p, 4)
        if p > best_prob:
            best_prob = p
            best_idx = i

    return {
        "choice": valid_choices[best_idx],
        "confidence": round(best_prob, 4),
        "probabilities": probabilities,
    }


def decide(
    state: Union[str, Dict[str, Any], None],
    question: str,
    choices: Sequence[str] = ("YES", "NO"),
    provider: Optional[str] = None,
    model: Optional[str] = None,
    endpoint: Optional[str] = None,
    timeout_s: float = 2.5,
    http_post: Optional[Callable[[str, Dict[str, Any], float], Dict[str, Any]]] = None,
    fallback: bool = False,
) -> Dict[str, Any]:
    """
    Executes a System 1 decision against `/v1/systemone` (`provider="systemone"`) or an OpenAI-compatible
    vLLM / Ollama 1-token `top_logprobs` endpoint.
    """
    t0 = time.perf_counter()
    if not question or not isinstance(question, str):
        raise ValueError("decide() requires a non-empty question string")
    if state is not None and not isinstance(state, (str, dict)):
        raise ValueError("state must be None, a string, or a dict")
    if not choices or not isinstance(choices, (list, tuple)) or len(choices) < 2:
        raise ValueError("choices must be a non-empty sequence")
    if any(not isinstance(c, str) or not c.strip() for c in choices):
        raise ValueError("each choice must be a non-empty string")

    valid_choices = [str(c) for c in choices]

    if (
        fallback
        or os.environ.get("MOCK_LLM_FORCE_DETERMINISTIC") == "1"
        or (http_post is None and os.environ.get("CI") == "true")
    ):
        det = evaluate_deterministic_decision(state, question, valid_choices)
        return {
            **det,
            "latency_ms": round((time.perf_counter() - t0) * 1000, 2),
            "mode": "deterministic_fallback",
        }

    use_system_one = (
        str(provider or "").lower() == "systemone"
        or str(endpoint or "").strip().rstrip("/").endswith("/v1/systemone")
    )
    if use_system_one:
        try:
            if http_post is None and os.environ.get("MOCK_LLM") == "1":
                raise ConnectionError("MOCK_LLM=1 without http_post")
            res = system_one(
                state=state,
                questions={
                    "decision": {
                        "type": "choice",
                        "instructions": question,
                        "criteria": {c: None for c in valid_choices},
                    }
                },
                model=model,
                endpoint=endpoint,
                timeout_s=timeout_s,
                http_post=http_post,
            )
            parsed = _extract_safe_choice_result(res["answers"].get("decision"), valid_choices)
            if parsed is not None:
                return {
                    **parsed,
                    "latency_ms": res["latency_ms"],
                    "mode": "systemone",
                }
        except Exception:
            pass
        det = evaluate_deterministic_decision(state, question, valid_choices)
        return {
            **det,
            "latency_ms": round((time.perf_counter() - t0) * 1000, 2),
            "mode": "deterministic_fallback",
        }

    target_model = model or os.environ.get("OLLAMA_FAST_MODEL", "qwen2.5-coder:7b")
    target_endpoint = endpoint or os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")

    state_text = _safe_serialize_state(state, {})
    system_prompt = f"Respond with ONLY one word from the allowed choices: {', '.join(valid_choices)}."
    user_prompt = f"Context: {state_text}\nQuestion: {question}\nChoices: {', '.join(valid_choices)}\nAnswer:"

    base_url = target_endpoint.split(",")[0].strip().rstrip("/")
    if base_url.endswith("/v1/chat/completions"):
        url = base_url
    elif base_url.endswith("/v1"):
        url = f"{base_url}/chat/completions"
    else:
        url = f"{base_url}/v1/chat/completions"

    payload = {
        "model": target_model,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "max_tokens": 1,
        "temperature": 0,
        "logprobs": True,
        "top_logprobs": min(10, max(5, len(valid_choices) * 2)),
        "keep_alive": -1,
    }

    try:
        if http_post is not None:
            data = http_post(url, payload, timeout_s)
        elif os.environ.get("MOCK_LLM") == "1":
            raise ConnectionError("MOCK_LLM=1 without http_post")
        else:
            req = urllib.request.Request(
                url,
                data=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                data = json.loads(resp.read().decode("utf-8"))

        first_choice = (data.get("choices") or [{}])[0]
        logprobs_obj = first_choice.get("logprobs") or {}
        content_items = logprobs_obj.get("content") or []
        top_logprobs = (
            content_items[0].get("top_logprobs")
            if content_items and isinstance(content_items[0], dict)
            else (logprobs_obj.get("top_logprobs") or [None])[0]
        )

        if isinstance(top_logprobs, list) and top_logprobs:
            calibrated = calibrate_choice_logprobs(top_logprobs, valid_choices)
            if calibrated["matched_logprobs"]:
                return {
                    "choice": calibrated["choice"],
                    "confidence": calibrated["confidence"],
                    "probabilities": calibrated["probabilities"],
                    "latency_ms": round((time.perf_counter() - t0) * 1000, 2),
                    "mode": "logprobs",
                }

        raw_text = str((first_choice.get("message") or {}).get("content") or first_choice.get("text") or "").strip().upper()
        matched = (
            next((c for c in valid_choices if c.strip() and raw_text == c.strip().upper()), None)
            if raw_text
            else None
        )
        if matched is None and raw_text:
            matched = next(
                (
                    c
                    for c in sorted(valid_choices, key=lambda x: len(x.strip()), reverse=True)
                    if c.strip() and raw_text.startswith(c.strip().upper())
                ),
                None,
            )
        if matched is not None:
            rem = round(0.1 / max(1, len(valid_choices) - 1), 4)
            probabilities = {c: (0.9 if c == matched else rem) for c in valid_choices}
            return {
                "choice": matched,
                "confidence": 0.9,
                "probabilities": probabilities,
                "latency_ms": round((time.perf_counter() - t0) * 1000, 2),
                "mode": "token",
            }
    except Exception:
        pass

    det = evaluate_deterministic_decision(state, question, valid_choices)
    return {
        **det,
        "latency_ms": round((time.perf_counter() - t0) * 1000, 2),
        "mode": "deterministic_fallback",
    }


def decide_batch(
    state: Union[str, Dict[str, Any], None],
    questions: Sequence[Union[str, Dict[str, Any]]],
    **kwargs: Any,
) -> List[Dict[str, Any]]:
    """
    Evaluates a sequence of System 1 questions against a shared state context.
    When `provider="systemone"` (or `/v1/systemone` endpoint), executes all questions in a single forward pass.
    """
    if not questions:
        return []
    use_system_one = (
        str(kwargs.get("provider") or "").lower() == "systemone"
        or str(kwargs.get("endpoint") or "").strip().rstrip("/").endswith("/v1/systemone")
    )
    is_offline = (
        bool(kwargs.get("fallback"))
        or os.environ.get("MOCK_LLM_FORCE_DETERMINISTIC") == "1"
        or (kwargs.get("http_post") is None and os.environ.get("CI") == "true")
    )
    if use_system_one and not is_offline:
        if state is not None and not isinstance(state, (str, dict)):
            raise ValueError("state must be None, a string, or a dict")
        default_choices = kwargs.get("choices", ("YES", "NO"))
        normalized: List[Dict[str, Any]] = []
        for idx, q in enumerate(questions):
            if isinstance(q, str):
                q_text = q
                raw_ch = default_choices
            elif isinstance(q, dict):
                q_text = q.get("question")
                raw_ch = default_choices if q.get("choices") is None else q.get("choices")
            else:
                raise ValueError("each question must be a string or dict")
            if not q_text or not isinstance(q_text, str) or not q_text.strip():
                raise ValueError("decide_batch() requires non-empty question strings")
            if not raw_ch or not isinstance(raw_ch, (list, tuple)) or len(raw_ch) < 2:
                raise ValueError("choices must be a sequence of at least two non-empty strings")
            if any(not isinstance(c, str) or not c.strip() for c in raw_ch):
                raise ValueError("each choice must be a non-empty string")
            normalized.append({"key": f"q_{idx}", "question": q_text, "choices": [str(c) for c in raw_ch]})
        if not normalized:
            return []
        question_map = {
            item["key"]: {
                "type": "choice",
                "instructions": item["question"],
                "criteria": {c: None for c in item["choices"]},
            }
            for item in normalized
        }
        try:
            if kwargs.get("http_post") is None and os.environ.get("MOCK_LLM") == "1":
                raise ConnectionError("MOCK_LLM=1 without http_post")
            res = system_one(
                state=state,
                questions=question_map,
                model=kwargs.get("model"),
                endpoint=kwargs.get("endpoint"),
                timeout_s=float(kwargs.get("timeout_s", 15.0)),
                http_post=kwargs.get("http_post"),
            )
            out_batch: List[Dict[str, Any]] = []
            for item in normalized:
                parsed = _extract_safe_choice_result(res["answers"].get(item["key"]), item["choices"])
                if parsed is not None:
                    out_batch.append({
                        "question": item["question"],
                        **parsed,
                        "latency_ms": res["latency_ms"],
                        "mode": "systemone",
                    })
                else:
                    det = evaluate_deterministic_decision(state, item["question"], item["choices"])
                    out_batch.append({
                        "question": item["question"],
                        **det,
                        "latency_ms": res["latency_ms"],
                        "mode": "deterministic_fallback",
                    })
            return out_batch
        except Exception:
            return [
                {
                    "question": item["question"],
                    **evaluate_deterministic_decision(state, item["question"], item["choices"]),
                    "latency_ms": 0.0,
                    "mode": "deterministic_fallback",
                }
                for item in normalized
            ]

    results: List[Dict[str, Any]] = []
    for q in questions:
        if isinstance(q, str):
            res = decide(state=state, question=q, **kwargs)
            results.append({"question": q, **res})
        elif isinstance(q, dict):
            q_text = q["question"]
            q_choices = q.get("choices") or kwargs.get("choices", ("YES", "NO"))
            call_kwargs = {k: v for k, v in kwargs.items() if k != "choices"}
            res = decide(state=state, question=q_text, choices=q_choices, **call_kwargs)
            results.append({"question": q_text, **res})
    return results


class System1Decider:
    """
    Stateful System 1 decider with bounded SHA-256 LRU caching for O(1) sub-millisecond repeat checks.
    """

    def __init__(self, max_cache_size: int = 256, **default_kwargs: Any) -> None:
        self.max_cache_size = max(0, int(max_cache_size)) if isinstance(max_cache_size, int) else 256
        self.default_kwargs = default_kwargs
        self._cache: OrderedDict[str, Dict[str, Any]] = OrderedDict()

    def _is_effective_fallback(self, merged: Dict[str, Any]) -> bool:
        raw_fallback = bool(merged.get("fallback", False))
        mock_llm_active = bool(merged.get("http_post") is None and os.environ.get("MOCK_LLM") == "1")
        return bool(
            raw_fallback
            or os.environ.get("MOCK_LLM_FORCE_DETERMINISTIC") == "1"
            or (merged.get("http_post") is None and os.environ.get("CI") == "true")
            or mock_llm_active
        )

    def _make_key(self, state: Any, question: str, choices: Sequence[str], merged: Dict[str, Any]) -> str:
        raw_provider = merged.get("provider")
        raw_endpoint = merged.get("endpoint")
        use_system_one = (
            str(raw_provider or "").lower() == "systemone"
            or str(raw_endpoint or "").strip().rstrip("/").endswith("/v1/systemone")
        )
        if use_system_one:
            resolved_provider = "systemone"
            resolved_endpoint = _normalize_system_one_url(raw_endpoint or os.environ.get("SYSTEM_ONE_URL"))
            resolved_model = merged.get("model") or os.environ.get("SYSTEM_ONE_MODEL")
        else:
            resolved_provider = str(raw_provider or "").lower() or None
            resolved_endpoint = raw_endpoint or os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
            resolved_model = merged.get("model") or os.environ.get("OLLAMA_FAST_MODEL", "qwen2.5-coder:7b")
        raw_fallback = bool(merged.get("fallback", False))
        mock_llm_active = bool(merged.get("http_post") is None and os.environ.get("MOCK_LLM") == "1")
        effective_fallback = self._is_effective_fallback(merged)
        raw = _safe_serialize_state(
            {
                "state": state,
                "question": question,
                "choices": list(choices),
                "provider": resolved_provider,
                "model": resolved_model,
                "endpoint": resolved_endpoint,
                "fallback": raw_fallback,
                "mock_llm": mock_llm_active,
                "effective_fallback": effective_fallback,
            },
            {},
        )
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def decide(
        self,
        state: Union[str, Dict[str, Any], None],
        question: str,
        choices: Optional[Sequence[str]] = None,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        merged = {**self.default_kwargs, **kwargs}
        default_choices = merged.pop("choices", ("YES", "NO"))
        resolved_choices = default_choices if choices is None else choices
        effective_fallback = self._is_effective_fallback(merged)
        key = self._make_key(state, question, resolved_choices, merged)
        if self.max_cache_size > 0 and key in self._cache:
            self._cache.move_to_end(key)
            hit = copy.deepcopy(self._cache[key])
            hit["cached"] = True
            hit["latency_ms"] = 0.0
            return hit

        res = decide(state=state, question=question, choices=resolved_choices, **merged)
        is_transient_fallback = res.get("mode") == "deterministic_fallback" and not effective_fallback
        if self.max_cache_size > 0 and not is_transient_fallback:
            if key in self._cache:
                self._cache.pop(key, None)
            elif len(self._cache) >= self.max_cache_size:
                self._cache.popitem(last=False)
            self._cache[key] = copy.deepcopy(res)
        out = copy.deepcopy(res)
        out["cached"] = False
        return out

    def decide_batch(
        self,
        state: Union[str, Dict[str, Any], None],
        questions: Sequence[Union[str, Dict[str, Any]]],
        **kwargs: Any,
    ) -> List[Dict[str, Any]]:
        if not questions:
            return []
        out: List[Dict[str, Any]] = []
        for q in questions:
            if isinstance(q, str):
                res = self.decide(state=state, question=q, **kwargs)
                out.append({"question": q, **res})
            elif isinstance(q, dict):
                q_text = str(q.get("question") or "")
                q_choices = kwargs.get("choices") if q.get("choices") is None else q.get("choices")
                call_kwargs = {k: v for k, v in kwargs.items() if k != "choices"}
                res = self.decide(state=state, question=q_text, choices=q_choices, **call_kwargs)
                out.append({"question": q_text, **res})
        return out

    def clear_cache(self) -> None:
        self._cache.clear()
