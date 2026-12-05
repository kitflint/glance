import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHost } from '../../src/host.ts';

const root = process.argv[2];
if (process.argv.length !== 3 || !root || !process.send) throw new Error('Host fixture needs an owned root and IPC');
const send = process.send.bind(process);
try {
  // GML-S04: journeys never read a real SmartZone state folder: an empty private temporary one, or the synthetic one
  // a journey names in KFG_TEST_SMARTZONE_DIR.
  const smartzoneDir = process.env.KFG_TEST_SMARTZONE_DIR ?? mkdtempSync(join(tmpdir(), 'glance-smartzone-'));
  const host = await startHost(root, { smartzoneEnv: { ...process.env, SMARTZONE_STATE_DIR: smartzoneDir } });
  const stop = () => { void host.stop().catch(() => { process.exitCode = 1; }); };
  process.once('disconnect', stop);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.on('message', (message: unknown) => {
    if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'stop') stop();
  });
  send({ type: 'ready', origin: host.origin, launchUrl: host.launchUrl }, undefined, undefined, (error) => {
    if (error) { process.exitCode = 1; stop(); }
  });
  await host.closedPromise;
} catch {
  process.exitCode = 1;
} finally {
  if (process.connected) process.disconnect();
}
