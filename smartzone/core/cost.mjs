// The cost of the next message, in times a normal message (contract 9.2). Only the parts the status line and the
// meter need; GML-S14 adds the fresh-start cost and API-equivalent dollars. Costs are weighted tokens: a token at the
// normal input price counts 1, so the price itself is never needed for a ratio.

/** The price-step multiplier for a request of T tokens; it multiplies every term of that request. */
export function stepMultiplier(steps, context) {
  let m = 1;
  for (const s of steps ?? []) if (typeof s?.aboveTokens === 'number' && context > s.aboveTokens && typeof s.inputMult === 'number') m *= s.inputMult;
  return m;
}

/**
 * T: context tokens; R: Claude Code's recache figure (else T); P: shared prefix still cached elsewhere (else 0);
 * w and r: write and read multipliers. Returns weighted tokens for the next message warm and cold.
 */
export function nextCosts({ context, recache, sharedPrefix, write, read, steps }) {
  const T = context;
  const R = typeof recache === 'number' ? recache : T;
  const P = typeof sharedPrefix === 'number' ? sharedPrefix : 0;
  const m = stepMultiplier(steps, T);
  const warmNext = read * T * m;
  const coldNext = (write * Math.max(0, R - P) + read * Math.min(R, P) + read * Math.max(0, T - R)) * m;
  return { warmNext, coldNext };
}

/** The 9.2 rounding: under 1×; the nearest whole number up to 10; two significant figures from 10. */
export function roundRatio(ratio) {
  if (!(ratio >= 1)) return 'under 1×';
  if (ratio < 10) return `${Math.round(ratio)}×`;
  return `${Number(ratio.toPrecision(2))}×`;
}

/**
 * The next-message text for a record, or undefined when the model is unknown (tokens only, no cost claim).
 * `sharedPrefixUsable` is true only when P was measured and another session kept it warm; otherwise P = 0 and the
 * cold figure is "up to".
 */
export function nextMessage({ state, context, recache, ttl, model, sharedPrefix, sharedPrefixUsable }) {
  if (!model || typeof context !== 'number' || context <= 0) return undefined;
  if (state === 'Warm' || state === 'Cooling') return { ratio: 1, text: '1×' };
  if (state !== 'Cold') return undefined;
  const write = model.write?.[ttl];
  if (typeof write !== 'number' || typeof model.read !== 'number') return undefined;
  const usable = sharedPrefixUsable && typeof sharedPrefix === 'number';
  const { warmNext, coldNext } = nextCosts({ context, recache, sharedPrefix: usable ? sharedPrefix : 0, write, read: model.read, steps: model.steps });
  const ratio = coldNext / warmNext;
  return { ratio, text: `${usable ? 'about' : 'up to about'} ${roundRatio(ratio)}` };
}
