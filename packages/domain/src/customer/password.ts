/**
 * Password customer — kontrak R1a `18` §3.3 (DEC-R1A-143).
 *
 * 10–128 karakter, tanpa aturan komposisi, NFC. Argon2id dihitung DI LUAR transaksi,
 * paling banyak 4 bersamaan per proses dengan antrean terbatas, di slot terpisah dari
 * login staf.
 */
import { randomBytes } from 'node:crypto';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import { rateLimited } from '@solva/shared';
import { hashPassword } from '../auth/identity.js';

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;
export const ARGON_CONCURRENCY = 4;
export const ARGON_QUEUE_MAX = 20;
export const ARGON_QUEUE_TIMEOUT_MS = 2000;

/** Password umum sepanjang ≥ 10 (yang lebih pendek sudah ditolak batas panjang). */
const COMMON_PASSWORDS: ReadonlySet<string> = new Set([
  '0123456789',
  '1111111111',
  '1234567890',
  '12345678910',
  '123456789a',
  '123123123123',
  '1q2w3e4r5t',
  '1qaz2wsx3edc',
  '9876543210',
  'abcdefghij',
  'abc1234567',
  'aaaaaaaaaa',
  'administrator',
  'basketball',
  'bismillah123',
  'iloveyou123',
  'indonesia1',
  'indonesia123',
  'indonesia45',
  'password12',
  'password123',
  'password1234',
  'passw0rd123',
  'qwerty1234',
  'qwerty12345',
  'qwertyuiop',
  'rahasia123',
  'rahasia1234',
  'sayang1234',
  'sayangkamu',
  'welcome123',
]);

export const normalizePassword = (raw: string): string => raw.normalize('NFC');

/** Pesan galat bila password tidak boleh dipakai; `null` bila boleh. */
export function passwordProblem(
  raw: unknown,
  context: { email: string; storefrontName: string },
): string | null {
  if (typeof raw !== 'string') return 'Wajib diisi';
  const password = normalizePassword(raw);
  // Dihitung per karakter Unicode, bukan per unit UTF-16.
  const length = [...password].length;
  if (length < PASSWORD_MIN) return `Minimal ${String(PASSWORD_MIN)} karakter`;
  if (length > PASSWORD_MAX) return `Maksimal ${String(PASSWORD_MAX)} karakter`;
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) return 'Password terlalu umum';
  if (lower === context.email.trim().toLowerCase()) return 'Tidak boleh sama dengan email';
  if (lower === context.storefrontName.normalize('NFC').trim().toLowerCase()) {
    return 'Tidak boleh sama dengan nama toko';
  }
  return null;
}

/** Slot Argon2 dengan antrean terbatas; lewat batas → `RATE_LIMITED`. */
export function createArgonSlots(
  concurrency = ARGON_CONCURRENCY,
  queueMax = ARGON_QUEUE_MAX,
  timeoutMs = ARGON_QUEUE_TIMEOUT_MS,
): <T>(correlationId: string, work: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: (() => void)[] = [];
  const release = (): void => {
    const next = queue.shift();
    // Slot diserahkan langsung ke antrean; `active` tidak turun.
    if (next !== undefined) next();
    else active -= 1;
  };
  return async (correlationId, work) => {
    if (active < concurrency) active += 1;
    else {
      if (queue.length >= queueMax) throw rateLimited(correlationId, 5);
      await new Promise<void>((resolve, reject) => {
        const start = (): void => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          queue.splice(queue.indexOf(start), 1);
          reject(rateLimited(correlationId, 5));
        }, timeoutMs);
        queue.push(start);
      });
    }
    try {
      return await work();
    } finally {
      release();
    }
  };
}

const slots = createArgonSlots();

let dummyHashPromise: Promise<string> | undefined;

export function hashCustomerPassword(correlationId: string, password: string): Promise<string> {
  return slots(correlationId, () => hashPassword(normalizePassword(password)));
}

/** `storedHash` null = akun tidak ada: kerja yang sama terhadap hash dummy, hasil `false`. */
export function verifyCustomerPassword(
  correlationId: string,
  storedHash: string | null,
  password: string,
): Promise<boolean> {
  return slots(correlationId, async () => {
    dummyHashPromise ??= argonHash(randomBytes(16).toString('hex'), {
      algorithm: 2,
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
    const ok = await argonVerify(
      storedHash ?? (await dummyHashPromise),
      normalizePassword(password),
    ).catch(() => false);
    return ok && storedHash !== null;
  });
}
