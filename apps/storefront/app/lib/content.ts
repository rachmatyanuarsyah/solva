/** Loader dan metadata bersama halaman konten (kontrak R1a `20` §4). */
import { page, unwrap } from './load';
import { mediaSrcSet, mediaUrl, truncate } from './format';
import { seoMeta } from './seo';
import { imageSizes } from '../picture';
import type { StorefrontLoadContext } from './context';
import type { Content, PageResult } from './types';

export async function loadContent(
  context: StorefrontLoadContext,
  procedure: 'content.page' | 'content.article',
  slug: string | undefined,
) {
  const found = page(
    unwrap(
      await context.api.call<PageResult<{ content: Content }>>(context.host, procedure, { slug }),
    ),
  );
  return {
    content: found.content,
    name: context.site.name,
    origin: context.origin,
    cdnBaseUrl: context.cdnBaseUrl,
  };
}

/** Teks polos untuk deskripsi bila editor tidak mengisinya. */
function plainText(body: string): string {
  // Dipotong dulu: pola di bawah kuadratik terhadap isi yang dibuat-buat.
  return body
    .slice(0, 2000)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[#>\-\s]+|[*#>]/gm, ' ');
}

export function contentMeta(
  data: Awaited<ReturnType<typeof loadContent>>,
  path: string,
  type: 'website' | 'article',
  jsonLd: (description: string, image: string | null) => readonly unknown[] = () => [],
) {
  const c = data.content;
  const description = c.seoDescription ?? c.summary ?? truncate(plainText(c.body));
  const image = c.cover === null ? null : mediaUrl(data.cdnBaseUrl, c.cover.objectKey);
  return seoMeta({
    title: c.seoTitle ?? `${c.title} | ${data.name}`,
    description: description === '' ? null : description,
    origin: data.origin,
    canonicalPath: path,
    image,
    preloadImage: image,
    preload:
      c.cover === null
        ? null
        : {
            srcSet: mediaSrcSet(data.cdnBaseUrl, c.cover, 'avif') ?? null,
            sizes: imageSizes('article', c.cover),
          },
    type,
    jsonLd: jsonLd(description, image),
  });
}
