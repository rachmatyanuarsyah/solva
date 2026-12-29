/**
 * Menjalankan dan membersihkan ekspor — kontrak R1a `16` §5.2. Dipanggil loop rekonsiliasi worker.
 * Tidak ada panggilan storage di dalam transaksi DB (AGENTS §4).
 */
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import type { Pool, PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';
import { withTenantContext } from '@solva/db';
import { SYSTEM_ACTOR_ID, forEachCompany } from '../jobs/scheduled.js';
import type { CompanyRef, JobReport } from '../jobs/scheduled.js';
import { appendEvent } from '../outbox/outbox.js';
import type { ObjectStore } from '../storage/object-store.js';
import { allowedDatasets } from './access.js';
import type { ExportDataset } from './registry.js';
import { ExportStopped, writeExport } from './write.js';
import type { ExportFileResult } from './write.js';

export const EXPORT_TEMP_PREFIX = 'solva-export-';
const MAX_ATTEMPTS = 3;
const RETRY_MINUTES = 1;
/** Lebih lama dari batas membaca (12) ditambah batas mengunggah (10). */
const CLAIM_MINUTES = 30;
const KEEP_HOURS = 24;

export interface ExportLimits {
  readonly readMs: number;
  readonly uploadMs: number;
  readonly maxBytes: number;
}
const LIMITS: ExportLimits = {
  readMs: 12 * 60_000,
  uploadMs: 10 * 60_000,
  maxBytes: 2 * 1024 ** 3,
};

export interface ExportJobOptions {
  /** `null` = bucket belum dikonfigurasi. */
  readonly store: ObjectStore | null;
  /** Proses akan berhenti: tidak mengklaim lagi, dan yang berjalan dihentikan. */
  readonly signal?: AbortSignal;
  readonly onError?: (company: CompanyRef, error: unknown) => void;
  /** Uji. */
  readonly limits?: Partial<ExportLimits>;
  readonly tempDir?: string;
  readonly afterSnapshot?: () => Promise<void>;
  readonly afterUpload?: () => Promise<void>;
}

type ErrorCode =
  'PERMISSION_REVOKED' | 'TOO_LARGE' | 'TIMEOUT' | 'STORAGE_NOT_CONFIGURED' | 'INTERNAL';

interface Claim {
  readonly id: string;
  readonly attempt: number;
  readonly requestedBy: string;
  readonly datasets: readonly ExportDataset[];
}

/** Pekerjaan yang paling lama menunggu di seluruh tenant; satu per company paling banyak. */
async function findOldest(
  pool: Pool,
  options: ExportJobOptions,
): Promise<{ company: CompanyRef; id: string } | null> {
  let oldest: { company: CompanyRef; id: string; at: Date } | null = null;
  await forEachCompany(
    pool,
    async (company) => {
      if (options.signal?.aborted === true) return 0;
      const { rows } = await withTenantContext(pool, company, (tx) =>
        tx.query<{ id: string; created_at: Date }>(
          `SELECT id, created_at FROM export_jobs
            WHERE tenant_id = $1 AND company_id = $2 AND status IN ('QUEUED', 'RUNNING')
              AND (claimed_until IS NULL OR claimed_until <= now())`,
          [company.tenantId, company.companyId],
        ),
      );
      const r = rows[0];
      if (r !== undefined && (oldest === null || r.created_at < oldest.at))
        oldest = { company, id: r.id, at: r.created_at };
      return 0;
    },
    options.onError,
  );
  return oldest;
}

async function claim(
  tx: PoolClient,
  c: CompanyRef,
  id: string,
): Promise<Claim | 'EXHAUSTED' | null> {
  const { rows } = await tx.query<{
    attempts: number;
    requested_by: string;
    datasets: ExportDataset[];
  }>(
    `SELECT attempts, requested_by, datasets FROM export_jobs
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3 AND status IN ('QUEUED', 'RUNNING')
        AND (claimed_until IS NULL OR claimed_until <= now())
        FOR UPDATE SKIP LOCKED`,
    [c.tenantId, c.companyId, id],
  );
  const r = rows[0];
  if (r === undefined) return null;
  if (r.attempts >= MAX_ATTEMPTS) {
    // Proses mati di percobaan terakhir.
    await fail(tx, id, r.attempts, 'INTERNAL');
    return 'EXHAUSTED';
  }
  await tx.query(
    `UPDATE export_jobs SET status = 'RUNNING', attempts = attempts + 1,
        claimed_until = now() + make_interval(mins => $2) WHERE id = $1`,
    [id, CLAIM_MINUTES],
  );
  return { id, attempt: r.attempts + 1, requestedBy: r.requested_by, datasets: r.datasets };
}

/** Pagar percobaan: `false` bila sudah diklaim percobaan lain atau sudah selesai [K]. */
async function fail(
  tx: PoolClient,
  id: string,
  attempt: number,
  code: ErrorCode,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE export_jobs SET status = 'FAILED', finished_at = clock_timestamp(), error_code = $3
      WHERE id = $1 AND status = 'RUNNING' AND attempts = $2`,
    [id, attempt, code],
  );
  return rowCount === 1;
}

/** `null` bila percobaan ini sudah kalah; pemenangnya yang menulis hasil. */
async function reserveObject(
  tx: PoolClient,
  c: CompanyRef,
  job: Claim,
): Promise<{ id: string; key: string } | null> {
  const { rowCount } = await tx.query(
    `SELECT 1 FROM export_jobs WHERE id = $1 AND status = 'RUNNING' AND attempts = $2 FOR UPDATE`,
    [job.id, job.attempt],
  );
  if (rowCount !== 1) return null;
  const object = {
    id: uuidv7(),
    key: `exports/${c.tenantId}/${c.companyId}/${job.id}/${String(job.attempt)}.zip`,
  };
  await tx.query(
    `INSERT INTO export_objects (id, tenant_id, company_id, export_job_id, attempt, object_key)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [object.id, c.tenantId, c.companyId, job.id, job.attempt, object.key],
  );
  return object;
}

async function finish(
  tx: PoolClient,
  c: CompanyRef,
  job: Claim,
  key: string,
  file: ExportFileResult,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE export_jobs SET status = 'READY', finished_at = t.at,
        expires_at = t.at + make_interval(hours => $3), object_key = $4, size_bytes = $5,
        row_count = $6
       FROM (SELECT clock_timestamp() AS at) t
      WHERE id = $1 AND status = 'RUNNING' AND attempts = $2`,
    [job.id, job.attempt, KEEP_HOURS, key, file.sizeBytes, file.rowCount],
  );
  if (rowCount !== 1) return false;
  await appendEvent(tx, {
    eventId: uuidv7(),
    eventName: 'export.completed',
    occurredAt: new Date(),
    tenantId: c.tenantId,
    companyId: c.companyId,
    aggregateType: 'export_job',
    aggregateId: job.id,
    correlationId: uuidv7(),
    actor: { type: 'SYSTEM', id: SYSTEM_ACTOR_ID },
    payload: { exportJobId: job.id, datasets: job.datasets, requestedBy: job.requestedBy },
  });
  return true;
}

async function deleteObject(
  pool: Pool,
  store: ObjectStore,
  c: CompanyRef,
  object: { readonly id: string; readonly key: string },
): Promise<void> {
  await store.delete(object.key);
  await withTenantContext(pool, c, async (tx) => {
    await tx.query(
      `UPDATE export_objects SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL`,
      [object.id],
    );
    await tx.query(
      `UPDATE export_jobs SET deleted_at = now()
        WHERE company_id = $1 AND object_key = $2 AND status = 'EXPIRED' AND deleted_at IS NULL`,
      [c.companyId, object.key],
    );
  });
}

async function upload(
  store: ObjectStore,
  key: string,
  path: string,
  file: ExportFileResult,
  timeoutMs: number,
  stopping: AbortSignal | undefined,
): Promise<void> {
  const body = createReadStream(path);
  const broken = new AbortController();
  let cause: unknown;
  // Tanpa listener, galat disk menjadi uncaughtException dan mematikan seluruh worker.
  body.on('error', (error) => {
    cause = error;
    broken.abort();
  });
  try {
    await store.putStream(key, body, {
      contentType: 'application/zip',
      sizeBytes: file.sizeBytes,
      md5: file.md5,
      signal: AbortSignal.any([
        AbortSignal.timeout(timeoutMs),
        broken.signal,
        ...(stopping === undefined ? [] : [stopping]),
      ]),
    });
  } catch (error) {
    throw cause ?? error;
  } finally {
    // Unggahan yang dibatalkan meninggalkan berkas terbuka; ruang disknya baru kembali bila ditutup.
    body.destroy();
  }
}

async function runClaimed(
  pool: Pool,
  c: CompanyRef,
  job: Claim,
  store: ObjectStore,
  options: ExportJobOptions,
): Promise<void> {
  const limits = { ...LIMITS, ...options.limits };
  // Tanpa konteks company: RLS menyembunyikan assignment TENANT darinya.
  const allowed = await withTenantContext(pool, { tenantId: c.tenantId }, (tx) =>
    allowedDatasets(tx, { ...c, userId: job.requestedBy }),
  );
  if (job.datasets.some((d) => !allowed.has(d))) throw new ExportStopped('PERMISSION_REVOKED');

  const dir = await mkdtemp(
    join(options.tempDir ?? tmpdir(), `${EXPORT_TEMP_PREFIX}${String(process.pid)}-`),
  );
  try {
    const path = join(dir, 'export.zip');
    const deadline = Date.now() + limits.readMs;
    const file = await withTenantContext(
      pool,
      c,
      async (tx) => {
        const step = async (): Promise<void> => {
          options.signal?.throwIfAborted();
          const left = deadline - Date.now();
          if (left <= 0) throw new ExportStopped('TIMEOUT');
          await tx.query(`SET LOCAL statement_timeout = ${String(left)}`);
        };
        await options.afterSnapshot?.();
        try {
          return await writeExport(tx, {
            company: c,
            requestedBy: job.requestedBy,
            datasets: job.datasets,
            path,
            maxBytes: limits.maxBytes,
            step,
          });
        } catch (error) {
          if (Date.now() >= deadline && !(error instanceof ExportStopped))
            throw new ExportStopped('TIMEOUT');
          throw error;
        }
      },
      'snapshot',
    );

    const object = await withTenantContext(pool, c, (tx) => reserveObject(tx, c, job));
    if (object === null) return;
    const discard = (): Promise<void> =>
      // Gagal menghapus → pembersihan jam-an.
      deleteObject(pool, store, c, object).catch((error: unknown) => options.onError?.(c, error));
    try {
      await upload(store, object.key, path, file, limits.uploadMs, options.signal);
      await options.afterUpload?.();
    } catch (error) {
      await discard();
      throw error;
    }
    // Bila `finish` melempar galat, COMMIT-nya mungkin sudah berhasil: objeknya tidak dihapus di
    // sini. Pembersihan menghapusnya bila ternyata bukan hasil `READY`.
    if (!(await withTenantContext(pool, c, (tx) => finish(tx, c, job, object.key, file))))
      await discard();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Kerjakan paling banyak satu ekspor; `true` bila ada yang dikerjakan. */
export async function runNextExport(pool: Pool, options: ExportJobOptions): Promise<boolean> {
  const next = await findOldest(pool, options);
  if (next === null || options.signal?.aborted === true) return false;
  const { company: c } = next;
  const job = await withTenantContext(pool, c, (tx) => claim(tx, c, next.id));
  if (job === null) return false;
  if (job === 'EXHAUSTED') {
    options.onError?.(c, new Error('Ekspor tidak selesai setelah percobaan terakhir'));
    return true;
  }
  const failWith = (code: ErrorCode): Promise<boolean> =>
    withTenantContext(pool, c, (tx) => fail(tx, job.id, job.attempt, code));
  try {
    if (options.store === null) {
      await failWith('STORAGE_NOT_CONFIGURED');
      options.onError?.(c, new Error('Ekspor gagal: OBJECT_STORAGE_* belum dikonfigurasi'));
    } else await runClaimed(pool, c, job, options.store, options);
  } catch (error) {
    if (error instanceof ExportStopped) await failWith(error.code);
    else if (job.attempt >= MAX_ATTEMPTS) await failWith('INTERNAL');
    else
      await withTenantContext(pool, c, (tx) =>
        tx.query(
          `UPDATE export_jobs SET claimed_until = now() + make_interval(mins => $3)
            WHERE id = $1 AND status = 'RUNNING' AND attempts = $2`,
          [job.id, job.attempt, RETRY_MINUTES],
        ),
      );
    options.onError?.(c, error);
  }
  return true;
}

/**
 * Setiap jam: `READY` yang lewat 24 jam menjadi `EXPIRED`, lalu objek yang bukan hasil `READY` dan
 * tidak sedang dikerjakan dihapus. Penghapusan yang gagal dicoba lagi jam berikutnya.
 */
export function runExportCleanup(
  pool: Pool,
  options: Pick<ExportJobOptions, 'store' | 'signal' | 'onError'>,
): Promise<JobReport> {
  const stopped = (): boolean => options.signal?.aborted === true;
  return forEachCompany(
    pool,
    async (c) => {
      if (stopped()) return 0;
      const { rows } = await withTenantContext(pool, c, async (tx) => {
        await tx.query(
          `UPDATE export_jobs SET status = 'EXPIRED'
            WHERE tenant_id = $1 AND company_id = $2 AND status = 'READY' AND expires_at <= now()`,
          [c.tenantId, c.companyId],
        );
        return tx.query<{ id: string; key: string }>(
          `SELECT o.id, o.object_key AS key
             FROM export_objects o
             JOIN export_jobs j ON j.tenant_id = o.tenant_id AND j.company_id = o.company_id
                               AND j.id = o.export_job_id
            WHERE o.tenant_id = $1 AND o.company_id = $2 AND o.deleted_at IS NULL
              AND NOT (j.status = 'READY' AND j.object_key = o.object_key)
              AND NOT (j.status = 'RUNNING' AND j.attempts = o.attempt AND j.claimed_until > now())
              -- Percobaan yang kalah masih dapat mengunggah sampai klaimnya sendiri lewat.
              AND (j.status = 'EXPIRED' OR o.created_at < now() - make_interval(mins => $3))
            ORDER BY o.created_at`,
          [c.tenantId, c.companyId, CLAIM_MINUTES],
        );
      });
      let deleted = 0;
      if (options.store === null) return 0;
      for (const object of rows) {
        if (stopped()) return deleted;
        try {
          await deleteObject(pool, options.store, c, object);
          deleted += 1;
        } catch (error) {
          options.onError?.(c, error);
        }
      }
      return deleted;
    },
    options.onError,
  );
}

/** Pid lain yang masih hidup; pid sendiri berarti sisa proses sebelumnya (pid container berulang). */
function otherAlive(pid: number): boolean {
  if (pid === process.pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM';
  }
}

/** Sisa berkas dari proses yang mati; dipanggil sekali saat worker mulai, sebelum loop berjalan. */
export async function removeStaleExportFiles(dir: string = tmpdir()): Promise<number> {
  const stale = (await readdir(dir)).filter(
    (name) =>
      name.startsWith(EXPORT_TEMP_PREFIX) &&
      !otherAlive(Number(name.slice(EXPORT_TEMP_PREFIX.length).split('-')[0])),
  );
  await Promise.all(stale.map((name) => rm(join(dir, name), { recursive: true, force: true })));
  return stale.length;
}
