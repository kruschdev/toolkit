/**
 * @module config
 * Universal config loader across Node.js & AI projects.
 * Loads from config.json (IDE-editable) + .env file + environment variable overrides.
 *
 * Usage:
 *   import { createConfig } from '@krusch/toolkit/config';
 *   const config = createConfig({ defaults: { port: 3000 }, envPrefix: 'APP' });
 */

import { readFileSync, existsSync, readdirSync } from 'fs';
import os from 'node:os';
import path, { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Load a JSON config file safely.
 *
 * @param {string} filePath - Absolute path to config.json
 * @returns {object} Parsed config or empty object
 */
export function loadJsonConfig(filePath) {
    if (!filePath || !existsSync(filePath)) {
        return {};
    }
    try {
        return JSON.parse(readFileSync(filePath, 'utf-8'));
    } catch (err) {
        throw new Error(`Failed to load config ${filePath}: ${err.message}`, { cause: err });
    }
}

/**
 * Create a configuration object with layered overrides:
 * defaults → config.json → .env → environment variables
 *
 * @param {object} options
 * @param {object} options.defaults - Default configuration values
 * @param {string} [options.configPath] - Path to config.json
 * @param {string} [options.envFile] - Path to .env file (loaded via dotenv)
 * @returns {object} Merged configuration
 */
export async function createConfig({ defaults = {}, configPath = null, envFile = null }) {
    // Load dotenv if .env file specified
    if (envFile || existsSync(join(process.cwd(), '.env'))) {
        try {
            // Use createRequire for sync loading of dotenv
            const { createRequire } = await import('module');
            const require = createRequire(import.meta.url);
            const dotenv = require('dotenv');
            dotenv.config({ path: envFile || undefined });
        } catch {
            // dotenv not installed, skip
        }
    }

    // Load config.json
    const fileConfig = configPath ? loadJsonConfig(configPath) : {};

    // Deep merge: defaults → fileConfig → env overrides
    return deepMerge(defaults, fileConfig);
}

/**
 * Get an environment variable with a fallback chain.
 * Checks env var → fileConfig value → default value.
 *
 * @param {string} envKey - Environment variable name
 * @param {*} fileValue - Value from config.json
 * @param {*} defaultValue - Final fallback
 * @returns {*} Resolved value
 */
export function envOr(envKey, fileValue, defaultValue) {
    const envVal = process.env[envKey];
    if (envVal !== undefined && envVal !== '') return envVal;
    if (fileValue !== undefined && fileValue !== null) return fileValue;
    return defaultValue;
}

/**
 * Get an environment variable as an integer.
 *
 * @param {string} envKey - Environment variable name
 * @param {number} fileValue - Value from config.json
 * @param {number} defaultValue - Final fallback
 * @returns {number} Resolved integer value
 */
export function envInt(envKey, fileValue, defaultValue) {
    const candidates = [process.env[envKey], fileValue, defaultValue];
    for (const candidate of candidates) {
        if (candidate === undefined || candidate === null || candidate === '') continue;
        if (typeof candidate === 'number') {
            if (Number.isFinite(candidate)) return Math.trunc(candidate);
            continue;
        }
        const trimmed = String(candidate).trim();
        if (!/^[+-]?\d+$/.test(trimmed)) continue;
        const parsed = Number.parseInt(trimmed, 10);
        if (Number.isFinite(parsed)) return parsed;
    }
    return defaultValue ?? Number.NaN;
}

function parseBoolValue(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') {
        if (value === 1) return true;
        if (value === 0) return false;
        return undefined;
    }
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (normalized === '') return undefined;
        if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') {
            return true;
        }
        if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') {
            return false;
        }
        return undefined;
    }
    return undefined;
}

/**
 * Get an environment variable as a boolean.
 *
 * @param {string} envKey - Environment variable name
 * @param {boolean|string|number} fileValue - Value from config.json
 * @param {boolean|string|number} defaultValue - Final fallback
 * @returns {boolean} Resolved boolean value
 */
export function envBool(envKey, fileValue, defaultValue) {
    const envVal = process.env[envKey];
    if (envVal !== undefined && envVal.trim() !== '') {
        const parsed = parseBoolValue(envVal);
        return parsed !== undefined ? parsed : false;
    }
    if (fileValue !== undefined && fileValue !== null) {
        const parsed = parseBoolValue(fileValue);
        if (parsed !== undefined) return parsed;
        if (!(typeof fileValue === 'string' && fileValue.trim() === '')) {
            return Boolean(fileValue);
        }
    }
    if (defaultValue !== undefined && defaultValue !== null) {
        const parsed = parseBoolValue(defaultValue);
        if (parsed !== undefined) return parsed;
        return Boolean(defaultValue);
    }
    return false;
}

/**
 * Validate that required config keys are present.
 * Logs warnings for missing keys and throws an Error unless options.throwOnMissing is false.
 *
 * @param {object} config - Config object to validate
 * @param {string[]} requiredKeys - Dot-notation paths like 'gemini.apiKey'
 * @param {object} [options] - Validation options
 * @param {boolean} [options.throwOnMissing=true] - Throw an Error when keys are missing
 * @returns {boolean} True if all keys are present
 */
export function validateRequired(config, requiredKeys, options = {}) {
    const missing = [];
    for (const key of requiredKeys) {
        const val = key.split('.').reduce((obj, k) => obj?.[k], config);
        if (val === undefined || val === null || val === '') missing.push(key);
    }
    if (missing.length > 0) {
        const msg = `Missing required config: ${missing.join(', ')}`;
        console.warn(`⚠️  ${msg}`);
        if (options?.throwOnMissing === false) {
            return false;
        }
        throw new Error(msg);
    }
    return true;
}

/**
 * Load project config using the FTF layered pattern in one call.
 * Loads config.json from project root, then applies .env overrides.
 *
 * @param {string} [projectRoot] - Project root directory (defaults to cwd)
 * @param {object} [defaults] - Default values
 * @returns {Promise<object>} Fully merged config
 */
export async function loadProjectConfig(projectRoot = process.cwd(), defaults = {}) {
    const configPath = join(projectRoot, 'config.json');
    const envPath = join(projectRoot, '.env');

    // Load .env if present
    if (existsSync(envPath)) {
        try {
            const { createRequire } = await import('module');
            const require = createRequire(import.meta.url);
            const dotenv = require('dotenv');
            dotenv.config({ path: envPath });
        } catch {
            // dotenv not installed, skip
        }
    }

    // Load config.json
    const fileConfig = loadJsonConfig(configPath);

    // Merge: defaults → fileConfig
    return deepMerge(defaults, fileConfig);
}

/**
 * Deep merge two objects. Source values override target values.
 *
 * @param {object} target - Base object
 * @param {object} source - Override object
 * @returns {object} Merged object
 */
function deepMerge(target, source) {
    const result = { ...target };
    for (const [key, value] of Object.entries(source)) {
        if (value && typeof value === 'object' && !Array.isArray(value) && typeof result[key] === 'object') {
            result[key] = deepMerge(result[key], value);
        } else {
            result[key] = value;
        }
    }
    return result;
}

/**
 * Get the static workspace node topology for agent spatial awareness.
 * Provides the ensemble with real-world network maps without hallucinations.
 *
 * @returns {string} Textual representation of the workspace network
 */
export function getHomelabTopology() {
    const fallbackTopology =
        process.env.WORKSPACE_TOPOLOGY_FALLBACK ||
        'Workspace Node Topology (Fallback):\n- local (127.0.0.1)';
    try {
        const nodesDir = process.env.WORKSPACE_TOPOLOGY_DIR || path.join(__dirname, '..', 'nodes');
        if (!existsSync(nodesDir)) {
            return fallbackTopology;
        }

        const files = readdirSync(nodesDir).filter(f => f.endsWith('.md'));
        if (files.length === 0) {
            return fallbackTopology;
        }

        let topology = 'Workspace Node Topology:\n==============================\n';
        for (const file of files) {
            const content = readFileSync(join(nodesDir, file), 'utf-8');
            topology += `\n--- Node: ${file} ---\n${content}\n`;
        }
        return topology.trim();
    } catch (err) {
        console.warn(`⚠️  Could not read workspace node topology: ${err.message}`);
        return fallbackTopology;
    }
}

/**
 * Get the core operating constraints and current state for the workspace orchestrator.
 * Connects agents directly to the ground truth of workspace rules, bugs, and outcomes.
 *
 * @returns {string} Textual representation of the orchestrator state
 */
export function getHomelabContext() {
    try {
        const rootDir = process.env.WORKSPACE_CONTEXT_DIR || join(__dirname, '..');
        const filesToRead = [
            'AGENTS.md',
            '.agent/priorities.md',
            '.agent/bugs.md',
            '.agent/rules/lessons-learned.md'
        ];

        let contextData = 'Workspace Operating Context\n===========================\n';
        let foundAny = false;
        for (const file of filesToRead) {
            const filePath = join(rootDir, file);
            if (existsSync(filePath)) {
                foundAny = true;
                contextData += `\n--- Context File: ${file} ---\n`;
                const content = readFileSync(filePath, 'utf-8');
                contextData += content + '\n';
            }
        }
        if (!foundAny) {
            return 'Context unavailable.';
        }
        return contextData.trim();
    } catch (err) {
        console.warn(`⚠️  Could not read workspace context files: ${err.message}`);
        return 'Context unavailable.';
    }
}

const VIRTUAL_IFACE_RE = /^(?:tailscale|wg|tun|tap|utun|zt|docker|br-|veth|lo)/i;

function parseIpv4Int(ip) {
    const parts = String(ip || '').trim().split('.');
    if (parts.length !== 4) return null;
    let value = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const octet = Number(part);
        if (octet < 0 || octet > 255) return null;
        value = ((value << 8) | octet) >>> 0;
    }
    return value >>> 0;
}

/**
 * Select the best reachable endpoint from a comma-separated list by preferring
 * subnets bound to active physical NICs (e.g. 10GbE or wired LAN) over loopback
 * or overlay/virtual interfaces, keeping original list order as the tiebreaker.
 *
 * @param {string} rawList - Comma-separated endpoint URLs.
 * @param {object} [options]
 * @param {() => Record<string, Array<any>>} [options.networkInterfacesFn] - Optional override for tests.
 * @returns {string}
 */
export function selectPreferredNicEndpoint(rawList, { networkInterfacesFn = os.networkInterfaces } = {}) {
    const candidates = String(rawList || '').split(',').map(s => s.trim()).filter(Boolean);
    if (candidates.length <= 1) return candidates[0] || '';

    const physicalSubnets = [];
    const overlaySubnets = [];
    let ifaces;
    try {
        ifaces = networkInterfacesFn() || {};
    } catch {
        return candidates[0];
    }

    for (const [name, addrs] of Object.entries(ifaces)) {
        if (!Array.isArray(addrs)) continue;
        for (const iface of addrs) {
            if (!iface || (iface.family !== 'IPv4' && iface.family !== 4) || iface.internal) continue;
            const addrInt = parseIpv4Int(iface.address);
            const maskInt = parseIpv4Int(iface.netmask);
            if (addrInt === null || maskInt === null) continue;
            const isCgnat = ((addrInt & 0xffc00000) >>> 0) === 0x64400000;
            const target = VIRTUAL_IFACE_RE.test(name) || isCgnat ? overlaySubnets : physicalSubnets;
            target.push({ network: (addrInt & maskInt) >>> 0, mask: maskInt });
        }
    }

    const matchesAny = (candInt, subnets) =>
        subnets.some(s => ((candInt & s.mask) >>> 0) === s.network);

    let bestUrl = candidates[0];
    let bestScore = Infinity;

    for (const candidate of candidates) {
        let score = 1;
        try {
            const parsed = new URL(candidate);
            const candInt = parseIpv4Int(parsed.hostname);
            if (candInt !== null) {
                if (matchesAny(candInt, physicalSubnets)) {
                    score = 0;
                } else if (((candInt & 0xff000000) >>> 0) === 0x7f000000) {
                    score = 1;
                } else if (matchesAny(candInt, overlaySubnets)) {
                    score = 2;
                } else {
                    score = 3;
                }
            }
        } catch {
            score = 1;
        }
        if (score < bestScore) {
            bestScore = score;
            bestUrl = candidate;
        }
    }
    return bestUrl;
}
