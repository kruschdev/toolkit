/**
 * @module @krusch/toolkit/decide
 * Sovereign System 1 Decision Primitive (Native `/v1/systemone` + Single-Token Logit/Logprob Router).
 *
 * Implements non-autoregressive, zero-CoT classification ("State + Typed Questions -> Probabilities")
 * over local `llama.cpp` `/v1/systemone` decision models (`vllm-d3`, `vllm-d3-flash`, `clef`) or
 * OpenAI-compatible 1-token `top_logprobs` endpoints, with sub-millisecond deterministic fallback
 * for air-gapped CI environments.
 */

import crypto from 'node:crypto';
import { envOr } from './config.js';

function normalizeSystemOneUrl(rawUrl) {
    const first = String(rawUrl || '').split(',').map(s => s.trim()).find(Boolean) || 'http://127.0.0.1:18080';
    const base = first.replace(/\/+$/, '').replace(/\/v1\/chat\/completions$/, '') || 'http://127.0.0.1:18080';
    return base.endsWith('/v1/systemone') ? base : `${base}/v1/systemone`;
}

function safeSerializeState(value, fallbackEmpty = {}) {
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value ?? fallbackEmpty, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    } catch {
        return String(value ?? '');
    }
}

function toFiniteProb(val, fallback = 0) {
    if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
    return Math.max(0, Math.min(1, val));
}

function extractSafeChoiceResult(ans, allowedChoices) {
    if (
        !ans ||
        typeof ans !== 'object' ||
        typeof ans.choice !== 'string' ||
        !allowedChoices.includes(ans.choice) ||
        !ans.probabilities ||
        typeof ans.probabilities !== 'object' ||
        Array.isArray(ans.probabilities)
    ) {
        return null;
    }
    const hasRawChosenProb =
        Object.hasOwn(ans.probabilities, ans.choice) &&
        typeof ans.probabilities[ans.choice] === 'number' &&
        Number.isFinite(ans.probabilities[ans.choice]);
    const probabilities = Object.fromEntries(
        allowedChoices.map((c) => {
            const raw = Object.hasOwn(ans.probabilities, c) ? ans.probabilities[c] : 0;
            return [c, Number(toFiniteProb(raw, 0).toFixed(4))];
        })
    );
    const chosenProb = hasRawChosenProb
        ? probabilities[ans.choice]
        : toFiniteProb(ans.confidence, 0);
    return {
        choice: ans.choice,
        confidence: Number(chosenProb.toFixed(4)),
        probabilities
    };
}

function detectImageMimeType(bytes) {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
        return 'image/png';
    }
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return 'image/jpeg';
    }
    if (
        bytes.length >= 12 &&
        bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
        return 'image/webp';
    }
    return 'image/png';
}

/**
 * Normalize an image input (data URL string, raw base64 string, Buffer/Uint8Array, or `{ data, mimeType }`)
 * into a `data:image/<ext>;base64,...` URI accepted by `/v1/systemone`.
 *
 * @param {string|Uint8Array|{ data: string|Uint8Array, mimeType?: string }} item
 * @returns {string}
 */
function extractSafeMultimodalChoice(ans, criteria) {
    const allowedChoices = Array.isArray(criteria)
        ? criteria.map(String)
        : (criteria && typeof criteria === 'object' ? Object.keys(criteria) : []);
    const rawChoice = typeof ans?.choice === 'string' && allowedChoices.includes(ans.choice)
        ? ans.choice
        : null;
    const rawProbs = ans?.probabilities && typeof ans.probabilities === 'object' && !Array.isArray(ans.probabilities)
        ? ans.probabilities
        : {};
    const probabilities = {};
    for (const key of allowedChoices) {
        if (Object.hasOwn(rawProbs, key) && typeof rawProbs[key] === 'number' && Number.isFinite(rawProbs[key])) {
            probabilities[key] = toFiniteProb(rawProbs[key], 0);
        }
    }
    const rawConf = rawChoice !== null && Object.hasOwn(probabilities, rawChoice)
        ? probabilities[rawChoice]
        : (rawChoice !== null ? ans?.confidence : 0);
    return {
        choice: rawChoice,
        probabilities,
        confidence: rawChoice !== null ? toFiniteProb(rawConf, 0) : 0
    };
}

function detectImageMimeTypeFromBase64(b64) {
    try {
        const prefix = b64.slice(0, 16);
        const bytes = Buffer.from(prefix, 'base64');
        if (bytes.length > 0) {
            return detectImageMimeType(bytes);
        }
    } catch {
        // Fall through to default
    }
    return 'image/png';
}

function omitUndefined(obj) {
    const out = {};
    if (!obj || typeof obj !== 'object') return out;
    for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined) out[k] = v;
    }
    return out;
}

function cloneDecisionResult(res) {
    if (!res || typeof res !== 'object') return res;
    return {
        ...res,
        ...(res.probabilities && typeof res.probabilities === 'object' && !Array.isArray(res.probabilities)
            ? { probabilities: { ...res.probabilities } }
            : {})
    };
}

export function toSystemOneImageDataUrl(item) {
    if (typeof item === 'string') {
        const trimmed = item.trim();
        if (!trimmed) throw new Error('Image string must not be empty');
        if (trimmed.startsWith('data:image/')) return trimmed;
        return `data:${detectImageMimeTypeFromBase64(trimmed)};base64,${trimmed}`;
    }
    if (item instanceof Uint8Array || Buffer.isBuffer(item)) {
        if (item.byteLength === 0) throw new Error('Image buffer must not be empty');
        const mime = detectImageMimeType(item);
        return `data:${mime};base64,${Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString('base64')}`;
    }
    if (item && typeof item === 'object' && item.data !== undefined) {
        const mime = typeof item.mimeType === 'string' && item.mimeType.startsWith('image/') ? item.mimeType : null;
        if (typeof item.data === 'string') {
            const trimmed = item.data.trim();
            if (!trimmed) throw new Error('Image string must not be empty');
            if (trimmed.startsWith('data:image/')) return trimmed;
            return `data:${mime || detectImageMimeTypeFromBase64(trimmed)};base64,${trimmed}`;
        }
        if (item.data instanceof Uint8Array || Buffer.isBuffer(item.data)) {
            if (item.data.byteLength === 0) throw new Error('Image buffer must not be empty');
            const resolvedMime = mime || detectImageMimeType(item.data);
            return `data:${resolvedMime};base64,${Buffer.from(item.data.buffer, item.data.byteOffset, item.data.byteLength).toString('base64')}`;
        }
    }
    throw new Error('Unsupported image input for systemOne(); expected data URL, base64 string, or Uint8Array/Buffer');
}

/**
 * Execute a native Jev / System One request (`POST /v1/systemone`) over a single shared state
 * (plus optional multimodal `images` / `videos`) and one or more typed questions (`choice`, `noul`, `score`)
 * in one prefill-only forward pass.
 *
 * @param {object} params
 * @param {string|object} params.state - Context or structured state payload
 * @param {Record<string, { type: 'choice'|'noul'|'score', instructions?: string, criteria?: Record<string, string|null>|string[] }>} params.questions
 * @param {Array<string|Uint8Array|{ data: string|Uint8Array, mimeType?: string }>} [params.images] - Optional image inputs
 * @param {string[]} [params.videos] - Optional base64 video data URLs
 * @param {string} [params.model] - Model alias/name (defaults to SYSTEM_ONE_MODEL or vllm-d3:q4_k_m)
 * @param {string} [params.endpoint] - Base URL or `/v1/systemone` URL (defaults to SYSTEM_ONE_URL or http://127.0.0.1:18080)
 * @param {number} [params.timeoutMs=30000] - Request timeout in milliseconds
 * @param {Function} [params.fetchImpl] - Optional custom fetch implementation for testing
 * @returns {Promise<{ ok: true, model: string, answers: Record<string, any>, usage: { input_tokens: number, output_tokens: number }, latencyMs: number, mode: 'systemone' }>}
 */
export async function systemOne({
    state,
    questions,
    images,
    videos,
    model = envOr('SYSTEM_ONE_MODEL', null, 'vllm-d3:q4_k_m'),
    endpoint = envOr('SYSTEM_ONE_URL', null, 'http://127.0.0.1:18080'),
    timeoutMs = 30_000,
    fetchImpl = globalThis.fetch
} = {}) {
    const t0 = performance.now();
    if (!questions || typeof questions !== 'object' || Array.isArray(questions) || Object.keys(questions).length === 0) {
        throw new Error('systemOne() requires a non-empty questions map');
    }
    if (typeof fetchImpl !== 'function') {
        throw new Error('systemOne() requires a fetch implementation');
    }

    const normalizedImages = Array.isArray(images) && images.length > 0
        ? images.map(toSystemOneImageDataUrl)
        : null;
    const normalizedVideos = Array.isArray(videos) && videos.length > 0
        ? videos.map((v) => String(v).trim()).filter(Boolean)
        : null;

    const statePayload = safeSerializeState(state, {});
    const url = normalizeSystemOneUrl(endpoint);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const res = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                ...(model ? { model } : {}),
                state: statePayload,
                ...(normalizedImages ? { images: normalizedImages } : {}),
                ...(normalizedVideos ? { videos: normalizedVideos } : {}),
                questions
            }),
            signal: controller.signal
        });
        if (!res.ok) {
            const errText = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
            throw new Error(`System One HTTP ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`);
        }
        const data = await res.json();
        if (!data || typeof data.answers !== 'object' || data.answers === null || Array.isArray(data.answers)) {
            throw new Error('System One response missing required "answers" object');
        }
        return {
            ok: true,
            model: String(data.model || model || ''),
            answers: data.answers,
            usage: {
                input_tokens: Number(data.usage?.input_tokens ?? 0),
                output_tokens: Number(data.usage?.output_tokens ?? 0)
            },
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            mode: 'systemone'
        };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Classify an architectural blueprint sheet, CAD elevation/plan drawing, or 3D house render
 * in a single zero-CoT `/v1/systemone` multimodal pass (`output_tokens: 0`).
 *
 * Simultaneously resolves view/angle type, cardinal/elevation angle, trade discipline,
 * scan rotation (`0°/90°/180°/270°`), 2D-vs-3D modality, and visual defect/clipping risk.
 *
 * @param {object} params
 * @param {string|Uint8Array|{ data: string|Uint8Array, mimeType?: string }} params.image - Blueprint/render image
 * @param {string} [params.state] - Optional sheet metadata / title-block hint
 * @param {string} [params.model] - System One multimodal model (defaults to SYSTEM_ONE_MODEL or vllm-d3:q4_k_m)
 * @param {string} [params.endpoint] - System One endpoint (defaults to SYSTEM_ONE_URL or http://127.0.0.1:18080)
 * @param {number} [params.timeoutMs=45000]
 * @param {Function} [params.fetchImpl]
 */
export async function classifyArchitecturalSheet({
    image,
    state = 'Inspect this architectural sheet, blueprint page, or 3D building render.',
    model = envOr('SYSTEM_ONE_MODEL', null, 'vllm-d3:q4_k_m'),
    endpoint = envOr('SYSTEM_ONE_URL', null, 'http://127.0.0.1:18080'),
    timeoutMs = 120_000,
    fetchImpl = globalThis.fetch
} = {}) {
    if (!image) {
        throw new Error('classifyArchitecturalSheet() requires an image');
    }
    const questions = {
        view_type: {
            type: 'choice',
            instructions: 'What primary architectural view or projection does this image show?',
            criteria: {
                floor_plan: '2D top-down orthographic floor plan showing rooms, walls, doors, and dimensions',
                exterior_elevation: '2D flat orthographic exterior building elevation views (Front/Rear/Left/Right or North/South/East/West)',
                cross_section: '2D vertical building cross-section cut showing floor levels, roof framing, and wall heights',
                roof_plan: '2D top-down roof plan showing ridges, valleys, hips, and roof pitch slopes',
                site_plan: '2D site/lot plan showing property lines, setbacks, grading, driveway, or landscaping',
                isometric_3d_render: '3D perspective, isometric, or cutaway shaded architectural model render',
                detail_or_callout: 'Enlarged construction assembly detail (foundation footing, stair section, flashing, framing joint)',
                schedule_or_cover: 'Cover sheet, general code notes, legend, or tabular door/window/finish schedule'
            }
        },
        elevation_angle: {
            type: 'choice',
            instructions: 'If this image shows exterior elevation(s) or a 3D exterior view, which facade angle is depicted?',
            criteria: {
                north_or_front: 'Single front or North facade view (main entry / street-facing)',
                south_or_rear: 'Single rear or South backyard facade view',
                east_or_right: 'Single right-side or East facade view',
                west_or_left: 'Single left-side or West facade view',
                multi_elevation_sheet: 'Sheet containing multiple stacked or side-by-side elevation angles (e.g. North, South, East, West)',
                oblique_3d_corner: '3D oblique corner/isometric angle showing two facades and roof simultaneously',
                not_an_elevation: 'Top-down plan, interior section, schedule, or cover sheet with no exterior facade view'
            }
        },
        discipline: {
            type: 'choice',
            instructions: 'Which AEC trade discipline does this drawing or render primarily belong to?',
            criteria: {
                architectural: 'Architectural layout, elevations, sections, renderings, or door/window schedules (A-sheets)',
                structural: 'Foundation slab/footings, framing plans, beams, shear walls, or structural details (S-sheets)',
                electrical: 'Lighting, receptacles, circuits, panel schedules, or conduit routing (E-sheets)',
                plumbing: 'Supply/DWV piping, fixtures, water heater, or riser diagrams (P-sheets)',
                mechanical_hvac: 'HVAC ductwork, equipment, vents, or thermal zones (M-sheets)',
                civil_site: 'Grading, storm drainage, utilities, or site survey (C-sheets)'
            }
        },
        orientation: {
            type: 'choice',
            instructions: 'How is the image oriented relative to normal upright reading position?',
            criteria: {
                upright_0: 'Upright and readable without rotation (0 degrees)',
                rotated_90_cw: 'Sideways, rotated 90 degrees clockwise',
                upside_down_180: 'Upside down (180 degrees)',
                rotated_270_cw: 'Sideways, rotated 90 degrees counter-clockwise (270 degrees clockwise)'
            }
        },
        is_2d_blueprint: {
            type: 'noul',
            instructions: 'Is this a flat 2D orthographic CAD/blueprint line drawing rather than a 3D shaded render or photograph?'
        },
        has_visual_defect: {
            type: 'noul',
            instructions: 'Are there obvious visual defects such as severe geometry clipping, floating building parts, corrupted/illegible scan lines, or missing roof/walls?'
        }
    };
    const res = await systemOne({
        state,
        images: [image],
        model,
        endpoint,
        timeoutMs,
        fetchImpl,
        questions
    });

    const a = res.answers;
    const view = extractSafeMultimodalChoice(a.view_type, questions.view_type.criteria);
    const elevation = extractSafeMultimodalChoice(a.elevation_angle, questions.elevation_angle.criteria);
    const discipline = extractSafeMultimodalChoice(a.discipline, questions.discipline.criteria);
    const orientation = extractSafeMultimodalChoice(a.orientation, questions.orientation.criteria);
    return {
        ok: true,
        model: res.model,
        viewType: view.choice,
        viewProbabilities: view.probabilities,
        viewConfidence: view.confidence,
        elevationAngle: elevation.choice,
        elevationProbabilities: elevation.probabilities,
        discipline: discipline.choice,
        disciplineProbabilities: discipline.probabilities,
        orientation: orientation.choice,
        is2dBlueprintProb: toFiniteProb(a.is_2d_blueprint?.noul, 0),
        hasVisualDefectProb: toFiniteProb(a.has_visual_defect?.noul, 0),
        answers: res.answers,
        usage: res.usage,
        latencyMs: res.latencyMs,
        mode: 'systemone'
    };
}

/**
 * Classify a construction jobsite photo or room capture in a single zero-CoT `/v1/systemone`
 * multimodal pass (`output_tokens: 0`).
 *
 * Simultaneously resolves primary trade, construction phase, capture quality, blur/unusable risk,
 * code/safety hazard probability, and exposed MEP rough-in visibility.
 *
 * @param {object} params
 * @param {string|Uint8Array|{ data: string|Uint8Array, mimeType?: string }} params.image
 * @param {string} [params.state]
 * @param {string} [params.model]
 * @param {string} [params.endpoint]
 * @param {number} [params.timeoutMs=120000]
 * @param {Function} [params.fetchImpl]
 */
export async function classifyJobsitePhoto({
    image,
    state = 'Inspect this construction jobsite photograph or room capture.',
    model = envOr('SYSTEM_ONE_MODEL', null, 'vllm-d3:q4_k_m'),
    endpoint = envOr('SYSTEM_ONE_URL', null, 'http://127.0.0.1:18080'),
    timeoutMs = 120_000,
    fetchImpl = globalThis.fetch
} = {}) {
    if (!image) {
        throw new Error('classifyJobsitePhoto() requires an image');
    }
    const questions = {
        trade: {
            type: 'choice',
            instructions: 'Which primary construction trade does this jobsite photo depict?',
            criteria: {
                electrical: 'Electrical panels, wiring, conduit, junction boxes, lighting rough-in, or receptacles',
                plumbing: 'Supply/DWV drain pipes, valves, manifolds, water heaters, tubs, or plumbing rough-in',
                framing_structural: 'Wood/steel wall studs, joists, rafters, trusses, beams, sheathing, or foundation rebar/concrete',
                hvac_mechanical: 'Ductwork, air handlers, furnaces, heat pumps, condensers, vents, or refrigerant lines',
                drywall_finishes: 'Drywall hanging/taping, paint, tile, cabinetry, flooring, trim, or interior finish carpentry',
                exterior_site: 'Roofing, siding, windows/doors exterior envelope, grading, trenching, or hardscape',
                general: 'General room overview, material staging, or multi-trade jobsite condition'
            }
        },
        phase: {
            type: 'choice',
            instructions: 'Which construction phase is shown in this photo?',
            criteria: {
                pre_construction: 'Existing condition prior to demolition, or active demolition/site clearing',
                foundation_slab: 'Excavation, footings, rebar, under-slab plumbing, or concrete slab pour',
                rough_in: 'Open wall/ceiling framing with exposed rough-in electrical, plumbing, or HVAC',
                insulation_drywall: 'Installed batt/spray-foam insulation, vapor barrier, or unfinished drywall boarding/mudding',
                trim_finishes: 'Painted walls, finished flooring, fixtures, trim, cabinets, or final punch-list state'
            }
        },
        capture_quality: {
            type: 'choice',
            instructions: 'Evaluate the visual clarity and framing quality of this capture.',
            criteria: {
                usable_sharp: 'Sharp, adequately lit, and clearly framed for inspection or estimating',
                motion_blur: 'Severely blurred due to camera shake or motion',
                underexposed_or_glare: 'Too dark, blown-out flash glare, or illegible contrast',
                occluded_or_too_close: 'Blocked by fingers/obstacles or extreme close-up lacking spatial context'
            }
        },
        is_blurry_or_unusable: {
            type: 'noul',
            instructions: 'Is this photo too blurry, dark, glared, or occluded to reliably inspect construction work?'
        },
        has_code_or_safety_hazard: {
            type: 'noul',
            instructions: 'Are there visible safety or building-code hazards (e.g., unguarded openings, exposed live wires, missing nail plates, over-notched joists, water intrusion, or improper support)?'
        },
        shows_exposed_mep: {
            type: 'noul',
            instructions: 'Are exposed behind-the-wall MEP utilities (pipes, wires, conduits, or ducts) directly visible inside open framing cavities?'
        }
    };
    const res = await systemOne({
        state,
        images: [image],
        model,
        endpoint,
        timeoutMs,
        fetchImpl,
        questions
    });

    const a = res.answers;
    const trade = extractSafeMultimodalChoice(a.trade, questions.trade.criteria);
    const phase = extractSafeMultimodalChoice(a.phase, questions.phase.criteria);
    const quality = extractSafeMultimodalChoice(a.capture_quality, questions.capture_quality.criteria);

    return {
        ok: true,
        model: res.model,
        trade: trade.choice,
        tradeProbabilities: trade.probabilities,
        tradeConfidence: trade.confidence,
        phase: phase.choice,
        phaseProbabilities: phase.probabilities,
        captureQuality: quality.choice,
        captureQualityProbabilities: quality.probabilities,
        isBlurryOrUnusableProb: toFiniteProb(a.is_blurry_or_unusable?.noul, 0),
        hasSafetyOrCodeHazardProb: toFiniteProb(a.has_code_or_safety_hazard?.noul, 0),
        showsExposedMepProb: toFiniteProb(a.shows_exposed_mep?.noul, 0),
        answers: res.answers,
        usage: res.usage,
        latencyMs: res.latencyMs,
        mode: 'systemone'
    };
}

/**
 * Classify a cropped region or callout from an architectural/engineering blueprint sheet
 * in a single zero-CoT `/v1/systemone` multimodal pass (`output_tokens: 0`).
 *
 * @param {object} params
 * @param {string|Uint8Array|{ data: string|Uint8Array, mimeType?: string }} params.image
 * @param {string} [params.state]
 * @param {string} [params.model]
 * @param {string} [params.endpoint]
 * @param {number} [params.timeoutMs=120000]
 * @param {Function} [params.fetchImpl]
 */
export async function classifyBlueprintCrop({
    image,
    state = 'Inspect this cropped region or callout extracted from an architectural or engineering drawing sheet.',
    model = envOr('SYSTEM_ONE_MODEL', null, 'vllm-d3:q4_k_m'),
    endpoint = envOr('SYSTEM_ONE_URL', null, 'http://127.0.0.1:18080'),
    timeoutMs = 120_000,
    fetchImpl = globalThis.fetch
} = {}) {
    if (!image) {
        throw new Error('classifyBlueprintCrop() requires an image');
    }
    const questions = {
        crop_kind: {
            type: 'choice',
            instructions: 'What type of architectural drawing region or callout is shown in this crop?',
            criteria: {
                detail_callout: 'Enlarged construction assembly detail, section detail, footing/framing/flashing callout',
                schedule_table: 'Tabular door, window, finish, fixture, panel, or structural schedule grid',
                title_block: 'Sheet title block containing project name, architect stamp, revision dates, and sheet number (e.g. A1.01)',
                north_arrow_or_scale: 'Graphic scale bar, architectural scale notation (e.g. 1/4" = 1\'-0"), or North arrow symbol',
                room_plan_region: 'Cropped 2D floor-plan room/zone layout showing walls, door swings, fixtures, and room labels',
                elevation_facade_region: 'Cropped 2D exterior or interior elevation view showing facade materials, windows, or cabinetry',
                general_notes: 'Text-heavy code compliance notes, abbreviations legend, or specification paragraphs'
            }
        },
        orientation: {
            type: 'choice',
            instructions: 'How is this crop oriented relative to normal upright reading position?',
            criteria: {
                upright_0: 'Upright and readable without rotation (0 degrees)',
                rotated_90_cw: 'Sideways, rotated 90 degrees clockwise',
                upside_down_180: 'Upside down (180 degrees)',
                rotated_270_cw: 'Sideways, rotated 90 degrees counter-clockwise (270 degrees clockwise)'
            }
        },
        has_scale_bar_or_text: {
            type: 'noul',
            instructions: 'Does this crop contain an explicit graphic scale bar or printed architectural scale ratio (such as 1/4" = 1\'-0" or 1:50)?'
        },
        has_dimension_strings: {
            type: 'noul',
            instructions: 'Does this crop contain explicit numeric architectural dimension callouts or tick-marked dimension lines?'
        }
    };
    const res = await systemOne({
        state,
        images: [image],
        model,
        endpoint,
        timeoutMs,
        fetchImpl,
        questions
    });

    const a = res.answers;
    const crop = extractSafeMultimodalChoice(a.crop_kind, questions.crop_kind.criteria);
    const orientation = extractSafeMultimodalChoice(a.orientation, questions.orientation.criteria);

    return {
        ok: true,
        model: res.model,
        cropKind: crop.choice,
        cropProbabilities: crop.probabilities,
        cropConfidence: crop.confidence,
        orientation: orientation.choice,
        hasScaleBarOrTextProb: toFiniteProb(a.has_scale_bar_or_text?.noul, 0),
        hasDimensionStringsProb: toFiniteProb(a.has_dimension_strings?.noul, 0),
        answers: res.answers,
        usage: res.usage,
        latencyMs: res.latencyMs,
        mode: 'systemone'
    };
}

/**
 * Numerically stable softmax over log-probabilities for a fixed set of choices.
 * Matches raw tokens (e.g., " yes", "Yes", "1", "A") to canonical choice labels by normalized prefix.
 *
 * @param {Array<{token: string, logprob: number}>} topLogprobs - Raw top token logprobs from vLLM/Ollama
 * @param {string[]} choices - Canonical choice labels (e.g., ['YES', 'NO'])
 * @returns {{ choice: string, confidence: number, probabilities: Record<string, number>, matchedLogprobs: boolean }}
 */
export function calibrateChoiceLogprobs(topLogprobs = [], choices = ['YES', 'NO']) {
    const validChoices = Array.isArray(choices) && choices.length >= 2 ? choices.map(String) : ['YES', 'NO'];
    const logprobMap = new Map();

    if (Array.isArray(topLogprobs)) {
        const normChoices = validChoices.map(raw => ({
            raw,
            norm: raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '')
        }));
        for (const entry of topLogprobs) {
            if (!entry || typeof entry.token !== 'string' || typeof entry.logprob !== 'number' || !Number.isFinite(entry.logprob)) continue;
            const cleanToken = entry.token.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
            if (!cleanToken) continue;

            const exact = normChoices.filter(({ norm }) => norm.length > 0 && cleanToken === norm);
            const superMatches = normChoices.filter(({ norm }) => norm.length > 0 && cleanToken.startsWith(norm));
            let targets = exact;
            if (targets.length === 0 && superMatches.length > 0) {
                const maxLen = Math.max(...superMatches.map(({ norm }) => norm.length));
                targets = superMatches.filter(({ norm }) => norm.length === maxLen);
            } else if (targets.length === 0) {
                targets = normChoices.filter(({ norm }) => norm.length > 0 && norm.startsWith(cleanToken));
            }

            for (const { raw: c } of targets) {
                const prev = logprobMap.get(c);
                if (prev === undefined) {
                    logprobMap.set(c, entry.logprob);
                } else {
                    // Log-sum-exp to marginalize over casing/whitespace token variants ("YES", "Yes", " YES")
                    const m = Math.max(prev, entry.logprob);
                    logprobMap.set(c, m + Math.log(Math.exp(prev - m) + Math.exp(entry.logprob - m)));
                }
            }
        }
    }

    if (logprobMap.size === 0) {
        const uniform = Number((1 / validChoices.length).toFixed(4));
        const probabilities = Object.fromEntries(validChoices.map(c => [c, uniform]));
        return {
            choice: validChoices[0],
            confidence: 0,
            probabilities,
            margin: 0,
            rawLogprobs: {},
            matchedLogprobs: false
        };
    }

    // Assign floor logprob (-12.0) to any unmatched choice so softmax remains well-defined
    const rawLogits = validChoices.map(c => logprobMap.has(c) ? logprobMap.get(c) : -12.0);
    const maxLogit = Math.max(...rawLogits);
    const exps = rawLogits.map(l => Math.exp(l - maxLogit));
    const sumExp = exps.reduce((a, b) => a + b, 0) || 1;

    const probabilities = {};
    let bestIdx = 0;
    let bestProb = -1;

    for (let i = 0; i < validChoices.length; i++) {
        const p = exps[i] / sumExp;
        probabilities[validChoices[i]] = Number(p.toFixed(4));
        if (p > bestProb) {
            bestProb = p;
            bestIdx = i;
        }
    }

    const sortedProbs = validChoices.map(c => probabilities[c]).sort((a, b) => b - a);
    const margin = Number(Math.max(0, (sortedProbs[0] ?? 0) - (sortedProbs[1] ?? 0)).toFixed(4));
    const rawLogprobs = Object.fromEntries(logprobMap.entries());

    return {
        choice: validChoices[bestIdx],
        confidence: Number(bestProb.toFixed(4)),
        probabilities,
        margin,
        rawLogprobs,
        matchedLogprobs: true
    };
}

/**
 * Deterministic sub-millisecond lexical/rule fallback when LLM is offline or CI=true / MOCK_LLM=1.
 *
 * @param {string|object} state
 * @param {string} question
 * @param {string[]} choices
 * @returns {{ choice: string, confidence: number, probabilities: Record<string, number> }}
 */
export function evaluateDeterministicDecision(state, question, choices = ['YES', 'NO']) {
    const validChoices = Array.isArray(choices) && choices.length >= 2 ? choices.map(String) : ['YES', 'NO'];
    const stateStr = safeSerializeState(state, {});
    const combined = `${stateStr}\n${question || ''}`.toLowerCase();

    // Score each choice by lexical token overlap with state + question
    const scores = validChoices.map((choice) => {
        const lowerChoice = choice.toLowerCase();
        if (lowerChoice === 'yes' || lowerChoice === 'true') {
            const qTokens = String(question || '')
                .toLowerCase()
                .replace(/[^a-z0-9\s]/g, ' ')
                .split(/\s+/)
                .filter(t => t.length > 3 && !['does', 'this', 'that', 'with', 'from', 'have', 'what', 'when', 'where', 'should'].includes(t));
            if (qTokens.length === 0) return 0.5;
            const lowerState = stateStr.toLowerCase();
            const hits = qTokens.filter(t => lowerState.includes(t)).length;
            const hasNegation = /\b(not|never|prohibited|void|invalid|missing|false)\b/.test(lowerState) &&
                !/\b(not|never|prohibited|void|invalid)\b/.test(String(question || '').toLowerCase());
            const ratio = hits / qTokens.length;
            return hasNegation ? Math.max(0.1, ratio - 0.45) : ratio;
        }
        if (lowerChoice === 'no' || lowerChoice === 'false') {
            return 0.45;
        }
        const tokens = lowerChoice.split(/[^a-z0-9]+/).filter(Boolean);
        let matchScore = 0.1;
        for (const t of tokens) {
            if (t.length >= 2 && combined.includes(t)) matchScore += 0.6;
        }
        return matchScore;
    });

    const maxScore = Math.max(...scores);
    const exps = scores.map(s => Math.exp((s - maxScore) * 3.0));
    const sumExp = exps.reduce((a, b) => a + b, 0) || 1;
    const probabilities = {};
    let bestIdx = 0;
    let bestProb = -1;
    for (let i = 0; i < validChoices.length; i++) {
        const p = exps[i] / sumExp;
        probabilities[validChoices[i]] = Number(p.toFixed(4));
        if (p > bestProb) {
            bestProb = p;
            bestIdx = i;
        }
    }

    return {
        choice: validChoices[bestIdx],
        confidence: Number(bestProb.toFixed(4)),
        probabilities
    };
}

/**
 * Executes a single-token System 1 decision against an OpenAI-compatible vLLM or Ollama endpoint.
 *
 * @param {object} params
 * @param {string|object} params.state - Context or structured state object
 * @param {string} params.question - Decision question to evaluate
 * @param {string[]} [params.choices=['YES', 'NO']] - Allowed single-token / label choices
 * @param {string} [params.model] - Target model (defaults to OLLAMA_FAST_MODEL or qwen2.5-coder:7b)
 * @param {string} [params.endpoint] - Base URL (defaults to OLLAMA_URL or http://127.0.0.1:11434)
 * @param {number} [params.timeoutMs=2500] - Request timeout in milliseconds
 * @param {Function} [params.fetchImpl] - Optional custom fetch implementation for testing
 * @returns {Promise<{ choice: string, confidence: number, probabilities: Record<string, number>, latencyMs: number, mode: string }>}
 */
export async function decide({
    state,
    question,
    choices = ['YES', 'NO'],
    provider = null,
    model,
    endpoint,
    timeoutMs = 2500,
    fetchImpl = globalThis.fetch
} = {}) {
    const t0 = performance.now();
    const validChoices = Array.isArray(choices) && choices.length >= 2 ? choices.map(String) : ['YES', 'NO'];

    if (!question || typeof question !== 'string') {
        throw new Error('decide() requires a non-empty question string');
    }

    const hasCustomFetch = typeof fetchImpl === 'function' && fetchImpl !== globalThis.fetch;

    // Fast path for offline CI / mock mode when no explicit mock fetchImpl is provided
    if ((!hasCustomFetch && (process.env.MOCK_LLM === '1' || process.env.CI === 'true')) || !fetchImpl) {
        const det = evaluateDeterministicDecision(state, question, validChoices);
        return {
            ...det,
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            mode: 'deterministic_fallback'
        };
    }

    const useSystemOne =
        String(provider || '').toLowerCase() === 'systemone' ||
        String(endpoint || '').trim().replace(/\/+$/, '').endsWith('/v1/systemone');

    if (useSystemOne) {
        try {
            const criteria = Object.fromEntries(validChoices.map((c) => [c, null]));
            const res = await systemOne({
                state,
                questions: {
                    decision: {
                        type: 'choice',
                        instructions: question,
                        criteria
                    }
                },
                ...(model ? { model } : {}),
                ...(endpoint ? { endpoint } : {}),
                timeoutMs,
                fetchImpl
            });
            const parsed = extractSafeChoiceResult(res.answers?.decision, validChoices);
            if (parsed) {
                return {
                    ...parsed,
                    latencyMs: res.latencyMs,
                    mode: 'systemone'
                };
            }
        } catch {
            // Fall through to deterministic fallback on endpoint failure
        }
        const det = evaluateDeterministicDecision(state, question, validChoices);
        return {
            ...det,
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            mode: 'deterministic_fallback'
        };
    }

    const resolvedModel = model || envOr('OLLAMA_FAST_MODEL', null, 'qwen2.5-coder:7b');
    const resolvedEndpoint = endpoint || envOr('OLLAMA_URL', null, 'http://127.0.0.1:11434');
    const stateText = safeSerializeState(state, {});
    const systemPrompt = `Respond with ONLY one word from the allowed choices: ${validChoices.join(', ')}.`;
    const userPrompt = `Context: ${stateText}\nQuestion: ${question}\nChoices: ${validChoices.join(', ')}\nAnswer:`;

    const firstEndpoint = String(resolvedEndpoint || '').split(',').map(s => s.trim()).find(Boolean) || 'http://127.0.0.1:11434';
    const baseUrl = firstEndpoint.replace(/\/+$/, '') || 'http://127.0.0.1:11434';
    const url = baseUrl.endsWith('/v1/chat/completions')
        ? baseUrl
        : `${baseUrl}/v1/chat/completions`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const res = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: resolvedModel,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userPrompt }
                ],
                max_tokens: 1,
                temperature: 0,
                logprobs: true,
                top_logprobs: Math.min(10, Math.max(5, validChoices.length * 2)),
                keep_alive: -1
            }),
            signal: controller.signal
        });

        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }

        const data = await res.json();
        const firstChoice = data?.choices?.[0];
        const topLogprobs =
            firstChoice?.logprobs?.content?.[0]?.top_logprobs ||
            firstChoice?.logprobs?.top_logprobs?.[0] ||
            null;

        if (Array.isArray(topLogprobs) && topLogprobs.length > 0) {
            const calibrated = calibrateChoiceLogprobs(topLogprobs, validChoices);
            if (calibrated.matchedLogprobs) {
                return {
                    choice: calibrated.choice,
                    confidence: calibrated.confidence,
                    probabilities: calibrated.probabilities,
                    latencyMs: Number((performance.now() - t0).toFixed(2)),
                    mode: 'logprobs'
                };
            }
        }

        // Fallback to matching the emitted single token when endpoint omits logprobs
        const rawText = String(firstChoice?.message?.content || firstChoice?.text || '').trim().toUpperCase();
        const matched = rawText.length > 0
            ? (
                validChoices.find(c => c.trim().length > 0 && rawText === c.trim().toUpperCase()) ||
                [...validChoices]
                    .sort((a, b) => b.trim().length - a.trim().length)
                    .find(c => c.trim().length > 0 && rawText.startsWith(c.trim().toUpperCase()))
            )
            : undefined;
        if (matched) {
            const probabilities = Object.fromEntries(
                validChoices.map(c => [c, c === matched ? 0.9 : Number((0.1 / (validChoices.length - 1)).toFixed(4))])
            );
            return {
                choice: matched,
                confidence: 0.9,
                probabilities,
                latencyMs: Number((performance.now() - t0).toFixed(2)),
                mode: 'token'
            };
        }
    } catch {
        // Fall through to deterministic fallback
    } finally {
        clearTimeout(timer);
    }

    const det = evaluateDeterministicDecision(state, question, validChoices);
    return {
        ...det,
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        mode: 'deterministic_fallback'
    };
}

/**
 * Evaluates a batch of System 1 questions against a shared state concurrently.
 *
 * @param {object} params
 * @param {string|object} params.state - Shared state context
 * @param {Array<string|{question: string, choices?: string[]}>} params.questions - Questions to evaluate
 * @param {object} [params.options] - Shared options forwarded to decide()
 * @returns {Promise<Array<{ question: string, choice: string, confidence: number, probabilities: Record<string, number>, latencyMs: number, mode: string }>>}
 */
export async function decideBatch({ state, questions = [], ...options } = {}) {
    if (!Array.isArray(questions) || questions.length === 0) return [];
    const useSystemOne =
        String(options.provider || '').toLowerCase() === 'systemone' ||
        String(options.endpoint || '').trim().replace(/\/+$/, '').endsWith('/v1/systemone');
    const hasCustomFetch = typeof options.fetchImpl === 'function' && options.fetchImpl !== globalThis.fetch;
    const isOfflineMock = !hasCustomFetch && (process.env.MOCK_LLM === '1' || process.env.CI === 'true');

    if (useSystemOne && !isOfflineMock) {
        const normalized = questions.map((q, idx) => {
            const questionText = typeof q === 'string' ? q : q?.question;
            if (!questionText || typeof questionText !== 'string' || !questionText.trim()) {
                throw new Error('decideBatch() requires non-empty question strings');
            }
            const choices = (q && typeof q === 'object' && Array.isArray(q.choices) && q.choices.length >= 2)
                ? q.choices.map(String)
                : (Array.isArray(options.choices) && options.choices.length >= 2 ? options.choices.map(String) : ['YES', 'NO']);
            return { key: `q_${idx}`, questionText, choices };
        });
        const questionMap = Object.fromEntries(
            normalized.map(({ key, questionText, choices }) => [
                key,
                {
                    type: 'choice',
                    instructions: questionText,
                    criteria: Object.fromEntries(choices.map((c) => [c, null]))
                }
            ])
        );
        try {
            const res = await systemOne({
                state,
                questions: questionMap,
                ...(options.model ? { model: options.model } : {}),
                ...(options.endpoint ? { endpoint: options.endpoint } : {}),
                timeoutMs: options.timeoutMs ?? 15_000,
                fetchImpl: options.fetchImpl
            });
            return normalized.map(({ key, questionText, choices }) => {
                const parsed = extractSafeChoiceResult(res.answers?.[key], choices);
                if (parsed) {
                    return {
                        question: questionText,
                        ...parsed,
                        latencyMs: res.latencyMs,
                        mode: 'systemone'
                    };
                }
                const det = evaluateDeterministicDecision(state, questionText, choices);
                return { question: questionText, ...det, latencyMs: res.latencyMs, mode: 'deterministic_fallback' };
            });
        } catch {
            return normalized.map(({ questionText, choices }) => {
                const det = evaluateDeterministicDecision(state, questionText, choices);
                return { question: questionText, ...det, latencyMs: 0, mode: 'deterministic_fallback' };
            });
        }
    }

    return Promise.all(
        questions.map(async (q) => {
            const questionText = typeof q === 'string' ? q : q?.question;
            const choices = (q && typeof q === 'object' && Array.isArray(q.choices)) ? q.choices : options.choices;
            const res = await decide({ ...options, state, question: questionText, choices });
            return { question: questionText, ...res };
        })
    );
}

/**
 * Creates a stateful System 1 decider with bounded LRU caching for O(1) sub-millisecond repeat checks.
 *
 * @param {object} [defaultConfig]
 * @param {number} [defaultConfig.maxCacheSize=256]
 */
export function createSystem1Decider(defaultConfig = {}) {
    const rawMax = defaultConfig.maxCacheSize ?? 256;
    const maxCacheSize = Number.isInteger(rawMax) && rawMax >= 0 ? rawMax : 256;
    const cache = new Map();

    function resolveEffectiveChoices(rawChoices) {
        if (rawChoices !== undefined) {
            return Array.isArray(rawChoices) && rawChoices.length >= 2
                ? rawChoices.map(String)
                : ['YES', 'NO'];
        }
        return Array.isArray(defaultConfig.choices) && defaultConfig.choices.length >= 2
            ? defaultConfig.choices.map(String)
            : ['YES', 'NO'];
    }

    function makeKey(merged, resolvedChoices) {
        const raw = safeSerializeState({
            state: merged.state,
            question: merged.question,
            choices: resolvedChoices,
            provider: merged.provider || null,
            model: merged.model || null,
            endpoint: merged.endpoint || null
        }, {});
        return crypto.createHash('sha256').update(raw).digest('hex');
    }

    return {
        async decide(params = {}) {
            const effectiveChoices = resolveEffectiveChoices(params.choices);
            const merged = {
                ...omitUndefined(defaultConfig),
                ...omitUndefined(params),
                choices: effectiveChoices
            };
            const key = makeKey(merged, effectiveChoices);
            if (maxCacheSize > 0 && cache.has(key)) {
                const hit = cache.get(key);
                cache.delete(key);
                cache.set(key, hit);
                return { ...cloneDecisionResult(hit), cached: true, latencyMs: 0 };
            }
            const res = await decide(merged);
            if (maxCacheSize > 0) {
                if (cache.has(key)) {
                    cache.delete(key);
                } else if (cache.size >= maxCacheSize) {
                    const oldestKey = cache.keys().next().value;
                    cache.delete(oldestKey);
                }
                cache.set(key, cloneDecisionResult(res));
            }
            return { ...cloneDecisionResult(res), cached: false };
        },
        async decideBatch({ state, questions = [], ...opts } = {}) {
            if (!Array.isArray(questions) || questions.length === 0) return [];
            return Promise.all(
                questions.map(async q => {
                    const question = typeof q === 'string' ? q : q?.question;
                    const choices = (q && typeof q === 'object' && Array.isArray(q.choices)) ? q.choices : opts.choices;
                    const callParams = { ...omitUndefined(opts), state, question };
                    if (choices !== undefined) {
                        callParams.choices = choices;
                    }
                    const res = await this.decide(callParams);
                    return { question, ...res };
                })
            );
        },
        clearCache() {
            cache.clear();
        },
        getCacheSize() {
            return cache.size;
        }
    };
}
