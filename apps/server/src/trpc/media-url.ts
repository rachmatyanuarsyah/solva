/** URL pratinjau gambar di admin; tanpa `CDN_BASE_URL`, layar hanya menampilkan status. */
export function mediaPreviewUrl(previewKey: string | null): string | null {
  const base = (process.env['CDN_BASE_URL'] ?? '').replace(/\/$/, '');
  if (base === '' || previewKey === null) return null;
  return `${base}/${previewKey.split('/').map(encodeURIComponent).join('/')}`;
}
