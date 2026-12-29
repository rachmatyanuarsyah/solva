/** Konfigurasi lingkungan storefront. Nilai yang salah menolak start, sama dengan api (13.2). */

type Env = Readonly<Record<string, string | undefined>>;

const DEPLOYMENT_ENVS = ['production', 'staging', 'development', 'test'];

/**
 * `true` = toko boleh di-index. Salah tulis tidak boleh diam-diam menjadi `noindex`: toko akan hilang
 * dari mesin pencari tanpa galat.
 */
export function isProduction(env: Env): boolean {
  const value = env['DEPLOYMENT_ENV']?.trim() ?? '';
  if (value === '') {
    if (env['NODE_ENV'] === 'production')
      throw new Error('DEPLOYMENT_ENV wajib disetel bila NODE_ENV=production');
    return false;
  }
  if (!DEPLOYMENT_ENVS.includes(value))
    throw new Error(`DEPLOYMENT_ENV tidak dikenal: ${value} (${DEPLOYMENT_ENVS.join('|')})`);
  return value === 'production';
}

export function publicScheme(env: Env): 'https' | 'http' {
  const production = isProduction(env);
  const raw = env['STOREFRONT_PUBLIC_SCHEME'];
  if (raw === undefined || raw === '') return production ? 'https' : 'http';
  if (raw !== 'https' && raw !== 'http')
    throw new Error('STOREFRONT_PUBLIC_SCHEME harus https atau http');
  if (raw === 'http' && production)
    throw new Error('STOREFRONT_PUBLIC_SCHEME=http tidak boleh di production');
  return raw;
}
