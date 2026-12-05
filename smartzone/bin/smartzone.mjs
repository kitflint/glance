#!/usr/bin/env node
// The `smartzone` terminal meter: one line per visible session, with a detail line for the lines and plan limits.
//   smartzone            print once
//   smartzone --watch    redraw every 2 seconds until Ctrl+C
//   smartzone --json     the records, without project or log paths
// It only reads the state folder, after its privacy check. It starts no process and makes no network call.
import { listRecords } from '../core/ingest.mjs';
import { loadProfiles } from '../core/profiles.mjs';
import { readUserSettings } from '../core/settings.mjs';
import { linesText, planText, present } from '../core/format.mjs';
import { lifeOf } from '../core/record.mjs';

export function meterText(env = process.env, now = Date.now()) {
  const listed = listRecords(env, now);
  if (!listed.ok) return { ok: false, text: `SmartZone: ${listed.message}` };
  const profiles = loadProfiles(listed.folder);
  const { coolingMinutes } = readUserSettings(listed.folder);
  const out = [];
  for (const record of listed.records) {
    if (record.unknownSchema) { out.push(`${record.sessionId.slice(0, 8)}  No reading yet (unknown record format)`); continue; }
    const shown = present(record, { now, coolingMinutes, profiles });
    const life = lifeOf(record, now);
    const tags = [record.ended ? 'ended' : '', life.quiet ? 'quiet' : ''].filter(Boolean);
    out.push(shown.text + (tags.length ? `  (${tags.join(', ')})` : ''));
    const detail = [linesText(record), planText(record)];
    if (shown.cache.state === 'Cold' && shown.cache.reason) detail.push(`Cold: ${shown.cache.reason}`);
    const joined = detail.filter(Boolean).join(' · ');
    if (joined) out.push('    ' + joined);
  }
  return { ok: true, text: out.length ? out.join('\n') : 'SmartZone: no sessions yet', records: listed.records };
}

export function jsonText(env = process.env, now = Date.now()) {
  const listed = listRecords(env, now);
  if (!listed.ok) return { ok: false, text: JSON.stringify({ error: listed.message }) };
  const safe = listed.records.map(({ projectRoot, transcriptPath, ...rest }) => rest);
  return { ok: true, text: JSON.stringify(safe, null, 1) };
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  const args = new Set(process.argv.slice(2));
  const command = process.argv[2];
  if (command === 'install' || command === 'uninstall') {
    // smartzone install [--level read|handover] [--settings <path>] [--dry-run];  smartzone uninstall [--settings <path>]
    const { install, uninstall, defaultSettingsPath } = await import('../hooks/install.mjs');
    const { ensureStateFolder } = await import('../core/state-folder.mjs');
    const argv = process.argv.slice(3);
    const valueOf = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
    const folder = ensureStateFolder();
    if (!folder.ok) { process.stdout.write(`${folder.message}\n`); process.exit(1); }
    const settingsPath = valueOf('--settings') ?? defaultSettingsPath();
    const r = command === 'install'
      ? install({ settingsPath, folder: folder.path, level: valueOf('--level') ?? 'read', dryRun: argv.includes('--dry-run') })
      : uninstall({ settingsPath, folder: folder.path });
    if (r.diff) process.stdout.write(`Change to ${settingsPath}:\n${r.diff}\n\n`);
    process.stdout.write(`${r.message}\n`);
    process.exit(r.ok ? 0 : 1);
  }
  if (args.has('--json')) {
    const r = jsonText();
    process.stdout.write(r.text + '\n');
    process.exitCode = r.ok ? 0 : 1;
  } else if (args.has('--watch')) {
    const draw = () => { process.stdout.write('\x1b[2J\x1b[H' + meterText().text + '\n'); };
    draw();
    setInterval(draw, 2000);
  } else {
    const r = meterText();
    process.stdout.write(r.text + '\n');
    process.exitCode = r.ok ? 0 : 1;
  }
}
