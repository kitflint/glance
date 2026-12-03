// The status-line input from Claude Code (contract 3.1.2). Only numbers, enums, the model id, the version and the
// two paths are taken; nothing else in the input is kept.
const isCount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const iso = (seconds) => (isCount(seconds) ? new Date(seconds * 1000).toISOString() : undefined);

export function parseStatusLine(input, receivedAt) {
  const window = input.context_window;
  const usage = window?.current_usage;
  let reading;
  if (!window || typeof window !== 'object') {
    reading = { known: false, reason: 'unknown status-line format', at: receivedAt };
  } else if (usage && [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens].every(isCount)) {
    const context = usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens;
    reading = {
      known: true, source: 'statusline', at: receivedAt,
      tokens: { context, cacheRead: usage.cache_read_input_tokens, cacheWrite: usage.cache_creation_input_tokens, input: usage.input_tokens },
    };
  }
  const cache = input.prompt_cache;
  const limits = input.rate_limits ?? {};
  const pct = (w) => (isCount(w?.used_percentage) ? w.used_percentage : null);
  return {
    sessionId: input.session_id,
    transcriptPath: typeof input.transcript_path === 'string' ? input.transcript_path : undefined,
    projectRoot: input.workspace?.project_dir ?? input.cwd,
    model: typeof input.model?.id === 'string' ? input.model.id : undefined,
    version: typeof input.version === 'string' ? input.version : undefined,
    fastMode: typeof input.fast_mode === 'boolean' ? input.fast_mode : undefined,
    modelWindow: isCount(window?.context_window_size) && window.context_window_size > 0 ? window.context_window_size : undefined,
    reading,
    cache: cache && typeof cache === 'object' ? {
      ttl: cache.ttl === '1h' || cache.ttl === '5m' ? cache.ttl : undefined,
      expiresAt: iso(cache.expires_at),
      warm: typeof cache.warm === 'boolean' ? cache.warm : undefined,
      recache: isCount(cache.recache_tokens_if_cold) ? cache.recache_tokens_if_cold : undefined,
    } : undefined,
    planLimits: {
      sevenDayPct: pct(limits.seven_day), sevenDayResetsAt: iso(limits.seven_day?.resets_at) ?? null,
      fiveHourPct: pct(limits.five_hour), fiveHourResetsAt: iso(limits.five_hour?.resets_at) ?? null,
    },
  };
}
