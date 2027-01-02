import { mediaSrcSet, mediaUrl } from './lib/format';
import type { Media } from './lib/types';

/** Lebar tampil gambar per tata letak `app.css`, agar browser memilih rendition terkecil yang cukup. */
export const SIZES = {
  card: '(max-width: 27rem) calc(100vw - 2rem), (max-width: 40rem) 50vw, (max-width: 72rem) 25vw, 14rem',
  product: '(max-width: 40rem) calc(100vw - 2rem), (max-width: 72rem) 50vw, 34rem',
  thumb: '80px',
} as const;

/**
 * Gambar produk: AVIF lalu WebP dengan `srcset` (kontrak R1a `20` §4). Baris lama tanpa rendition
 * tetap satu `<img>`. `width`/`height` memakai ukuran asli rendition bila ada.
 */
export function ProductImage({
  media,
  cdnBaseUrl,
  sizes,
  fallbackSize,
  className,
  eager = false,
  priority = false,
}: {
  readonly media: Media;
  readonly cdnBaseUrl: string;
  readonly sizes: string;
  readonly fallbackSize: number;
  readonly className: string;
  readonly eager?: boolean;
  readonly priority?: boolean;
}) {
  const webp = mediaSrcSet(cdnBaseUrl, media, 'webp');
  const avif = mediaSrcSet(cdnBaseUrl, media, 'avif');
  const largest = media.renditions?.findLast((r) => r.format === 'webp');
  const img = (
    <img
      className={className}
      src={mediaUrl(cdnBaseUrl, media.objectKey)}
      {...(webp === undefined ? {} : { srcSet: webp, sizes })}
      alt={media.altText}
      width={largest?.width ?? fallbackSize}
      height={largest?.height ?? fallbackSize}
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      {...(priority ? { fetchpriority: 'high' } : {})}
    />
  );
  if (avif === undefined) return img;
  return (
    <picture>
      <source type="image/avif" srcSet={avif} sizes={sizes} />
      {img}
    </picture>
  );
}
