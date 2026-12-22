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
  runRelayForPendingTenants,
  type HtmlCacheInvalidator,
  type TenantRelayReport,
} from '@solva/domain';

export interface WorkerDeps {
  readonly pool: Pool;
  readonly cache: HtmlCacheInvalidator;
  readonly log?: (entry: Record<string, unknown>) => void;
}

/** Satu putaran: semua tenant dengan event jatuh tempo. */
export function runWorkerTick(deps: WorkerDeps): Promise<TenantRelayReport> {
  const transport = consumersTransport([
    (envelope) => handleHtmlCacheEvent(deps.pool, deps.cache, envelope),
  ]);
  return runRelayForPendingTenants(deps.pool, transport);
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
  const log = deps.log ?? ((e) => process.stdout.write(`${JSON.stringify(e)}\n`));
  while (!signal.aborted) {
    let busy = false;
    try {
      const r = await runWorkerTick(deps);
      busy = r.published + r.retried + r.deadLettered > 0;
      if (busy) log({ msg: 'outbox.relay', ...r });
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
