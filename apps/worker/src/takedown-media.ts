/**
 * Runbook kontrak R1a `20` §2.4 — operator platform mencabut satu gambar dari publik:
 *
 *   node --env-file=.env apps/worker/dist/takedown-media.js <tenantId> <companyId> <mediaAssetId>
 *
 * Lalu purge URL yang dicetak dari CDN.
 */
import process from 'node:process';
import pg from 'pg';
import { takedownMedia } from '@solva/domain';
import { loadPublicMediaStore, loadSharedObjectStore } from '@solva/domain/storage-s3';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const [tenantId, companyId, assetId] = process.argv.slice(2);
if (![tenantId, companyId, assetId].every((v) => v !== undefined && UUID.test(v))) {
  throw new Error('Pakai: takedown-media <tenantId> <companyId> <mediaAssetId>');
}
const missing = (names: readonly string[]): never => {
  throw new Error(`Konfigurasi object storage kurang: ${names.join(', ')}`);
};
const privateStore = loadSharedObjectStore(process.env, missing);
const publicStore = loadPublicMediaStore(process.env, missing);
const url = process.env['APP_DATABASE_URL'];
if (privateStore === null || publicStore === null || url === undefined) {
  throw new Error('APP_DATABASE_URL atau object storage belum dikonfigurasi');
}
const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  const { purgeKeys } = await takedownMedia(
    pool,
    { privateStore, publicStore },
    { tenantId: tenantId as string, companyId: companyId as string },
    assetId as string,
  );
  const base = (process.env['CDN_BASE_URL'] ?? '').replace(/\/$/, '');
  process.stdout.write(
    `Dicabut. Purge dari CDN:\n${purgeKeys.map((k) => `${base}/${k}`).join('\n')}\n`,
  );
} finally {
  await pool.end();
}
