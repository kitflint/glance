// Model and tool profiles (contract 9.1). The shipped file is read from beside this module; an optional
// profiles.local.json in the state folder can add models (they are tried first) or replace tool values.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonPrivate } from './atomic.mjs';

const shipped = JSON.parse(readFileSync(new URL('../profiles.json', import.meta.url), 'utf8'));

const valueOf = (entry) => (entry && typeof entry === 'object' && 'value' in entry ? entry.value : undefined);

export function loadProfiles(stateFolderPath) {
  const local = stateFolderPath ? readJsonPrivate(join(stateFolderPath, 'profiles.local.json'), 256 * 1024) : undefined;
  const usable = local && local.schema === 1 ? local : undefined;
  const models = [...(Array.isArray(usable?.models) ? usable.models : []), ...shipped.models]
    .filter((m) => typeof m?.match === 'string' && m.match.startsWith('^'));
  const tools = { ...shipped.tools, ...(usable?.tools && typeof usable.tools === 'object' ? usable.tools : {}) };
  return { models, tools };
}

/** The first profile whose anchored pattern matches the model id, or undefined for an unknown model. */
export function modelProfile(profiles, modelId) {
  if (typeof modelId !== 'string') return undefined;
  for (const m of profiles.models) {
    let pattern;
    try { pattern = new RegExp(m.match); } catch { continue; }
    if (pattern.test(modelId)) {
      return {
        family: m.family,
        window: valueOf(m.windowTokens) ?? undefined,
        write: valueOf(m.cacheWriteMult),
        read: valueOf(m.cacheReadMult),
        steps: valueOf(m.priceSteps) ?? [],
        checkedOn: m.cacheReadMult?.checkedOn,
      };
    }
  }
  return undefined;
}

export function claudeCodeProfile(profiles) {
  const t = profiles.tools['claude-code'] ?? {};
  return {
    autoCompactWindow: valueOf(t.autoCompact?.windowTokens),
    compactBuffer: valueOf(t.autoCompact?.bufferTokens),
    testedVersions: Array.isArray(t.autoCompact?.testedVersions) ? t.autoCompact.testedVersions : [],
    handoverReserve: valueOf(t.handoverReserveTokens) ?? 30000,
    sharedPrefix: valueOf(t.sharedPrefixTokens) ?? null,
  };
}
