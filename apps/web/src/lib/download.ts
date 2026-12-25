/** Simpan hasil ekspor CSV sebagai berkas. */
export function download(result: { readonly filename: string; readonly content: string }): void {
  const blob = new Blob([result.content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = result.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Ditunda: sebagian browser membatalkan unduhan bila URL dicabut segera.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
