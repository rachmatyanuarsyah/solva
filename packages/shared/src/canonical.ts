/**
 * JSON kanonis + `request_hash` — ADR-0030 §3.
 *
 * Tanpa kanonikalisasi, `{"a":1,"b":2}` dan `{"b":2,"a":1}` menghasilkan hash
 * berbeda, dan retry yang sah dianggap `IDEMPOTENCY_CONFLICT` palsu.
 *
 * Aturan:
 *  - key objek diurutkan;
 *  - `undefined` dibuang dari objek (di dalam array menjadi `null`, karena
 *    posisi array bermakna);
 *  - nominal uang dan quantity WAJIB berupa string (ADR-011) sehingga skala
 *    tetapnya sudah terbawa di nilainya sendiri; angka JS yang tersisa
 *    diserialkan dengan representasi desimal terpendek yang deterministik.
 */
import { createHash } from 'node:crypto';

export function canonicalize(value: unknown): string {
  return write(value);
}

function write(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }

  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number': {
      if (!Number.isFinite(value)) {
        throw new RangeError(`Angka tidak terhingga tidak bisa dikanonikalisasi: ${String(value)}`);
      }
      return String(value);
    }
    case 'bigint':
      return value.toString();
    case 'string':
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((item) => write(item)).join(',')}]`;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort();
      return `{${keys.map((key) => `${JSON.stringify(key)}:${write(record[key])}`).join(',')}}`;
    }
    default:
      throw new TypeError(`Tipe tidak bisa dikanonikalisasi: ${typeof value}`);
  }
}

/** SHA-256 heksadesimal dari JSON kanonis. */
export function requestHash(value: unknown): string {
  return createHash('sha256').update(canonicalize(value), 'utf8').digest('hex');
}
