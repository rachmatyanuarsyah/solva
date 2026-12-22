/**
 * Loop worker: relay outbox lintas tenant + consumer (kontrak R0 `04`, R1a `08` §5.1).
 *
 * S2a hanya memasang consumer `storefront.cache.invalidate`. Antrean BullMQ, job
 * terjadwal, dan email menyusul (S2b/S5).
 */
import type { Pool } from 'pg';
import {
  consumersTransport,
  handleHtmlCacheEvent,
  perTickInvalidator,
  runRelayForPendingTenants,
  type HtmlCacheInvalidator,
  type TenantRelayReport,
} from '@solva/domain';

export interface WorkerDeps {
  readonly pool: Pool;
  readonly cache: HtmlCacheInvalidator;
  readonly log?: (entry: Record<string, unknown>) => void;
}

/**
 * Satu putaran: semua tenant dengan event jatuh tempo. Penghapusan cache digabung per
 * putaran (`perTickInvalidator`): N event untuk company yang sama memicu satu SCAN per
 * storefront, bukan N.
 */
export function runWorkerTick(deps: WorkerDeps, signal?: AbortSignal): Promise<TenantRelayReport> {
  const log = deps.log ?? defaultLog;
  const cache = perTickInvalidator(deps.cache);
  const transport = consumersTransport([
    (envelope) => handleHtmlCacheEvent(deps.pool, cache, envelope),
  ]);
  return runRelayForPendingTenants(deps.pool, transport, {
    ...(signal === undefined ? {} : { signal }),
    onTenantError: (tenantId, error) =>
      log({
        level: 'error',
        msg: 'outbox.relay.tenant_error',
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      }),
  });
}

function defaultLog(entry: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

/**
 * Jalankan putaran berulang sampai `signal` dibatalkan. Putaran yang kosong menunggu
 * `idleMs`; putaran yang memproses sesuatu langsung lanjut. Galat dicatat lalu dicoba
 * lagi setelah `idleMs` (relay at-least-once).
 */
export async function runWorkerLoop(
  deps: WorkerDeps,
  signal: AbortSignal,
  idleMs = 1000,
): Promise<void> {
  const log = deps.log ?? defaultLog;
  while (!signal.aborted) {
    let busy = false;
    try {
      const r = await runWorkerTick(deps, signal);
      busy = r.published + r.retried + r.deadLettered > 0;
      if (busy) log({ msg: 'outbox.relay', ...r });
      // R0 04 §4: DEAD_LETTER wajib memicu alert — dicatat level error untuk alerting log.
      if (r.deadLettered > 0) {
        log({ level: 'error', msg: 'outbox.dead_letter', count: r.deadLettered });
      }
    } catch (error) {
      log({
        msg: 'outbox.relay.error',
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!busy && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, idleMs);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true },
        );
      });
    }
  }
}
