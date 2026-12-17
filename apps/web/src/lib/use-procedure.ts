/**
 * Hook pemanggilan procedure untuk layar R1a.
 *
 * - `useQueryProcedure`: memuat data, membatalkan request lama saat input
 *   berubah, dan memberi `reload`. State-nya persis tiga: loading, error, data.
 * - `useMutationProcedure`: satu kunci idempotency per "niat" submit. Kunci
 *   yang sama dipakai ulang saat percobaan gagal karena jaringan/server (replay
 *   aman di server), dan diganti hanya setelah sukses atau saat input berubah
 *   lewat `resetKey`. Tombol dinonaktifkan selama request berjalan (§14.1).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { callProcedure } from './trpc.js';
import { newIdempotencyKey } from './format.js';

export interface QueryState<T> {
  readonly loading: boolean;
  readonly error: unknown;
  readonly data: T | null;
  readonly reload: () => void;
}

export function useQueryProcedure<T>(path: string, input: unknown, enabled = true): QueryState<T> {
  const [state, setState] = useState<{ loading: boolean; error: unknown; data: T | null }>({
    loading: enabled,
    error: null,
    data: null,
  });
  const [nonce, setNonce] = useState(0);
  const serialized = JSON.stringify(input ?? {});

  useEffect(() => {
    if (!enabled) {
      setState({ loading: false, error: null, data: null });
      return undefined;
    }
    const controller = new AbortController();
    setState((prev) => ({ ...prev, loading: true, error: null }));
    callProcedure<T>(path, JSON.parse(serialized) as unknown, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setState({ loading: false, error: null, data });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({ loading: false, error, data: null });
      });
    return () => controller.abort();
  }, [path, serialized, enabled, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { ...state, reload };
}

export interface MutationState<TInput, TResult> {
  readonly pending: boolean;
  readonly error: unknown;
  readonly run: (input: TInput) => Promise<TResult | null>;
  readonly resetKey: () => void;
  readonly clearError: () => void;
}

export function useMutationProcedure<TInput, TResult>(
  path: string,
  options: { readonly idempotent: boolean },
): MutationState<TInput, TResult> {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const keyRef = useRef<string>(newIdempotencyKey());
  const inflight = useRef(false);

  const run = useCallback(
    async (input: TInput): Promise<TResult | null> => {
      if (inflight.current) return null;
      inflight.current = true;
      setPending(true);
      setError(null);
      try {
        const result = await callProcedure<TResult>(
          path,
          input,
          options.idempotent ? { idempotencyKey: keyRef.current } : {},
        );
        keyRef.current = newIdempotencyKey();
        return result;
      } catch (caught) {
        setError(caught);
        return null;
      } finally {
        inflight.current = false;
        setPending(false);
      }
    },
    [path, options.idempotent],
  );

  const resetKey = useCallback(() => {
    keyRef.current = newIdempotencyKey();
  }, []);
  const clearError = useCallback(() => setError(null), []);

  return { pending, error, run, resetKey, clearError };
}
