// GML-S08 reader test kit: every tool reader against captured samples, with the same checks for each. A reading is
// either known (a positive token count and a state word) or "No reading yet" (no tokens, never 0), and no record holds
// prompt, reply, tool, summary or instruction text. Add a reader by adding one entry to `readers`.
//
// Captured samples: the GML-S01 status-line and hook payloads (stripped, test/fixtures/s01) and the cleaned GML-S01
// Codex sample (test/fixtures/codex). GML-S01 captured no Claude Code session-log excerpt, so the log reader's lines
// are SYNTHETIC, built from the captured status-line figures, and are labelled so.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixtures } from '../helpers.mjs';
import { ingest } from '../../core/ingest.mjs';
import { readLog } from '../../core/log-reader.mjs';
import { readCodex } from '../../core/codex-reader.mjs';
import { handleHook } from '../../hooks/handle.mjs';

const synthetic = 'C:\\Synthetic\\s01-project';
const forbidden = ['prompt', 'last_assistant_message', 'tool_input', 'tool_response', 'summary', 'instructions', 'content'];

/** The fixtures with the synthetic project path replaced by a real temporary folder. */
export function capturedClaude(root) {
  return fixtures().map((raw) => JSON.parse(JSON.stringify(raw).replaceAll(JSON.stringify(synthetic).slice(1, -1), JSON.stringify(root).slice(1, -1))));
}

/** The shared checks every reader's records must pass. */
export function checkRecord(record, label) {
  assert.equal(record.schema, 1, label);
  if (record.tokens) {
    assert.ok(record.tokens.context > 0, `${label}: a known reading is never 0`);
  } else {
    assert.equal(record.state, 'No reading yet', `${label}: no tokens means "No reading yet"`);
  }
  const text = JSON.stringify(record);
  for (const key of forbidden) assert.equal(text.includes(`"${key}"`), false, `${label}: no ${key} field`);
}

export const readers = [
  {
    name: 'Claude Code status line',
    samples: 'GML-S01 captured status-line payloads',
    run({ env, root }) {
      let n = 0;
      for (const f of capturedClaude(root).filter((x) => x.kind === 'statusline')) {
        const r = ingest('statusline', f.input, { env, now: f.receivedAt });
        assert.equal(r.ok, true, f.name);
        checkRecord(r.record, f.name);
        n += 1;
      }
      return n;
    },
  },
  {
    name: 'Claude Code hooks',
    samples: 'GML-S01 captured hook payloads (StopFailure synthetic, labelled in GML-S01)',
    run({ env, root }) {
      let n = 0;
      for (const f of capturedClaude(root)) {
        if (f.kind === 'statusline') { ingest('statusline', f.input, { env, now: f.receivedAt }); continue; }
        const out = handleHook({ ...f.input, hook_event_name: f.input.hook_event_name ?? f.kind }, { env: { ...env, CLAUDE_PID: '777' }, now: f.receivedAt, git: () => [] });
        assert.deepEqual(out, {}, f.name);
        n += 1;
      }
      for (const name of new Set(capturedClaude(root).map((f) => f.input.session_id))) {
        checkRecord(JSON.parse(readFileSync(join(env.SMARTZONE_STATE_DIR, 'sessions', `${name}.json`), 'utf8')), name);
      }
      return n;
    },
  },
  {
    name: 'Claude Code session log',
    samples: 'SYNTHETIC log lines from the captured status-line figures (no log excerpt was captured in GML-S01)',
    run({ root }) {
      let n = 0;
      for (const f of capturedClaude(root).filter((x) => x.kind === 'statusline' && x.input.context_window?.current_usage)) {
        const u = f.input.context_window.current_usage;
        const path = join(root, `log-${n}.jsonl`);
        writeFileSync(path, JSON.stringify({ type: 'user', message: { content: 'SYNTHETIC PROMPT' } }) + '\n'
          + JSON.stringify({ type: 'assistant', isSidechain: false, timestamp: f.receivedAt, message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'SYNTHETIC REPLY' }], usage: { ...u, cache_creation: { ephemeral_1h_input_tokens: u.cache_creation_input_tokens } } } }) + '\n');
        const r = readLog(path);
        const expected = u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens;
        if (expected > 0) { assert.equal(r.known, true, f.name); assert.equal(r.tokens.context, expected, f.name); assert.equal(JSON.stringify(r).includes('SYNTHETIC'), false); }
        n += 1;
      }
      return n;
    },
  },
  {
    name: 'Codex rollout',
    samples: 'the cleaned GML-S01 Codex sample (six token_count events), with synthetic session_meta and turn_context lines',
    run({ env, root, codexHome }) {
      const sample = JSON.parse(readFileSync(new URL('../fixtures/codex/token-count-sample.json', import.meta.url), 'utf8')).records;
      const id = '0199c0de-0000-7000-8000-00000000c0de';
      const day = join(codexHome, 'sessions', '2026', '11', '25');
      mkdirSync(day, { recursive: true });
      const path = join(day, `rollout-2026-11-25T22-00-00-${id}.jsonl`);
      let n = 0;
      writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id, cwd: root, cli_version: '0.63.0', instructions: 'SYNTHETIC' } }) + '\n'
        + JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.1-codex' } }) + '\n');
      const now = Date.parse(sample.at(-1).timestamp) + 60000;
      for (const rec of sample) { // one event at a time, as Codex writes them
        writeFileSync(path, JSON.stringify(rec) + '\n', { flag: 'a' });
        utimesSync(path, now / 1000, now / 1000);
        assert.equal(readCodex({ env: { ...env, CODEX_HOME: codexHome }, now }).ok, true);
        const record = JSON.parse(readFileSync(join(env.SMARTZONE_STATE_DIR, 'sessions', `${id}.json`), 'utf8'));
        checkRecord(record, rec.timestamp);
        assert.equal(record.tokens.context, rec.payload.info.last_token_usage.input_tokens, rec.timestamp);
        n += 1;
      }
      return n;
    },
  },
];
