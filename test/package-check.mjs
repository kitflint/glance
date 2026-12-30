// GML-U02: checks the npm package built from a local file; nothing is published or downloaded.
//   node test/package-check.mjs            build, compare `npm pack --dry-run` with the allow-list, pack, unpack, run
//   node test/package-check.mjs --tgz F    unpack and run an existing package file (for a system without npm)
//   add --npx to also try `npm install --offline` of the package and `npx --offline kitflint-glance` (cache only)
// The unpacked package gets this checkout's node_modules through a link, because no download is allowed.
import assert from 'node:assert/strict';
import { execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const tgzArg = args.includes('--tgz') ? resolve(args[args.indexOf('--tgz') + 1]) : undefined;
const strictNpx = args.includes('--strict-npx'); // GML-U02: CI, where "not run" must fail instead of passing
const tryNpx = args.includes('--npx') || strictNpx;
const windows = process.platform === 'win32';
const npm = windows ? 'npm.cmd' : 'npm';
const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-package-'));
const record = { platform: process.platform, node: process.version };
let stage = 'start';

const allowed = (file) => file === 'package.json' || file === 'README.md' || file === 'LICENSE' || file === 'THIRD-PARTY-NOTICES.md'
  || /^dist\/[a-z-]+\.js$/.test(file) || /^web\/(app\.js|index\.html|style\.css)$/.test(file)
  || (/^smartzone\//.test(file) && !/^smartzone\/test\//.test(file));
const required = ['dist/main.js', 'dist/mcp-main.js', 'dist/mcp-setup.js', 'dist/host.js', 'web/index.html', 'web/app.js',
  'smartzone/ui/view.mjs', 'smartzone/ui/strip.js', 'smartzone/ui/strip.css', 'LICENSE', 'THIRD-PARTY-NOTICES.md'];

// Windows runs npm.cmd and npx.cmd only through cmd.exe. They get one command line with every argument quoted (none
// may hold a quote), not an argument list with `shell`, which Node deprecates (DEP0190, seen in CI run 10).
function commandLine(file, argv) {
  assert(argv.every((a) => !a.includes('"')));
  return [file, ...argv.map((a) => '"' + a + '"')].join(' ');
}

function run(file, argv, options = {}) {
  const shell = windows && file.endsWith('.cmd');
  const settings = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options };
  return shell ? execSync(commandLine(file, argv), settings) : execFileSync(file, argv, settings);
}

// `npm pack --json` prints an array of one entry in older npm, and an object in npm 12 (CI run 10 on windows-2025):
// either the entry itself or the entry under the package name. Anything else fails with the keys it found.
function packInfo(text) {
  const parsed = JSON.parse(text);
  const one = (v) => (Array.isArray(v) ? v[0] : v);
  const info = Array.isArray(parsed) ? parsed[0]
    : parsed && Array.isArray(parsed.files) ? parsed
    : parsed && typeof parsed === 'object' && Object.keys(parsed).length === 1 ? one(Object.values(parsed)[0]) : undefined;
  assert.ok(info && Array.isArray(info.files),
    'unexpected npm pack --json output; keys: ' + (parsed && typeof parsed === 'object' ? Object.keys(parsed).slice(0, 5).join(', ') : typeof parsed));
  return info;
}

async function startAndStop(command, argv, cwd, limit = 20000) {
  const board = join(temp, 'board-' + Math.random().toString(36).slice(2));
  mkdirSync(board, { mode: 0o700 });
  // Windows runs npx.cmd only through cmd.exe (Node refuses to start a .cmd file without a shell), so each argument is
  // quoted; none of them can hold a double quote. The whole process tree is ended afterwards (GML-U02, CI npx check).
  const shell = windows && command.endsWith('.cmd');
  const full = [...argv, '--root', board, '--no-open'];
  const child = spawn(shell ? commandLine(command, full) : command, shell ? [] : full, { cwd, shell, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, KFG_TEST_SMARTZONE_DIR: join(temp, 'smartzone') } });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  try {
    await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error('no origin; stderr: ' + err)), limit);
      child.stdout.on('data', () => { if (out.includes('\n')) { clearTimeout(timer); ok(); } });
      child.once('exit', (code) => { clearTimeout(timer); fail(new Error('exited ' + code + '; stderr: ' + err)); });
    });
    assert.match(out, /^http:\/\/127\.0\.0\.1:\d+\n$/, 'piped output is only the origin');
    const page = await fetch(out.trim() + '/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<html/i);
    const style = await fetch(out.trim() + '/style.css');
    assert.equal(style.status, 200);
    await style.body?.cancel();
    return out.trim();
  } finally {
    if (shell && child.pid) spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
    else child.kill();
    await new Promise((r) => (child.exitCode !== null || child.signalCode !== null ? r() : child.once('exit', r)));
  }
}

try {
  let tgz = tgzArg;
  if (!tgz) {
    stage = 'build';
    rmSync(join(repo, 'dist'), { recursive: true, force: true });
    run(process.execPath, [join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(repo, 'tsconfig.build.json')]);
    stage = 'package contents';
    const info = packInfo(run(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: repo }));
    const files = info.files.map((f) => f.path).sort();
    record.files = files.length;
    record.unpackedSize = info.unpackedSize;
    const stray = files.filter((f) => !allowed(f));
    assert.deepEqual(stray, [], 'files outside the allow-list');
    for (const file of required) assert.ok(files.includes(file), 'missing ' + file);
    stage = 'pack';
    const name = packInfo(run(npm, ['pack', '--json', '--ignore-scripts', '--pack-destination', temp], { cwd: repo })).filename;
    assert.equal(typeof name, 'string', 'npm pack --json gave no file name');
    tgz = join(temp, name);
    if (args.includes('--keep')) cpSync(tgz, join(repo, name));
  }
  stage = 'unpack';
  const unpacked = join(temp, 'unpacked');
  mkdirSync(unpacked);
  // Windows: the system bsdtar, which reads a drive path as a local file (GNU tar would take "D:" for a remote host).
  run(windows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar', ['-xzf', tgz, '-C', unpacked]);
  const pkg = join(unpacked, 'package');
  assert.ok(!existsSync(join(pkg, 'src')) && !existsSync(join(pkg, 'test')) && !existsSync(join(pkg, 'smartzone', 'test')));
  for (const entry of ['main', 'mcp-main', 'mcp-setup']) {
    const head = readFileSync(join(pkg, 'dist', entry + '.js'), 'utf8').split('\n', 1)[0];
    assert.equal(head, '#!/usr/bin/env node', entry + '.js must start with a plain LF #! line, or npx fails on Linux');
  }
  symlinkSync(join(repo, 'node_modules'), join(pkg, 'node_modules'), windows ? 'junction' : 'dir');
  stage = 'run the unpacked dist/main.js';
  record.origin = await startAndStop(process.execPath, [join(pkg, 'dist', 'main.js')], temp);
  stage = 'run the unpacked dist/mcp-setup.js';
  const setup = run(process.execPath, [join(pkg, 'dist', 'mcp-setup.js'), '--root', windows ? 'D:/Boards/Example' : '/home/example/board']);
  assert.match(setup, /dist[\\/]mcp-main\.js/);
  assert.doesNotMatch(setup, /mcp-main\.ts/);
  record.unpacked = 'passed';

  if (tryNpx) {
    stage = 'npx from the local package (offline)';
    const project = join(temp, 'npx-project');
    mkdirSync(project);
    cpSync(join(repo, 'node_modules'), join(project, 'node_modules'), { recursive: true, dereference: true });
    try {
      run(npm, ['install', '--offline', '--no-save', '--no-audit', '--no-fund', '--ignore-scripts', tgz], { cwd: project });
      record.npx = await startAndStop(npm.replace('npm', 'npx'), ['--offline', '--no-install', 'kitflint-glance'], project, 60000) ? 'passed' : 'failed';
    } catch (error) {
      const text = String(error?.stderr ?? error?.message ?? error);
      if (/ENOTCACHED|offline|cache mode/i.test(text)) record.npx = 'not run: a dependency is not in the local npm cache, and nothing may be downloaded';
      else throw error;
    }
    if (strictNpx) assert.equal(record.npx, 'passed', 'with --strict-npx the npx check must run and pass: ' + record.npx);
  }
  console.log(JSON.stringify(record, null, 1));
  console.log('package check passed');
} catch (error) {
  console.error('package check failed at: ' + stage);
  console.error(error?.stderr ?? error?.message ?? error);
  process.exitCode = 1;
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
