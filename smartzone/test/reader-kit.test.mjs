// GML-S08 criterion 4: the reader test kit checks every tool reader against its captured samples, and reports the
// number of samples each reader passed (criterion 5's case count comes from this and the test totals).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from './helpers.mjs'; // the real path (GML-S10 CI: Windows runner TEMP is an 8.3 short path)
import { join } from 'node:path';
import { tempState } from './helpers.mjs';
import { readers } from './kit/readers.mjs';

for (const reader of readers) {
  test(`reader kit: ${reader.name} (${reader.samples})`, (t) => {
    const { env } = tempState(t);
    const root = mkdtempSync(join(tmpdir(), 'smartzone-kit-'));
    const codexHome = mkdtempSync(join(tmpdir(), 'smartzone-kit-codex-'));
    t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(codexHome, { recursive: true, force: true }); });
    const n = reader.run({ env, root, codexHome });
    assert.ok(n > 0, 'at least one sample');
    t.diagnostic(`${reader.name}: ${n} samples`);
  });
}

test('the kit covers every reader SmartZone has', () => {
  assert.deepEqual(readers.map((r) => r.name), ['Claude Code status line', 'Claude Code hooks', 'Claude Code session log', 'Codex rollout']);
});
