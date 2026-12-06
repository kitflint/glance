#!/usr/bin/env node
// The `smartzone` terminal meter: one line per visible session, with a detail line for the lines and plan limits.
//   smartzone            print once
//   smartzone --watch    redraw every 2 seconds until Ctrl+C
//   smartzone --json     the records, without project or log paths
//   smartzone --ui       the Sessions strip on a private loopback page (127.0.0.1, one-use link)
// It reads the state folder after its privacy check, and recent Codex rollouts read-only (GML-S13). It starts no
// process and makes no network call.
import { listRecords } from '../core/ingest.mjs';
import { readCodex } from '../core/codex-reader.mjs';
import { loadProfiles } from '../core/profiles.mjs';
import { readUserSettings } from '../core/settings.mjs';
import { linesText, planText, present } from '../core/format.mjs';
import { lifeOf } from '../core/record.mjs';
import { leavingSoonNote } from '../core/cold.mjs';

// GML-S13: the CLI reads recent Codex rollouts before it lists records; Glance stays read-only. Never fatal.
const codex = () => { try { readCodex(); } catch { /* a Codex folder problem never stops the meter */ } };

export function meterText(env = process.env, now = Date.now()) {
  const listed = listRecords(env, now);
  if (!listed.ok) return { ok: false, text: `SmartZone: ${listed.message}` };
  const profiles = loadProfiles(listed.folder);
  const user = readUserSettings(listed.folder);
  const { coolingMinutes } = user;
  const out = [];
  for (const record of listed.records) {
    if (record.unknownSchema) { out.push(`${record.sessionId.slice(0, 8)}  No reading yet (unknown record format)`); continue; }
    const shown = present(record, { now, coolingMinutes, profiles });
    const life = lifeOf(record, now);
    const tags = [record.ended ? 'ended' : '', life.quiet ? 'quiet' : ''].filter(Boolean);
    out.push(shown.text + leavingSoonNote(record, { profiles, user, now }) + (tags.length ? `  (${tags.join(', ')})` : ''));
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
      : uninstall({ settingsPath, folder: folder.path, dryRun: argv.includes('--dry-run') });
    if (r.diff) process.stdout.write(`Change to ${settingsPath}:\n${r.diff}\n\n`);
    process.stdout.write(`${r.message}\n`);
    process.exit(r.ok ? 0 : 1);
  }
  if (command === 'report') {
    // smartzone report [--days N] [--share] [--json]: past Claude Code logs, read-only; nothing is uploaded (GML-S15).
    const { claudeLogsFolder, reportJson, reportText, weeklyReport } = await import('../core/report.mjs');
    const argv = process.argv.slice(3);
    const i = argv.indexOf('--days');
    const days = i >= 0 && /^\d{1,3}$/.test(argv[i + 1] ?? '') && Number(argv[i + 1]) > 0 ? Number(argv[i + 1]) : 7;
    const listed = listRecords();
    if (!listed.ok) { process.stdout.write(`SmartZone: ${listed.message}\n`); process.exit(1); }
    const report = await weeklyReport({ logsFolder: claudeLogsFolder(), profiles: loadProfiles(listed.folder), user: readUserSettings(listed.folder), days });
    process.stdout.write((argv.includes('--json') ? JSON.stringify(reportJson(report), null, 1) : reportText(report, { share: argv.includes('--share') })) + '\n');
    process.exit(0);
  }
  const guardCommands = new Set(['status', 'pause', 'resume', 'skip', 'now', 'watch', 'doctor']);
  if (guardCommands.has(command)) {
    // smartzone status | pause <session> | resume <session> | skip <session> | now <session> | watch [--once] | doctor
    // Every command that changes something takes --dry-run and then changes nothing.
    const { doctorText, guardCommand, nowCommand, statusText } = await import('../watcher/commands.mjs');
    const { defaultDrivers } = await import('../watcher/drivers.mjs');
    const { startWatcher, watchOnce, watchOnceLocked } = await import('../watcher/watch.mjs');
    const { ensureStateFolder } = await import('../core/state-folder.mjs');
    const argv = process.argv.slice(3);
    const dryRun = argv.includes('--dry-run');
    const target = argv.find((a) => !a.startsWith('--'));
    if (command === 'doctor') { process.stdout.write(doctorText() + '\n'); process.exit(0); }
    const folder = ensureStateFolder();
    if (!folder.ok) { process.stdout.write(`${folder.message}\n`); process.exit(1); }
    let r;
    if (command === 'status') r = { ok: true, message: statusText(folder.path) };
    else if (command === 'now') r = nowCommand(folder.path, target, { dryRun });
    else if (command === 'watch') {
      const drivers = defaultDrivers();
      const show = (log) => { for (const l of log) process.stdout.write(`${new Date().toISOString()}  ${l.sessionId.slice(0, 8)}  ${l.decision}${l.reason ? ` (${l.reason})` : ''}\n`); };
      if (dryRun) { show(watchOnce({ folder: folder.path, drivers, dryRun })); process.exit(0); } // writes nothing
      if (argv.includes('--once')) {
        const log = watchOnceLocked({ folder: folder.path, drivers });
        if (!log) { process.stdout.write('Another SmartZone watcher is already running; nothing was done.\n'); process.exit(0); }
        show(log); process.exit(0);
      }
      const stop = startWatcher(folder.path, { drivers }, { onLog: show });
      if (!stop) { process.stdout.write('Another SmartZone watcher is already running.\n'); process.exit(0); }
      process.on('SIGINT', () => { stop(); process.exit(0); });
      await new Promise(() => {});
    } else r = guardCommand(folder.path, command, target, { dryRun });
    process.stdout.write(`${r.message}\n`);
    process.exit(r.ok ? 0 : 1);
  }
  if (args.has('--ui')) {
    const { startUi } = await import('../ui/server.mjs');
    const ui = await startUi();
    process.stdout.write(`Open this link once in your browser (it works one time):\n${ui.launchUrl}\nPress Ctrl+C to stop.\n`);
  } else if (args.has('--json')) {
    codex();
    const r = jsonText();
    process.stdout.write(r.text + '\n');
    process.exitCode = r.ok ? 0 : 1;
  } else if (args.has('--watch')) {
    const draw = () => { codex(); process.stdout.write('\x1b[2J\x1b[H' + meterText().text + '\n'); };
    draw();
    setInterval(draw, 2000);
  } else {
    codex();
    const r = meterText();
    process.stdout.write(r.text + '\n');
    process.exitCode = r.ok ? 0 : 1;
  }
}
