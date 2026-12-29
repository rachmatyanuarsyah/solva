/**
 * Detail pesanan (SCR-012): sumber kunjungan, bukti persetujuan pelacakan, dan pencatatan
 * penarikannya oleh staf — kontrak R1a `17` §3.4, §6. Izin ditegakkan server.
 */
import { useState } from 'react';
import type { OrderDetail } from '../lib/contracts-orders.js';
import {
  ANALYTICS_PROCEDURES,
  choiceText,
  noticeText,
  sourceRows,
} from '../lib/contracts-analytics.js';
import type { OrderConsentEvidence } from '../lib/contracts-analytics.js';
import { formatDateTime } from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { AsyncBoundary } from '../components/states.js';
import { ConfirmBar, Field } from '../components/form.js';

export function OrderAttribution({
  order,
  timeZone,
  onChanged,
}: {
  readonly order: OrderDetail;
  readonly timeZone: string;
  readonly onChanged: () => void;
}): JSX.Element | null {
  const { hasPermission } = useSession();
  const [evidence, setEvidence] = useState(false);
  const { source, trackingConsent } = order;
  if (source === null && trackingConsent === null) return null;
  return (
    <div className="stack-sm">
      <h3 className="card-title">Sumber kunjungan dan persetujuan</h3>
      {source !== null && (
        <dl className="grid-2 small">
          {sourceRows(source).map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {trackingConsent !== null && (
        <p className="small">
          {trackingConsent === 'GRANTED'
            ? 'Customer menyetujui pelacakan untuk pesanan ini.'
            : 'Persetujuan pelacakan untuk pesanan ini sudah ditarik.'}
        </p>
      )}
      {trackingConsent !== null && hasPermission('analytics.consent.read') && (
        <div className="row">
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={evidence}
            onClick={() => setEvidence(!evidence)}
          >
            {evidence ? 'Tutup bukti persetujuan' : 'Lihat bukti persetujuan'}
          </button>
        </div>
      )}
      {evidence && <ConsentEvidence key={trackingConsent} orderId={order.id} timeZone={timeZone} />}
      {trackingConsent === 'GRANTED' && hasPermission('customer.manage') && (
        <WithdrawConsentPanel orderId={order.id} onDone={onChanged} />
      )}
    </div>
  );
}

function ConsentEvidence({
  orderId,
  timeZone,
}: {
  readonly orderId: string;
  readonly timeZone: string;
}): JSX.Element {
  const q = useQueryProcedure<OrderConsentEvidence>(ANALYTICS_PROCEDURES.consentForOrder, {
    orderId,
  });
  return (
    <AsyncBoundary
      loading={q.loading && q.data === null}
      error={q.error}
      isEmpty={q.data?.records.length === 0}
      emptyTitle="Belum ada catatan"
      emptyText="Tidak ada catatan persetujuan untuk pesanan ini."
      onRetry={q.reload}
    >
      {q.data !== null && (
        <>
          <p className="small">Saat checkout: {choiceText(q.data.atCheckout)}.</p>
          <ul className="small">
            {q.data.records.map((r) => (
              <li key={r.grantedAt}>
                {formatDateTime(r.grantedAt, timeZone)}
                {r.endedAt === null ? '' : ` sampai ${formatDateTime(r.endedAt, timeZone)}`} —{' '}
                {choiceText(r.categories)} · versi {r.policyVersion}
                <details>
                  <summary>Teks yang ditampilkan</summary>
                  {noticeText(r.notice).map((line, i) => (
                    <p key={i}>{line}</p>
                  ))}
                  <p className="muted mono">SHA-256 {r.noticeHash}</p>
                </details>
              </li>
            ))}
          </ul>
        </>
      )}
    </AsyncBoundary>
  );
}

function WithdrawConsentPanel({
  orderId,
  onDone,
}: {
  readonly orderId: string;
  readonly onDone: () => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const mutation = useMutationProcedure<
    { orderId: string; reason: string },
    { orderId: string; withdrawn: boolean }
  >(ANALYTICS_PROCEDURES.consentWithdrawForOrder, { idempotent: true });
  if (!open) {
    return (
      <div className="row">
        <button type="button" className="btn btn-sm" onClick={() => setOpen(true)}>
          Catat penarikan persetujuan
        </button>
      </div>
    );
  }
  const valid = reason.trim().length >= 3 && reason.trim().length <= 500;
  return (
    <div className="stack-sm">
      <Field
        id="consent-reason"
        label="Alasan penarikan"
        hint="3–500 karakter, mis. customer meminta lewat WhatsApp. Audit log hanya mencatat panjangnya."
        error={mutation.error}
      >
        <textarea
          id="consent-reason"
          className="input"
          rows={2}
          maxLength={500}
          value={reason}
          onChange={(e) => {
            mutation.resetKey();
            setReason(e.target.value);
          }}
        />
      </Field>
      <ConfirmBar
        title="Catat penarikan persetujuan customer ini?"
        tone="danger"
        impact={[
          'Pesanan ini dan pesanan lain dari browser yang sama tidak lagi dikirim ke platform iklan dan analytics.',
          'Data pelacakan dan sumber kunjungannya dihapus dari pesanan itu.',
          'Data yang sudah terkirim tidak dapat ditarik kembali.',
          'Tidak dapat diurungkan.',
        ]}
        confirmLabel="Catat penarikan"
        pendingLabel="Mencatat…"
        pending={mutation.pending}
        confirmDisabled={!valid}
        error={mutation.error}
        fields={['reason']}
        onConfirm={() => {
          void mutation.run({ orderId, reason: reason.trim() }).then((r) => {
            if (r !== null) onDone();
          });
        }}
        onCancel={() => setOpen(false)}
      />
    </div>
  );
}
