/**
 * SCR-003 — Pengguna, role, scope (FR-016).
 *
 * Procedure yang dibutuhkan (03-kontrak-trpc.md §5.3):
 *   membership.list, rbac.role.list, rbac.assignment.grant, rbac.assignment.revoke
 *
 * Keempatnya BELUM ada di `apps/api`, jadi layar menampilkan state "belum
 * tersedia" yang jujur. Tidak ada daftar pengguna contoh, tidak ada role
 * karangan.
 *
 * Scope mengikuti 3.1.2.3: TENANT, COMPANY, BRANCH, WAREHOUSE, OWN_RECORD.
 * Daftar scope ditampilkan sebagai label statis dari dokumen — bukan data
 * pengguna.
 */
import { useState } from 'react';
import { PROCEDURES, callProcedure } from '../lib/api.js';
import { StateView, type ScreenState } from '../ui/StateView.js';

const REQUIRED_ENDPOINTS = [
  PROCEDURES.membershipList,
  PROCEDURES.rbacRoleList,
  PROCEDURES.rbacAssignmentGrant,
  PROCEDURES.rbacAssignmentRevoke,
] as const;

/** Scope yang ditetapkan dokumen (3.1.2.3). Label statis, bukan data pengguna. */
const SCOPES = ['TENANT', 'COMPANY', 'BRANCH', 'WAREHOUSE', 'OWN_RECORD'] as const;

export function UsersScreen(): JSX.Element {
  const [state, setState] = useState<ScreenState>({ kind: 'loading' });

  async function load(): Promise<void> {
    setState({ kind: 'loading' });
    const result = await callProcedure<{ members: readonly unknown[] }>(PROCEDURES.membershipList);

    if (result.kind === 'unavailable') {
      setState({ kind: 'unavailable', message: 'Daftar pengguna belum tersedia di server.', endpoints: [...REQUIRED_ENDPOINTS] });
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
    if (result.data.members.length === 0) {
      setState({
        kind: 'empty',
        title: 'Belum ada pengguna',
        description: 'Belum ada anggota pada tenant ini. Undang pengguna pertama untuk mulai mengatur role dan scope.',
      });
      return;
    }
    setState({ kind: 'ready', children: null });
  }

  return (
    <section aria-labelledby="scr-003-title">
      <h1 className="screen__title" id="scr-003-title">
        Pengguna, role, dan scope
      </h1>
      <p className="screen__lead">Kelola anggota tenant, role yang diberikan, dan cakupan aksesnya.</p>

      <div className="card">
        <h2 className="card__title">Anggota tenant</h2>
        <StateView state={state} />
      </div>

      <div className="card">
        <h2 className="card__title">Scope yang tersedia</h2>
        <p className="state__meta">Cakupan akses yang dapat diberikan pada sebuah role (3.1.2.3).</p>
        <ul className="state__list">
          {SCOPES.map((scope) => (
            <li key={scope}>
              <span className="badge badge--muted">{scope}</span>
            </li>
          ))}
        </ul>
      </div>

      <button className="btn btn--secondary" type="button" onClick={() => void load()}>
        Muat ulang
      </button>
    </section>
  );
}
