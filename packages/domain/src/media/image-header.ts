/**
 * Tipe dan dimensi gambar dari byte berkas, tanpa mendekode (kontrak R1a `20` §2.1 [K]).
 * Api menolak berkas di sini sebelum pustaka gambar mana pun menyentuhnya. `null` = bukan JPEG,
 * PNG, atau WebP statis yang dapat dibaca.
 */
export interface ImageHeader {
  readonly contentType: 'image/jpeg' | 'image/png' | 'image/webp';
  /** Sebelum orientasi EXIF diterapkan. */
  readonly width: number;
  readonly height: number;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function png(b: Buffer): ImageHeader | null {
  if (b.length < 33 || b.toString('latin1', 12, 16) !== 'IHDR') return null;
  // `acTL` sebelum `IDAT` menandai APNG.
  for (let at = 8; at + 8 <= b.length;) {
    const length = b.readUInt32BE(at);
    const type = b.toString('latin1', at + 4, at + 8);
    if (type === 'acTL') return null;
    if (type === 'IDAT') {
      return { contentType: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    }
    at += 12 + length;
  }
  return null;
}

/** Penanda Start Of Frame; C4 (tabel Huffman), C8 (cadangan), dan CC (aritmetika) bukan. */
const isSof = (m: number): boolean =>
  m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

function jpeg(b: Buffer): ImageHeader | null {
  let at = 2;
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1] as number;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    // Penanda tanpa panjang.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    // Data gambar dimulai tanpa SOF.
    if (marker === 0xda || marker === 0xd9) return null;
    const length = b.readUInt16BE(at + 2);
    if (length < 2) return null;
    if (isSof(marker)) {
      if (at + 9 > b.length) return null;
      return {
        contentType: 'image/jpeg',
        width: b.readUInt16BE(at + 7),
        height: b.readUInt16BE(at + 5),
      };
    }
    at += 2 + length;
  }
  return null;
}

function webp(b: Buffer): ImageHeader | null {
  if (b.length < 30) return null;
  const chunk = b.toString('latin1', 12, 16);
  const of = (width: number, height: number): ImageHeader => ({
    contentType: 'image/webp',
    width,
    height,
  });
  if (chunk === 'VP8X') {
    // Bit 1 = animasi.
    if (((b[20] as number) & 0x02) !== 0) return null;
    return of(b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
  }
  if (chunk === 'VP8 ') {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return of(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return null;
    const bits = b.readUInt32LE(21);
    return of((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  return null;
}

export function readImageHeader(bytes: Buffer): ImageHeader | null {
  let header: ImageHeader | null = null;
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    header = jpeg(bytes);
  } else if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    header = png(bytes);
  } else if (
    bytes.length >= 16 &&
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 12) === 'WEBP'
  ) {
    header = webp(bytes);
  }
  return header === null || header.width < 1 || header.height < 1 ? null : header;
}
