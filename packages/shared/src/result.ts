/**
 * Tipe hasil eksplisit, supaya kegagalan yang bisa diduga tidak dilempar
 * sebagai exception (lihat docs/contracts/r0/03-kontrak-trpc.md §2 untuk
 * bentuk error aplikasi).
 */

export type Ok<T> = { readonly ok: true; readonly value: T };
export type Err<E> = { readonly ok: false; readonly error: E };

export type Result<T, E = string> = Ok<T> | Err<E>;

export function ok<T>(value: T): Ok<T> {
  return { ok: true, value };
}

export function err<E>(error: E): Err<E> {
  return { ok: false, error };
}

export function isOk<T, E>(result: Result<T, E>): result is Ok<T> {
  return result.ok;
}

export function isErr<T, E>(result: Result<T, E>): result is Err<E> {
  return !result.ok;
}

/** Ambil nilai, atau lempar bila gagal. Hanya untuk kasus yang benar-benar tidak bisa gagal. */
export function unwrap<T, E>(result: Result<T, E>): T {
  if (result.ok) {
    return result.value;
  }
  throw new Error(typeof result.error === 'string' ? result.error : 'Result tidak berisi nilai');
}
