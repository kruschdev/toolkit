/**
 * @module @krusch/toolkit/brick-exchange/repo-vendor
 * @description Zero-cycle local brick verification and binding hash helper (`INV-LEGO-35`, `ARCH-01`, `BUG-02`).
 *
 * Copyright (c) 2026 kruschdev
 *
 * Cycle-breaking invariant (`ARCH-01`): zero imports from `./ontology.js` or `./store-and-matcher.js`;
 * depends only on `../http.js`, `../schema.js`, `./sandbox.js`, and `./seal-and-policy.js`.
 */

import { okEnvelope, errorEnvelope } from '../http.js';
import { validateSchema } from '../schema.js';
import { canonicalBrickHash, executeInBrickSandbox } from './sandbox.js';
import { verifyBrickBundle } from './seal-and-policy.js';

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Sanitize an arbitrary Hexagonal `binding` value into a deterministic, cycle-safe,
 * prototype-safe JSON-compatible representation suitable for canonical SHA-256 hashing.
 *
 * @param {unknown} value
 * @param {number} [depth=0]
 * @param {WeakSet<object>} [seen=new WeakSet()]
 * @returns {unknown}
 */
export function sanitizeBindingForHashing(value, depth = 0, seen = new WeakSet()) {
    if (value === null || value === undefined) return null;
    const t = typeof value;
    if (t === 'boolean' || t === 'string') return value;
    if (t === 'number') {
        return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : String(value);
    }
    if (t === 'function') return `[Function:${value.name || 'anonymous'}]`;
    if (t !== 'object') return String(value);
    if (depth > 16) return '[MaxDepth]';
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            return value.map((item) => sanitizeBindingForHashing(item, depth + 1, seen));
        }
        const sorted = {};
        for (const key of Object.keys(value).sort()) {
            if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
            if (/** @type {Record<string, unknown>} */ (value)[key] === undefined) continue;
            Object.defineProperty(sorted, key, {
                value: sanitizeBindingForHashing(
                    /** @type {Record<string, unknown>} */ (value)[key],
                    depth + 1,
                    seen
                ),
                enumerable: true,
                writable: true,
                configurable: true,
            });
        }
        return sorted;
    } finally {
        seen.delete(value);
    }
}

/**
 * Compute a deterministic 64-character SHA-256 hex digest for a local `binding` configuration.
 *
 * @param {unknown} binding
 * @returns {string}
 */
export function computeBindingHash(binding) {
    if (binding === null || binding === undefined) {
        return canonicalBrickHash({});
    }
    if (typeof binding !== 'object') {
        return canonicalBrickHash(String(binding));
    }
    const sanitized = sanitizeBindingForHashing(binding);
    return canonicalBrickHash(sanitized);
}

/**
 * Execute a cryptographically sealed brick bundle locally against a recipient's
 * sample input and Hexagonal `binding` adapter with zero network upload (`INV-LEGO-35`, `BUG-02`).
 *
 * @param {object} [options={}]
 * @returns {Promise<ReturnType<typeof okEnvelope> | ReturnType<typeof errorEnvelope>>}
 */
export async function tryBrickLocally({
    bundle,
    binding = {},
    sampleInput,
    customRunner = null,
    timeoutMs,
    maxMemoryMb,
} = {}) {
    const tool = 'brick-exchange.try';
    const sealCheck = verifyBrickBundle(bundle);
    if (!sealCheck || !sealCheck.ok) {
        return errorEnvelope(
            sealCheck?.error?.code || 'INVALID_BRICK_BUNDLE',
            sealCheck?.error?.message || 'Sealed brick bundle verification failed',
            sealCheck?.error?.details ?? null,
            tool
        );
    }

    const effectiveBinding = binding ?? {};
    const bindingSchema = bundle.blueprint?.bindingSchema;
    if (bindingSchema !== undefined && bindingSchema !== null) {
        const bindRes = validateSchema(bindingSchema, effectiveBinding, {
            stripUnknown: false,
            tool,
        });
        if (!bindRes.ok) {
            return errorEnvelope(
                'BINDING_SCHEMA_INVALID',
                `Recipient binding failed brick bindingSchema validation: ${bindRes.error.message}`,
                bindRes.error.details ?? null,
                tool
            );
        }
    }

    const inputSchema = bundle.blueprint?.inputSchema;
    if (inputSchema !== undefined && inputSchema !== null) {
        const inRes = validateSchema(inputSchema, sampleInput, {
            stripUnknown: false,
            tool,
        });
        if (!inRes.ok) {
            return errorEnvelope(
                'SAMPLE_INPUT_INVALID',
                `Recipient sampleInput failed brick inputSchema validation: ${inRes.error.message}`,
                inRes.error.details ?? null,
                tool
            );
        }
    }

    const execRes = await executeInBrickSandbox({
        source: bundle.source,
        exportName: bundle.blueprint?.exportName || 'default',
        input: sampleInput,
        binding: effectiveBinding,
        customRunner,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(maxMemoryMb !== undefined ? { maxMemoryMb } : {}),
    });

    if (!execRes || !execRes.ok) {
        return errorEnvelope(
            execRes?.error?.code || 'SANDBOX_EXECUTION_ERROR',
            execRes?.error?.message || 'Sealed brick execution failed on local sample',
            execRes?.error?.details ?? null,
            tool
        );
    }

    const outputSchema = bundle.blueprint?.outputSchema;
    if (outputSchema !== undefined && outputSchema !== null) {
        const outRes = validateSchema(outputSchema, execRes.data.output, {
            stripUnknown: false,
            tool,
        });
        if (!outRes.ok) {
            return errorEnvelope(
                'SAMPLE_OUTPUT_INVALID',
                `Brick sandbox output failed outputSchema validation: ${outRes.error.message}`,
                outRes.error.details ?? null,
                tool
            );
        }
    }

    const bindingHash = computeBindingHash(effectiveBinding);

    return okEnvelope(
        tool,
        `Verified sealed brick "${bundle.brickId}" locally against recipient sample`,
        {
            brickId: bundle.brickId,
            sourceHash: bundle.lineage.sourceHash,
            bindingHash,
            output: execRes.data.output,
            durationMs: execRes.data.durationMs,
        }
    );
}
