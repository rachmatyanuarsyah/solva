/**
 * Penjadwal job worker — kontrak R1a `10` §9: jatuh tempo per `everyMs`, galat satu job
 * tidak menghentikan job lain atau loop.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runDueJobs } from '../dist/worker.js';

test('runDueJobs: jadwal per job, galat dicatat', async () => {
  const runs = [];
  const logs = [];
  const deps = {
    pool: {},
    cache: {},
    log: (e) => logs.push(e),
    jobs: [
      { name: 'a', everyMs: 1000, run: async () => runs.push('a') },
      {
        name: 'gagal',
        everyMs: 1000,
        run: async () => {
          throw new Error('boom');
        },
      },
    ],
  };
  const next = new Map();
  await runDueJobs(deps, next, 0);
  await runDueJobs(deps, next, 500);
  await runDueJobs(deps, next, 1000);
  assert.deepEqual(runs, ['a', 'a']);
  assert.equal(logs.filter((l) => l.msg === 'job.gagal.error').length, 2);
  assert.equal(next.get('a'), 2000);
});
