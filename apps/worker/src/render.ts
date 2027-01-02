/**
 * Rendition gambar dengan `sharp` (ADR-0051; kontrak R1a `20` §2.3). Masukan tidak dipercaya:
 * batas piksel diulang di sini, dan keluaran selalu di-encode ulang tanpa metadata.
 */
import sharp from 'sharp';
import {
  MEDIA_MAX_PIXELS,
  UnreadableImageError,
  readImageHeader,
  renditionWidths,
  type Rendition,
} from '@solva/domain';

// Satu gambar, satu thread, tanpa cache: memori worker kecil.
sharp.concurrency(1);
sharp.cache(false);

const ENCODE = {
  webp: { quality: 80 },
  avif: { quality: 50, effort: 4 },
} as const;

export async function renderRenditions(original: Buffer): Promise<Rendition[]> {
  // Loader lain milik libvips (SVG, TIFF, dst.) tidak pernah dicapai.
  if (readImageHeader(original) === null)
    throw new UnreadableImageError('Bukan gambar yang didukung');
  // Dekode yang macet tidak boleh menahan antrean.
  const open = () =>
    sharp(original, { limitInputPixels: MEDIA_MAX_PIXELS, failOn: 'error' }).timeout({
      seconds: 60,
    });
  let width: number;
  try {
    const meta = await open().metadata();
    // Orientasi 5–8 memutar 90°: lebar tampil adalah tinggi berkas.
    const turned = (meta.orientation ?? 1) >= 5;
    width = (turned ? meta.height : meta.width) as number;
    // Dekode penuh sekali: berkas terpotong gagal di sini, sebelum apa pun ditulis.
    await open().stats();
  } catch (error) {
    throw new UnreadableImageError(error instanceof Error ? error.message : String(error));
  }
  const renditions: Rendition[] = [];
  for (const target of renditionWidths(width)) {
    for (const format of ['webp', 'avif'] as const) {
      const { data, info } = await open()
        .rotate()
        .resize({ width: target, withoutEnlargement: true })
        .toColourspace('srgb')
        [format](ENCODE[format])
        .toBuffer({ resolveWithObject: true });
      renditions.push({ format, width: info.width, height: info.height, bytes: data });
    }
  }
  return renditions;
}
