// The cost engine (contract 9.2): the next message warm and cold, and a fresh start from a handover, in tokens and in
// times a normal message. Costs are weighted tokens: a token at the normal input price counts 1, so the price is
// needed only for API-equivalent dollars, which are off unless showDollars is on (decision C6).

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

/** freshStart = w·(H + F_new) + r·F_cached (contract 9.2), with the price step taken at the new context size. */
export function freshStartCost({ handover, fixedNew, fixedCached = 0, write, read, steps }) {
  const m = stepMultiplier(steps, handover + fixedNew + fixedCached);
  return (write * (handover + fixedNew) + read * fixedCached) * m;
}

const oldDataDays = 120;
const dayMs = 86400000;

/** API-equivalent dollars for weighted tokens (decision C6), only when showDollars is on and a price is known. */
const dollarsOf = (weighted, price) => `about $${(weighted * price / 1e6).toFixed(2)} API-equivalent`;

/**
 * The three costs of contract 9.2 for one session: the next message warm, the next message cold, and a fresh start
 * from a handover of `handover` tokens. An unknown model gives tokens only: no cost, no ratio, no dollars and no
 * cache claim (9.1). A missing reading gives "No reading yet", never 0.
 */
export function costReport({
  context, recache, sharedPrefix, sharedPrefixUsable = false, ttl = '5m', model, handover = 10000,
  fixed = { new: 54000, cached: 0 }, showDollars = false, now = Date.now(),
}) {
  if (typeof context !== 'number' || !(context > 0)) return { tokens: null, reason: 'No reading yet' };
  const write = model?.write?.[ttl];
  if (!model || typeof write !== 'number' || typeof model.read !== 'number') return { tokens: { context }, unknownModel: true };
  const usable = sharedPrefixUsable && typeof sharedPrefix === 'number';
  const P = usable ? sharedPrefix : 0;
  const R = typeof recache === 'number' ? recache : context;
  const { warmNext, coldNext } = nextCosts({ context, recache: R, sharedPrefix: P, write, read: model.read, steps: model.steps });
  const freshStart = freshStartCost({ handover, fixedNew: fixed.new, fixedCached: fixed.cached, write, read: model.read, steps: model.steps });
  const report = {
    tokens: { context, rewrittenIfCold: Math.max(0, R - P), freshStart: handover + fixed.new + fixed.cached },
    weighted: { warmNext, coldNext, freshStart },
    ratios: {
      warmNext: { ratio: 1, text: 'about 1×' },
      coldNext: { ratio: coldNext / warmNext, text: `${usable ? 'about' : 'up to about'} ${roundRatio(coldNext / warmNext)}` },
      freshStart: { ratio: freshStart / warmNext, text: `about ${roundRatio(freshStart / warmNext)}` },
    },
    freshAgainstCold: {
      ratio: coldNext / freshStart,
      text: coldNext >= freshStart ? `about ${roundRatio(coldNext / freshStart)} cheaper` : 'not cheaper',
    },
    ttl,
  };
  const dates = [model.checkedOn, showDollars ? model.priceCheckedOn : undefined]
    .filter(Boolean).map((d) => Date.parse(d)).filter((t) => t > 0);
  if (dates.length && now - Math.min(...dates) > oldDataDays * dayMs) {
    report.priceDataNote = `price data from ${new Date(Math.min(...dates)).toISOString().slice(0, 10)}`;
  }
  if (showDollars && typeof model.inputPricePerMTok === 'number') {
    report.dollars = {
      warmNext: dollarsOf(warmNext, model.inputPricePerMTok),
      coldNext: dollarsOf(coldNext, model.inputPricePerMTok),
      freshStart: dollarsOf(freshStart, model.inputPricePerMTok),
    };
  }
  return report;
}
