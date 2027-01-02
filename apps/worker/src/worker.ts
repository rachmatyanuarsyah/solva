/**
 * Loop worker: relay outbox lintas tenant + consumer (kontrak R0 `04`, R1a `08` §5.1).
 *
 * Consumer: `storefront.cache.invalidate` (S2a), notifikasi email (S5c, kontrak R1a `10` §7.1),
 * dan antrean analytics (S11, `17` §5.1). Antrean BullMQ belum dipakai di R1a.
 */
import type { Pool } from 'pg';
import {
  handleNotificationEvent,
  runAccessRequestPruneJob,
  runDomainActivationJob,
  runDomainReverifyJob,
  runDomainVerifyJob,
  runNotificationSendJob,
  runPaymentReminderJob,
  runExpiredRatioJob,
  runOrderCompletionJob,
  runPassThroughClosureJob,
  runPaymentExpiryJob,
  runReconciliationJob,
  runReviewSlaJob,
  runExportCleanup,
  runAnalyticsDeliveries,
  runMediaProcessingJob,
  type MediaProcessingDeps,
  runIdentityErasureJob,
  handleAnalyticsEvent,
  runNextExport,
  runShipmentAutoDeliverJob,
  consumersTransport,
  handleHtmlCacheEvent,
  perTickInvalidator,
  runRelayForPendingTenants,
  type AnalyticsConfig,
  type AnalyticsDeliveryDeps,
  type CustomDomainConfig,
  type TlsProbe,
  type HtmlCacheInvalidator,
  type NotificationSendDeps,
  type ObjectStore,
  type TenantRelayReport,
} from '@solva/domain';

export interface WorkerDeps {
  readonly pool: Pool;
  readonly cache: HtmlCacheInvalidator;
  readonly log?: (entry: Record<string, unknown>) => void;
  /** Job terjadwal (kontrak R1a 10 §9); default `DEFAULT_SCHEDULED_JOBS`. */
  readonly jobs?: readonly ScheduledJob[];
  /** Notifikasi email (10 §7.1); tanpa ini consumer notifikasi tidak dipasang. */
  readonly notifications?: { readonly identityKey: Buffer };
  /** Rekonsiliasi (15 §4): loop dan pool sendiri; tanpa ini tidak dijalankan. */
  readonly reconciliationPool?: Pool;
  /** Bucket ekspor (16 §5.2); `null` = belum dikonfigurasi, ekspor berakhir gagal. */
  readonly exportStore?: ObjectStore | null;
  /** Antrean `purchase`/`refund` (17 §5.1); tanpa ini event analytics tidak diantre. */
  readonly analytics?: Pick<AnalyticsConfig, 'environment'>;
  /** Pengiriman ke platform: loop dan pool sendiri; tanpa ini antrean menunggu. */
  readonly analyticsDelivery?: {
    readonly pool: Pool;
    readonly deps: Omit<AnalyticsDeliveryDeps, 'signal' | 'onError'>;
  };
  /** Rendition gambar (20 §2.3): loop dan pool sendiri; tanpa ini asset tetap `PENDING`. */
  readonly media?: {
    readonly pool: Pool;
    readonly deps: Omit<MediaProcessingDeps, 'signal' | 'onError'>;
  };
  /** Domain custom (19 §3–§6): loop dan pool sendiri; tanpa ini tidak dijalankan. */
  readonly domains?: {
    readonly pool: Pool;
    readonly config: CustomDomainConfig & { ipv4: string };
    readonly probe: TlsProbe;
  };
}

/**
 * Job terjadwal di loop worker (kontrak R1a `10` §9, architecture 7.7.4). BullMQ belum
 * dipakai di R1a; tepat sekali dijamin lock baris + idempotency di dalam job, sehingga
 * beberapa proses worker boleh berjalan bersamaan.
 */
export interface ScheduledJob {
  readonly name: string;
  readonly everyMs: number;
  readonly run: (pool: Pool, log: (entry: Record<string, unknown>) => void) => Promise<unknown>;
}

function companyErrorLogger(
  job: string,
  log: (entry: Record<string, unknown>) => void,
): (company: { tenantId: string; companyId: string }, error: unknown) => void {
  return (company, error) =>
    log({
      level: 'error',
      msg: `job.${job}.company_error`,
      tenantId: company.tenantId,
      companyId: company.companyId,
      error: error instanceof Error ? error.message : String(error),
    });
}

function orderErrorLogger(
  job: string,
  log: (entry: Record<string, unknown>) => void,
): (company: { tenantId: string; companyId: string }, orderId: string, error: unknown) => void {
  return (company, orderId, error) =>
    log({
      level: 'error',
      msg: `job.${job}.order_error`,
      tenantId: company.tenantId,
      companyId: company.companyId,
      orderId,
      error: error instanceof Error ? error.message : String(error),
    });
}

export const DEFAULT_SCHEDULED_JOBS: readonly ScheduledJob[] = [
  // S2b (18 §2): permintaan tautan akun dihapus 7 hari sesudah dibuat.
  {
    name: 'customer.access.prune',
    everyMs: 24 * 60 * 60_000,
    run: (pool, log) =>
      runAccessRequestPruneJob(pool, {
        onError: companyErrorLogger('customer.access.prune', log),
      }),
  },
  // S5b (10 §6.1): expiry + penutupan jendela late payment setiap menit.
  {
    name: 'payment.expiry',
    everyMs: 60_000,
    run: (pool, log) =>
      runPaymentExpiryJob(pool, {
        onError: companyErrorLogger('payment.expiry', log),
        onOrderError: orderErrorLogger('payment.expiry', log),
      }),
  },
  // S7b (11 §8.4, §8.6): anggapan terkirim, lalu penyelesaian order, setiap jam.
  {
    name: 'shipment.auto_deliver',
    everyMs: 60 * 60_000,
    run: (pool, log) =>
      runShipmentAutoDeliverJob(pool, {
        onError: companyErrorLogger('shipment.auto_deliver', log),
        onOrderError: orderErrorLogger('shipment.auto_deliver', log),
      }),
  },
  {
    name: 'order.complete',
    everyMs: 60 * 60_000,
    run: (pool, log) =>
      runOrderCompletionJob(pool, {
        onError: companyErrorLogger('order.complete', log),
        onOrderError: orderErrorLogger('order.complete', log),
      }),
  },
  // S8b (13 §7.3): sisa titipan ongkir order yang selesai menjadi surplus, setiap jam.
  {
    name: 'shipping.closePassThrough',
    everyMs: 60 * 60_000,
    run: (pool, log) =>
      runPassThroughClosureJob(pool, {
        onError: companyErrorLogger('shipping.closePassThrough', log),
        onOrderError: orderErrorLogger('shipping.closePassThrough', log),
      }),
  },
  // S5b (10 §6.4): alert rasio order kedaluwarsa setiap jam.
  {
    name: 'storefront.expired_ratio',
    everyMs: 60 * 60_000,
    run: (pool, log) =>
      runExpiredRatioJob(pool, { onError: companyErrorLogger('storefront.expired_ratio', log) }),
  },
  // S11 (17 §5.5): identitas pelacakan dikosongkan 180 hari sesudah order dibuat, setiap hari.
  {
    name: 'analytics.identity_erasure',
    everyMs: 24 * 60 * 60_000,
    run: (pool, log) =>
      runIdentityErasureJob(pool, {
        onError: companyErrorLogger('analytics.identity_erasure', log),
      }),
  },
  {
    name: 'payment.review_sla',
    everyMs: 15 * 60_000,
    run: (pool, log) =>
      runReviewSlaJob(pool, {
        onError: (company, error) =>
          log({
            level: 'error',
            msg: 'job.payment.review_sla.company_error',
            tenantId: company.tenantId,
            companyId: company.companyId,
            error: error instanceof Error ? error.message : String(error),
          }),
      }),
  },
];

/**
 * Job notifikasi (kontrak R1a `10` §7.1, §9): kirim setiap 30 detik (lease per baris membuat
 * worker paralel aman), pengingat bayar setiap 15 menit.
 */
export function notificationJobs(deps: Omit<NotificationSendDeps, 'onError'>): ScheduledJob[] {
  return [
    {
      name: 'notification.send',
      everyMs: 30_000,
      run: (pool, log) =>
        runNotificationSendJob(pool, {
          ...deps,
          onError: companyErrorLogger('notification.send', log),
        }),
    },
    {
      name: 'notification.payment_reminder',
      everyMs: 15 * 60_000,
      run: (pool, log) =>
        runPaymentReminderJob(pool, {
          identityKey: deps.secrets.identityKey,
          onError: companyErrorLogger('notification.payment_reminder', log),
        }),
    },
  ];
}

/** Job domain custom (kontrak R1a `19` §3, §4, §6). */
export function domainJobs(
  domains: NonNullable<WorkerDeps['domains']>,
  signal?: AbortSignal,
): ScheduledJob[] {
  const options = (job: string, log: (entry: Record<string, unknown>) => void) => ({
    onError: companyErrorLogger(job, log),
    ...(signal === undefined ? {} : { signal }),
  });
  return [
    {
      name: 'storefront.domain.verify',
      everyMs: 15 * 60_000,
      run: (pool, log) =>
        runDomainVerifyJob(pool, domains.config, options('storefront.domain.verify', log)),
    },
    {
      name: 'storefront.domain.activate',
      everyMs: 60_000,
      run: (pool, log) =>
        runDomainActivationJob(
          pool,
          domains.config,
          domains.probe,
          options('storefront.domain.activate', log),
        ),
    },
    {
      name: 'storefront.domain.reverify',
      everyMs: 24 * 60 * 60_000,
      run: (pool, log) =>
        runDomainReverifyJob(pool, domains.config, {
          ...options('storefront.domain.reverify', log),
          onUnregisteredPrimary: (c, domain) =>
            log({
              level: 'error',
              msg: 'job.storefront.domain.reverify.turnstile_missing',
              tenantId: c.tenantId,
              companyId: c.companyId,
              domain,
            }),
        }),
    },
  ];
}

/** Jalankan job yang jatuh tempo; `nextRun` disimpan pemanggil. Galat job dicatat, tidak dilempar. */
export async function runDueJobs(
  deps: WorkerDeps,
  nextRun: Map<string, number>,
  now: number = Date.now(),
): Promise<void> {
  const log = deps.log ?? defaultLog;
  for (const job of deps.jobs ?? DEFAULT_SCHEDULED_JOBS) {
    const due = nextRun.get(job.name) ?? 0;
    if (now < due) continue;
    nextRun.set(job.name, now + job.everyMs);
    try {
      const report = await job.run(deps.pool, log);
      log({ msg: `job.${job.name}`, report });
    } catch (error) {
      log({
        level: 'error',
        msg: `job.${job.name}.error`,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Satu putaran: semua tenant dengan event jatuh tempo. Penghapusan cache digabung per
 * putaran (`perTickInvalidator`): N event untuk company yang sama memicu satu SCAN per
 * storefront, bukan N.
 */
export function runWorkerTick(deps: WorkerDeps, signal?: AbortSignal): Promise<TenantRelayReport> {
  const log = deps.log ?? defaultLog;
  const cache = perTickInvalidator(deps.cache);
  const { notifications, analytics } = deps;
  // Notifikasi lebih dulu: Redis yang mati (consumer cache gagal → event diulang) tidak
  // menunda email; consumer notifikasi idempotent saat event diulang (review #158).
  const transport = consumersTransport([
    ...(notifications === undefined
      ? []
      : [
          (envelope: Parameters<typeof handleNotificationEvent>[2]) =>
            handleNotificationEvent(deps.pool, notifications.identityKey, envelope),
        ]),
    ...(analytics === undefined
      ? []
      : [
          (envelope: Parameters<typeof handleAnalyticsEvent>[2]) =>
            handleAnalyticsEvent(deps.pool, analytics, envelope),
        ]),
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

const RECONCILIATION_IDLE_MS = 15_000;
const EXPORT_CLEANUP_MS = 60 * 60_000;

/** Tunggu `ms`, atau sampai dibatalkan. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Loop rekonsiliasi (kontrak R1a `15` §4) dan ekspor (`16` §5.2), berjalan di samping loop utama
 * supaya pekerjaan yang lama tidak menunda kedaluwarsa pesanan atau email. Setiap putaran: seluruh
 * antrean rekonsiliasi, lalu paling banyak satu ekspor.
 */
export async function runReconciliationLoop(
  pool: Pool,
  log: (entry: Record<string, unknown>) => void,
  signal: AbortSignal,
  exportStore: ObjectStore | null = null,
  idleMs = RECONCILIATION_IDLE_MS,
): Promise<void> {
  const invalid = new Set<string>();
  const exportOptions = {
    store: exportStore,
    signal,
    onError: companyErrorLogger('export', log),
  };
  let nextCleanup = 0;
  while (!signal.aborted) {
    try {
      const report = await runReconciliationJob(pool, {
        signal,
        onError: companyErrorLogger('inventory.reconciliation', log),
        // Sekali per proses, bukan setiap putaran.
        onInvalidSchedule: (c) => {
          if (invalid.has(c.companyId)) return;
          invalid.add(c.companyId);
          log({ level: 'error', msg: 'job.inventory.reconciliation.invalid_schedule', ...c });
        },
      });
      if (report.processed + report.failures > 0)
        log({ msg: 'job.inventory.reconciliation', report });
    } catch (error) {
      log({
        level: 'error',
        msg: 'job.inventory.reconciliation.error',
        error: error instanceof Error ? error.message : String(error),
      });
    }
    let exported = false;
    try {
      if (Date.now() >= nextCleanup) {
        nextCleanup = Date.now() + EXPORT_CLEANUP_MS;
        const report = await runExportCleanup(pool, exportOptions);
        if (report.processed + report.failures > 0) log({ msg: 'job.export.cleanup', report });
      }
      exported = await runNextExport(pool, exportOptions);
      if (exported) log({ msg: 'job.export' });
    } catch (error) {
      log({
        level: 'error',
        msg: 'job.export.error',
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // Antrean ekspor berikutnya langsung dikerjakan, sesudah rekonsiliasi diperiksa lagi.
    if (!exported) await pause(idleMs, signal);
  }
}

const ANALYTICS_IDLE_MS = 15_000;

/**
 * Loop pengiriman analytics (kontrak R1a `17` §5.1), terpisah dari loop lain supaya platform yang diam
 * tidak menunda kedaluwarsa pesanan atau email [K].
 */
export async function runAnalyticsLoop(
  delivery: NonNullable<WorkerDeps['analyticsDelivery']>,
  log: (entry: Record<string, unknown>) => void,
  signal: AbortSignal,
  idleMs = ANALYTICS_IDLE_MS,
): Promise<void> {
  while (!signal.aborted) {
    try {
      const report = await runAnalyticsDeliveries(delivery.pool, {
        ...delivery.deps,
        signal,
        onError: companyErrorLogger('analytics.delivery', log),
      });
      if (Object.values(report).some((n) => n > 0)) log({ msg: 'job.analytics.delivery', report });
    } catch (error) {
      log({
        level: 'error',
        msg: 'job.analytics.delivery.error',
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await pause(idleMs, signal);
  }
}

const MEDIA_IDLE_MS = 5_000;

/**
 * Loop pengolahan gambar, terpisah supaya encode yang lama tidak menunda kedaluwarsa pesanan
 * atau email. Satu gambar pada satu waktu.
 */
export async function runMediaLoop(
  media: NonNullable<WorkerDeps['media']>,
  log: (entry: Record<string, unknown>) => void,
  signal: AbortSignal,
  idleMs = MEDIA_IDLE_MS,
): Promise<void> {
  while (!signal.aborted) {
    let busy = false;
    try {
      const report = await runMediaProcessingJob(media.pool, {
        ...media.deps,
        signal,
        onError: companyErrorLogger('media.process', log),
      });
      busy = report.processed > 0;
      if (busy || report.failures > 0) log({ msg: 'job.media.process', ...report });
    } catch (error) {
      log({
        level: 'error',
        msg: 'job.media.process.error',
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // Selama masih ada antrean, langsung lanjut.
    if (!busy) await pause(idleMs, signal);
  }
}

const DOMAIN_IDLE_MS = 15_000;

/**
 * Loop domain custom, terpisah dari loop utama supaya DNS atau sertifikat yang lambat tidak
 * menunda kedaluwarsa pesanan atau email.
 */
export async function runDomainLoop(
  deps: WorkerDeps,
  domains: NonNullable<WorkerDeps['domains']>,
  signal: AbortSignal,
  idleMs = DOMAIN_IDLE_MS,
): Promise<void> {
  const jobs = domainJobs(domains, signal);
  const nextRun = new Map<string, number>();
  while (!signal.aborted) {
    await runDueJobs({ ...deps, pool: domains.pool, jobs }, nextRun);
    await pause(idleMs, signal);
  }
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
  const reconciliation =
    deps.reconciliationPool === undefined
      ? Promise.resolve()
      : runReconciliationLoop(
          deps.reconciliationPool,
          deps.log ?? defaultLog,
          signal,
          deps.exportStore ?? null,
        );
  const analytics =
    deps.analyticsDelivery === undefined
      ? Promise.resolve()
      : runAnalyticsLoop(deps.analyticsDelivery, deps.log ?? defaultLog, signal);
  const domains =
    deps.domains === undefined ? Promise.resolve() : runDomainLoop(deps, deps.domains, signal);
  const media =
    deps.media === undefined
      ? Promise.resolve()
      : runMediaLoop(deps.media, deps.log ?? defaultLog, signal);
  await Promise.all([runMainLoop(deps, signal, idleMs), reconciliation, analytics, domains, media]);
}

async function runMainLoop(deps: WorkerDeps, signal: AbortSignal, idleMs: number): Promise<void> {
  const log = deps.log ?? defaultLog;
  const nextRun = new Map<string, number>();
  while (!signal.aborted) {
    await runDueJobs(deps, nextRun);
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
      await pause(idleMs, signal);
    }
  }
}
