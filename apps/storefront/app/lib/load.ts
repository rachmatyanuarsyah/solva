import { data, redirect } from 'react-router';
import type { ApiResult } from './api.server';
import type { PageResult } from './types';

/**
 * Ubah hasil API menjadi respons halaman: REDIRECT → 301, GONE → 410, NOT_FOUND → 404,
 * tenant ditangguhkan → 503 (3.1.3.1), galat lain → 502.
 */
export function unwrap<T>(result: ApiResult<T>): T {
  if (result.ok) return result.data;
  if (result.code === 'NOT_FOUND') throw data(null, { status: 404 });
  if (result.code === 'TENANT_SUSPENDED') throw data(null, { status: 503 });
  if (result.code === 'BAD_REQUEST') throw data(null, { status: 404 });
  throw data(null, { status: 502 });
}

export function page<T>(result: PageResult<T>): T {
  if (result.kind === 'FOUND') return result;
  if (result.kind === 'REDIRECT') throw redirect(result.to, 301);
  if (result.kind === 'GONE') throw data(null, { status: 410 });
  throw data(null, { status: 404 });
}

export function pageParam(url: URL): number {
  const raw = url.searchParams.get('page');
  if (raw === null) return 1;
  // Hanya bentuk kanonis: `01`, `1.0`, atau `1e0` akan membuat entri cache kembar.
  const n = /^[1-9]\d{0,3}$/.test(raw) ? Number(raw) : 0;
  if (n < 1 || n > 1000) throw data(null, { status: 404 });
  return n;
}
