import type { MetaDescriptor } from 'react-router';

export interface SeoInput {
  readonly title: string;
  readonly description?: string | null;
  /** Path kanonis (tanpa query sort/paginasi), digabung dengan origin domain primer. */
  readonly canonicalPath?: string | null;
  readonly origin: string;
  readonly image?: string | null;
  /** Gambar utama di-preload (08 §4.4). */
  readonly preloadImage?: string | null;
  /** `srcset` AVIF gambar yang sama; bila ada, preload memilih lebar yang sama dengan `<picture>`. */
  readonly preload?: { readonly srcSet: string | null; readonly sizes: string } | null;
  readonly type?: 'website' | 'product' | 'article';
  /** `noindex, follow` (pencarian) atau `noindex` (non-produksi). */
  readonly robots?: string | null;
  readonly jsonLd?: readonly unknown[];
}

/** Metadata satu halaman (Bagian 15): title, description, canonical, OG, Twitter, JSON-LD. */
export function seoMeta(input: SeoInput): MetaDescriptor[] {
  const meta: MetaDescriptor[] = [{ title: input.title }];
  if (input.description) meta.push({ name: 'description', content: input.description });
  if (input.robots) meta.push({ name: 'robots', content: input.robots });
  if (input.canonicalPath) {
    const url = `${input.origin}${input.canonicalPath}`;
    meta.push({ tagName: 'link', rel: 'canonical', href: url });
    meta.push({ property: 'og:url', content: url });
  }
  meta.push(
    { property: 'og:title', content: input.title },
    { property: 'og:type', content: input.type ?? 'website' },
    { name: 'twitter:card', content: 'summary_large_image' },
    { name: 'twitter:title', content: input.title },
  );
  if (input.description) {
    meta.push(
      { property: 'og:description', content: input.description },
      { name: 'twitter:description', content: input.description },
    );
  }
  if (input.image) {
    meta.push(
      { property: 'og:image', content: input.image },
      { name: 'twitter:image', content: input.image },
    );
  }
  if (input.preloadImage) {
    meta.push({
      tagName: 'link',
      rel: 'preload',
      as: 'image',
      // Tanpa `href` saat memakai `srcset`: browser tanpa AVIF tidak mengunduh dua kali.
      ...(input.preload?.srcSet
        ? { type: 'image/avif', imageSrcSet: input.preload.srcSet, imageSizes: input.preload.sizes }
        : { href: input.preloadImage }),
      fetchpriority: 'high',
    });
  }
  for (const ld of input.jsonLd ?? []) meta.push({ 'script:ld+json': ld } as MetaDescriptor);
  return meta;
}
