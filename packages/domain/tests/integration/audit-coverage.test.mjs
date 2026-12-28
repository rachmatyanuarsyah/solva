/**
 * AT-AUD-02 [K] — setiap aksi registry audit pernah ditulis oleh salah satu suite (kontrak
 * docs/contracts/r1a/16-kontrak-audit-ekspor.md §8). Aksi yang tidak pernah ditulis berarti kunci
 * dan nilai snapshot-nya belum pernah diperiksa.
 *
 * Hanya bermakna SESUDAH semua suite domain dan router berjalan di database yang sama.
 */
/* global process */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Pool } from 'pg';
import { AUDIT_ACTIONS } from '../../dist/index.js';

it('AT-AUD-02: setiap aksi registry pernah tercatat', async () => {
  const pool = new Pool({
    connectionString:
      process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva',
  });
  try {
    const { rows } = await pool.query(`SELECT DISTINCT action FROM audit_logs`);
    const seen = new Set(rows.map((r) => r.action));
    assert.deepEqual(
      Object.keys(AUDIT_ACTIONS).filter((a) => !seen.has(a)),
      [],
    );
  } finally {
    await pool.end();
  }
});
