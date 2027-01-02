import { mediaSrcSet, mediaUrl } from './lib/format';
import type { Media } from './lib/types';

/** Lebar kotak gambar per tata letak `app.css`: `[media query, lebar]`, yang terakhir tanpa query. */
const BOXES = {
  card: [
    ['(max-width: 27rem)', '100vw - 2rem'],
    ['(max-width: 40rem)', '50vw'],
    ['(max-width: 53rem)', '33vw'],
    ['(max-width: 72rem)', '25vw'],
    ['', '14rem'],
  ],
  product: [
    ['(max-width: 40rem)', '100vw - 2rem'],
    ['(max-width: 72rem)', '50vw'],
    ['', '34rem'],
  ],
  thumb: [['', '80px']],
  /** Gambar konten: tidak dipotong, selebar kolom baca. */
  article: [
    ['(max-width: 48rem)', '100vw - 2rem'],
    ['', '46rem'],
  ],
} as const;

/**
 * `sizes` agar browser memilih rendition terkecil yang cukup. Kotaknya persegi dengan
 * `object-fit: cover`, jadi gambar melebar memerlukan lebar sumber `lebar kotak × lebar/tinggi`.
 */
export function imageSizes(box: keyof typeof BOXES, media: Media): string {
  const first = media.renditions?.[0];
  const ratio =
    first === undefined || box === 'article' ? 1 : Math.max(1, first.width / first.height);
  const factor = String(Math.round(ratio * 100) / 100);
  return BOXES[box]
    .map(([query, length]) => {
      const scaled = factor === '1' ? `calc(${length})` : `calc((${length}) * ${factor})`;
      return query === '' ? scaled : `${query} ${scaled}`;
    })
    .join(', ');
}

/**
 * Gambar produk: AVIF lalu WebP dengan `srcset` (kontrak R1a `20` §4). Baris lama tanpa rendition
 * tetap satu `<img>`. `width`/`height` memakai ukuran asli rendition bila ada.
 */
export function ProductImage({
  media,
  cdnBaseUrl,
  box,
  fallbackSize,
  className,
  eager = false,
  priority = false,
}: {
  readonly media: Media;
  readonly cdnBaseUrl: string;
  readonly box: keyof typeof BOXES;
  readonly fallbackSize: number;
  readonly className: string;
  readonly eager?: boolean;
  readonly priority?: boolean;
}) {
  const sizes = imageSizes(box, media);
  const webp = mediaSrcSet(cdnBaseUrl, media, 'webp');
  const avif = mediaSrcSet(cdnBaseUrl, media, 'avif');
  // Bukan `findLast`/`at`: browser lama pembeli belum mengenalnya.
  const webps = media.renditions?.filter((r) => r.format === 'webp') ?? [];
  const largest = webps[webps.length - 1];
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
