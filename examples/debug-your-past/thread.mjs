/** Lives one of the histories of beside.mjs in a thread of its own, which has a clock of its own. */
import { parentPort, workerData } from 'node:worker_threads';
import { liveOld, liveTwin } from './beside.mjs';
import { closeNetwork } from './offline.mjs';
import { loadLibrary, startStore } from './stores.mjs';
import { createWorld } from './world.mjs';

const { history, seed, small, ...where } = workerData;
if (where.kind !== 'postgres') closeNetwork();
const world = createWorld(seed, { small, said: history !== 'twin' });
const build = await loadLibrary(where);
const store = await startStore(build, where, world);
try {
  const live = history === 'twin' ? liveTwin : liveOld;
  parentPort.postMessage(await live(build.library, store, world));
} finally {
  await store.close();
}
