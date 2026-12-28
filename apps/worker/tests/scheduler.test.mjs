/**
 * Penjadwal job worker — kontrak R1a `10` §9: jatuh tempo per `everyMs`, galat satu job
 * tidak menghentikan job lain atau loop. Rekonsiliasi berjalan di loop sendiri (`15` §4).
 */
/* global AbortController, setTimeout */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runDueJobs, runWorkerLoop } from '../dist/worker.js';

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

test('AT-REC-04: rekonsiliasi yang lama tidak menahan job lain', async () => {
  const controller = new AbortController();
  const logs = [];
  let runs = 0;
  let release;
  const stuck = new Promise((resolve) => {
    release = resolve;
  });
  let started = false;
  const loop = runWorkerLoop(
    {
      pool: { connect: () => Promise.reject(new Error('tanpa database')) },
      cache: {},
      log: (e) => logs.push(e),
      // Pemeriksaan yang tidak kunjung selesai.
      reconciliationPool: {
        query: async () => {
          started = true;
          await stuck;
          throw new Error('selesai');
        },
      },
      jobs: [
        {
          name: 'lain',
          everyMs: 0,
          run: async () => {
            runs += 1;
            if (runs === 3) controller.abort();
          },
        },
      ],
    },
    controller.signal,
    1,
  );
  while (runs < 3) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(started, 'rekonsiliasi sedang berjalan');
  release();
  await loop;
  assert.ok(logs.some((l) => l.msg === 'job.inventory.reconciliation.error'));
});
