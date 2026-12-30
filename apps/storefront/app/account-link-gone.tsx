/** 404 yang sama untuk tautan akun yang salah, kedaluwarsa, atau sudah dipakai (`18` §3.2). */
import { isRouteErrorResponse } from 'react-router';

export function LinkGone({ error }: { error: unknown }) {
  const status = isRouteErrorResponse(error) ? error.status : 500;
  const [title, body] =
    status === 404
      ? ['Tautan tidak berlaku', 'Tautan ini salah, kedaluwarsa, atau sudah dipakai.']
      : status === 429
        ? ['Terlalu banyak percobaan', 'Tunggu beberapa menit lalu coba lagi.']
        : ['Terjadi gangguan', 'Halaman belum dapat ditampilkan. Silakan coba lagi.'];
  return (
    <section className="status-page">
      <h1>{title}</h1>
      <p>{body}</p>
      <p>
        <a href="/akun/lupa-password">Minta tautan baru</a>
      </p>
    </section>
  );
}
