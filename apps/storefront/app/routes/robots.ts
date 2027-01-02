import type { Route } from './+types/robots';

/**
 * User-agent crawler AI, dari dokumentasi resmi operatornya (dicek 2027-01-02). Crawler mesin
 * pencari biasa tidak termasuk. Pengambilan atas permintaan pengguna (`ChatGPT-User`,
 * `Perplexity-User`, `meta-externalfetcher`) dapat mengabaikan robots.txt.
 */
const AI_CRAWLERS = [
  'GPTBot',
  'OAI-SearchBot',
  'ChatGPT-User',
  'ClaudeBot',
  'Claude-SearchBot',
  'Claude-User',
  'PerplexityBot',
  'Perplexity-User',
  'Google-Extended',
  'Applebot-Extended',
  'meta-externalagent',
  'meta-externalfetcher',
  'CCBot',
];

/** robots.txt template (15.4). `/cari` tidak di-disallow supaya `noindex, follow` terbaca. */
export async function loader({ context }: Route.LoaderArgs) {
  const shell = context.noindex
    ? null
    : await context.api
        .call<{ blockAiCrawlers: boolean }>(context.host, 'content.shell')
        .catch(() => ({ ok: false as const, code: 'UNREACHABLE' }));
  // Tanpa jawaban, pilihan tenant tidak diketahui: minta crawler mencoba lagi.
  if (shell !== null && !shell.ok && shell.code !== 'NOT_FOUND') {
    return new Response('', { status: 503 });
  }
  const blockAi = shell?.ok === true && shell.data.blockAiCrawlers;
  const body = context.noindex
    ? 'User-agent: *\nDisallow: /\n'
    : [
        'User-agent: *',
        'Allow: /',
        'Disallow: /akun',
        'Disallow: /keranjang',
        'Disallow: /checkout',
        'Disallow: /api/',
        'Disallow: /privasi/',
        '',
        ...(blockAi ? [...AI_CRAWLERS.map((c) => `User-agent: ${c}`), 'Disallow: /', ''] : []),
        `Sitemap: ${context.origin}/sitemap.xml`,
        '',
      ].join('\n');
  return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
