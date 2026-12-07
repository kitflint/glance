// A worker thread for the record race test (R076): it waits on a shared flag so two workers call the real ingest at
// the same moment, without process start-up times getting in the way.
import { parentPort, workerData } from 'node:worker_threads';
import { ingest } from '../../core/ingest.mjs';

const { flag, kind, input, env } = workerData;
Atomics.wait(flag, 0, 0);
let ok;
try { ok = ingest(kind, input, { env }).ok; } catch (error) { ok = `threw ${error.code ?? error.message}`; }
parentPort.postMessage(ok);
