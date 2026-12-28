/**
 * Konteks sesi & company untuk Admin SPA.
 *
 * ATURAN KEAMANAN (agents/frontend.md, design-system §14.1):
 * - TIDAK ADA PII di localStorage. Modul ini tidak menyentuh localStorage
 *   sama sekali; sesi hidup di cookie httpOnly yang diurus server, dan state
 *   di sini hanya salinan di memori untuk satu tab.
 * - `tenantId`/`companyId` tidak pernah dikirim sebagai input (§1.1 kontrak).
 *   Company aktif dipilih lewat `context.switchCompany`, dan server yang
 *   memverifikasi keanggotaan.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import { callProcedure, onMfaHeld } from '../lib/trpc.js';
import { R0_12_PROCEDURES } from '../lib/contracts.js';
import type { ContextMe, SwitchCompanyResult } from '../lib/contracts.js';
import { isApiError } from '../lib/errors.js';

export type SessionStatus = 'loading' | 'anonymous' | 'authenticated' | 'error';

interface SessionValue {
  readonly status: SessionStatus;
  readonly me: ContextMe | null;
  readonly error: unknown;
  readonly refresh: () => Promise<void>;
  readonly switchCompany: (companyId: string) => Promise<void>;
  readonly logout: () => Promise<void>;
  readonly hasPermission: (key: string) => boolean;
}

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { readonly children: ReactNode }): JSX.Element {
  const [status, setStatus] = useState<SessionStatus>('loading');
  const [me, setMe] = useState<ContextMe | null>(null);
  const [error, setError] = useState<unknown>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    setStatus('loading');
    setError(null);
    try {
      const result = await callProcedure<ContextMe>(R0_12_PROCEDURES.contextMe);
      if (!mounted.current) {
        return;
      }
      setMe(result);
      setStatus('authenticated');
    } catch (caught) {
      if (!mounted.current) {
        return;
      }
      setMe(null);
      // 401 = belum login. Itu bukan error layar; itu state anonim.
      if (isApiError(caught) && caught.code === 'UNAUTHORIZED') {
        setStatus('anonymous');
        setError(null);
        return;
      }
      // Router tRPC belum ada di server (R0-09/R0-10 belum mendarat). Itu bukan
      // kegagalan layar: pengguna tetap harus bisa melihat form login, dan form
      // itu akan menampilkan penolakan jujur saat dikirim. Menampilkan halaman
      // error mati di sini akan menyembunyikan SCR-001 seolah tidak dibangun.
      if (isApiError(caught) && caught.code === 'ENDPOINT_UNAVAILABLE') {
        setStatus('anonymous');
        setError(null);
        return;
      }
      setError(caught);
      setStatus('error');
    }
  }, []);

  useEffect(() => {
    void refresh();
    onMfaHeld(() => void refresh());
    return () => onMfaHeld(null);
  }, [refresh]);

  const switchCompany = useCallback(async (companyId: string): Promise<void> => {
    const result = await callProcedure<SwitchCompanyResult>(R0_12_PROCEDURES.switchCompany, {
      companyId,
    });
    setMe((current) =>
      current === null
        ? current
        : { ...current, activeCompanyId: result.companyId, permissions: result.permissions },
    );
  }, []);

  const logout = useCallback(async (): Promise<void> => {
    await callProcedure<{ ok: true }>(R0_12_PROCEDURES.logout);
    setMe(null);
    setStatus('anonymous');
  }, []);

  const hasPermission = useCallback(
    (key: string): boolean => me !== null && me.permissions.includes(key),
    [me],
  );

  const value = useMemo<SessionValue>(
    () => ({ status, me, error, refresh, switchCompany, logout, hasPermission }),
    [status, me, error, refresh, switchCompany, logout, hasPermission],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (value === null) {
    throw new Error('useSession dipakai di luar SessionProvider');
  }
  return value;
}
