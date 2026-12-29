/**
 * Pendeteksi email dan nomor telepon di teks bebas (kontrak R1a `17` §4.2, §4.3) [K]. Tanpa
 * lookbehind: sintaks itu menggagalkan seluruh bundel di Safari lama.
 */
const SEP = '[\\s().\\-_/+]*';
const PHONE_RE = new RegExp(`(?:^|\\D)(?:62|0)${SEP}8(?:${SEP}\\d){7,}`);
const LONG_NUMBER_RE = new RegExp(`\\d(?:${SEP}\\d){6,}`);

/** Bentuk yang dibaca manusia: `%2540` → `@`, `０８` → `08`. */
function plain(raw: string): string {
  let text = raw;
  for (let i = 0; i < 4 && text.includes('%'); i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(text);
    } catch {
      // Satu urutan rusak tidak boleh menyembunyikan `%40` di sebelahnya.
      next = text.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      );
    }
    if (next === text) break;
    text = next;
  }
  return text.normalize('NFKC');
}

/** Email, atau nomor telepon Indonesia dengan pemisah apa pun. */
export function hasContact(raw: string): boolean {
  const text = plain(raw);
  return text.includes('@') || PHONE_RE.test(text);
}

/** Lebih ketat, untuk istilah pencarian: 7 digit atau lebih, juga bila dipisah tanda baca. */
export function hasContactOrNumber(raw: string): boolean {
  const text = plain(raw);
  return text.includes('@') || LONG_NUMBER_RE.test(text);
}
