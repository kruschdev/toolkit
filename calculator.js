/**
 * Shared calculation utilities for estimation.
 */

function toScaledBigInt(value) {
  const str = String(value);
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(str);
  if (!match) {
    throw new Error(`Invalid decimal value: ${str}`);
  }
  const sign = match[1] === '-' ? -1n : 1n;
  const intPart = match[2];
  const fracPart = match[3] || '';
  const exp = match[4] ? Number(match[4]) : 0;
  const digits = intPart + fracPart;
  const scaleExp = fracPart.length - exp;
  if (scaleExp >= 0) {
    return { value: sign * BigInt(digits), scale: scaleExp };
  }
  return { value: sign * BigInt(digits) * (10n ** BigInt(-scaleExp)), scale: 0 };
}

export function applyWaste(baseQty, wastePct) {
  const qty = Number(baseQty);
  const pct = Number(wastePct || 0);
  if (!Number.isFinite(qty) || !Number.isFinite(pct)) {
    return Math.ceil(qty * (1 + pct / 100));
  }
  const qtyDec = toScaledBigInt(qty);
  const pctDec = toScaledBigInt(pct);
  const qtyScale = 10n ** BigInt(qtyDec.scale);
  const pctScale = 10n ** BigInt(pctDec.scale);
  const multInt = 100n * pctScale + pctDec.value;
  const numer = qtyDec.value * multInt;
  const denom = 100n * qtyScale * pctScale;
  const quot = numer / denom;
  const rem = numer % denom;
  return Number(rem > 0n ? quot + 1n : quot);
}

export function round2(val) {
  if (val === undefined || val === null || isNaN(val)) return 0;
  return Math.round(val * 100) / 100;
}

export function contractorCost(materialCost, laborCost) {
  return round2((materialCost || 0) + (laborCost || 0));
}

export function customerPrice(cost, markupPct) {
  return round2((cost || 0) * (1 + (markupPct || 0) / 100));
}

export function calcDualPricing(contractorCostVal, markupPct) {
  const cCost = contractorCostVal || 0;
  const markup = markupPct || 0;
  const price = customerPrice(cCost, markup);
  const profit = round2(price - cCost);
  const marginPct = price === 0 ? 0 : round2(((price - cCost) / price) * 100);
  return {
    contractorCost: cCost,
    customerPrice: price,
    markupPct: markup,
    profit,
    marginPct
  };
}

export function findCatalogPrice(catalog, itemType, descSubstring = null) {
  if (!catalog || !Array.isArray(catalog)) return null;
  const matches = catalog.filter(item => item.item_type === itemType);
  if (matches.length === 0) return null;
  if (descSubstring) {
    const term = descSubstring.toLowerCase();
    const specific = matches.find(item => 
      (item.description || '').toLowerCase().includes(term)
    );
    return specific ? specific.price_per_unit : null;
  }
  return matches[0].price_per_unit;
}

export function confidenceEnvelope(calcFn, factors) {
  const bestFactors = {};
  const lowFactors = {}, highFactors = {};
  let totalConfidence = 0, factorCount = 0;
  for (const [key, val] of Object.entries(factors)) {
    if (val && typeof val === 'object' && val.low !== undefined && val.mid !== undefined && val.high !== undefined) {
      lowFactors[key] = val.low;
      bestFactors[key] = val.mid;
      highFactors[key] = val.high;
    } else if (val && typeof val === 'object' && val.value !== undefined) {
      const conf = val.confidence ?? 0.5;
      const uncertainty = 1 - conf;
      bestFactors[key] = val.value;
      lowFactors[key] = val.value * (1 - uncertainty * 0.2);
      highFactors[key] = val.value * (1 + uncertainty * 0.2);
      totalConfidence += conf;
      factorCount++;
    } else {
      bestFactors[key] = val;
      lowFactors[key] = val;
      highFactors[key] = val;
    }
  }
  const mid = calcFn(bestFactors);
  return {
    best: mid,
    mid,
    low: calcFn(lowFactors),
    high: calcFn(highFactors),
    confidence: factorCount > 0 ? Math.round((totalConfidence / factorCount) * 100) : 100,
  };
}
