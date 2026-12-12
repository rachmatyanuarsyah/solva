/**
 * SCR-002 — Dashboard "perlu tindakan" + company switcher (FR-017, FR-070).
 *
 * Procedure yang dibutuhkan (03-kontrak-trpc.md §5.3):
 *   context.me, context.switchCompany
 *
 * Keduanya BELUM ada di `apps/api`, jadi layar menampilkan state "belum
 * tersedia" yang jujur. Tidak ada angka contoh, tidak ada daftar "perlu
 * tindakan" karangan.
 *
 * Catatan: `context.me` mengembalikan `singleOwnerWarning` (FR-014) — peringatan
 * bila tenant hanya punya satu Owner aktif. Peringatan itu ditampilkan apa
 * adanya dari server, bukan dikarang di klien.
 */
import { useState } from 'react';
import { PROCEDURES, callProcedure } from '../lib/api.js';
import { StateView, type ScreenState } from '../ui/StateView.js';

interface ContextMe {
  readonly user: { readonly displayName: string };
  readonly tenant: { readonly name: string };
  readonly companies: readonly { readonly id: string; readonly displayName: string }[];
  readonly activeCompanyId: string | null;
  readonly permissions: readonly string[];
  readonly mfaSatisfied: boolean;
  readonly singleOwnerWarning: boolean;
}

const REQUIRED_ENDPOINTS = [PROCEDURES.contextMe, PROCEDURES.contextSwitchCompany] as const;

export function DashboardScreen(): JSX.Element {
  const [state, setState] = useState<ScreenState>({ kind: 'loading' });
  const [context, setContext] = useState<ContextMe | null>(null);
  const [switching, setSwitching] = useState(false);

  async function load(): Promise<void> {
    setState({ kind: 'loading' });
    const result = await callProcedure<ContextMe>(PROCEDURES.contextMe);

    if (result.kind === 'unavailable') {
      setState({ kind: 'unavailable', message: 'Konteks pengguna belum tersedia di server.', endpoints: [...REQUIRED_ENDPOINTS] });
      return;
    }
    if (result.kind === 'denied') {
      setState({ kind: 'denied', message: result.error.message });
      return;
    }
    if (result.kind === 'error') {
      setState({ kind: 'error', message: result.error.message, correlationId: result.error.correlationId, onRetry: () => void load() });
      return;
    }

    setContext(result.data);
    if (result.data.companies.length === 0) {
      setState({
        kind: 'empty',
        title: 'Belum ada company',
        description: 'Akun Anda belum terhubung ke company mana pun. Minta administrator tenant menambahkan Anda ke sebuah company.',
      });
      return;
    }
    setState({ kind: 'ready', children: null });
  }

  async function switchCompany(companyId: string): Promise<void> {
    setSwitching(true);
    const result = await callProcedure(PROCEDURES.contextSwitchCompany, { companyId });
    setSwitching(false);

    if (result.kind === 'unavailable') {
      setState({ kind: 'unavailable', message: 'Pindah company belum tersedia di server.', endpoints: [...REQUIRED_ENDPOINTS] });
      return;
    }
    if (result.kind === 'denied') {
      setState({ kind: 'denied', message: result.error.message });
      return;
    }
    if (result.kind === 'error') {
      setState({ kind: 'error', message: result.error.message, correlationId: result.error.correlationId, onRetry: () => void switchCompany(companyId) });
      return;
    }
    await load();
  }

  return (
    <section aria-labelledby="scr-002-title">
      <h1 className="screen__title" id="scr-002-title">
        Dashboard
      </h1>
      <p className="screen__lead">Ringkasan yang perlu tindakan dan pilihan company aktif.</p>

      {context !== null && context.singleOwnerWarning && (
        <div className="banner banner--warning" role="status">
          Tenant ini hanya memiliki satu Owner aktif. Tambahkan Owner kedua agar akses tidak bergantung pada satu orang.
        </div>
      )}

      {context !== null && context.companies.length > 0 && (
        <div className="card">
          <h2 className="card__title">Company aktif</h2>
          <div className="switcher">
            <label className="switcher__label" htmlFor="company-switcher">
              Company
            </label>
            <select
              className="switcher__select"
              id="company-switcher"
              value={context.activeCompanyId ?? ''}
              disabled={switching}
              onChange={(event) => void switchCompany(event.target.value)}
            >
              {context.companies.map((company) => (
                <option key={company.id} value={company.id}>
                  {company.displayName}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      <div className="card">
        <h2 className="card__title">Perlu tindakan</h2>
        <StateView state={state} />
      </div>

      <button className="btn btn--secondary" type="button" onClick={() => void load()}>
        Muat ulang
      </button>
    </section>
  );
}
