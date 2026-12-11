/**
 * Pembacaan `DATABASE_URL` tanpa pustaka tambahan.
 * Tidak ada kredensial di kode: nilai hanya diambil dari environment.
 */
import type { Result } from '@solva/shared';
import { err, ok } from '@solva/shared';

export interface DatabaseConfig {
  readonly connectionString: string;
  readonly poolMax: number;
  readonly statementTimeoutMs: number;
}

const DEFAULT_POOL_MAX = 10;
const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;

function parsePositiveInteger(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadDatabaseConfig(
  env: NodeJS.ProcessEnv = process.env,
): Result<DatabaseConfig, string> {
  const connectionString = env['DATABASE_URL']?.trim();
  if (connectionString === undefined || connectionString === '') {
    return err('DATABASE_URL belum di-set (lihat .env.example)');
  }
  if (
    !connectionString.startsWith('postgres://') &&
    !connectionString.startsWith('postgresql://')
  ) {
    return err('DATABASE_URL harus berawalan postgres:// atau postgresql://');
  }

  return ok({
    connectionString,
    poolMax: parsePositiveInteger(env['DATABASE_POOL_MAX'], DEFAULT_POOL_MAX),
    statementTimeoutMs: parsePositiveInteger(
      env['DATABASE_STATEMENT_TIMEOUT_MS'],
      DEFAULT_STATEMENT_TIMEOUT_MS,
    ),
  });
}
