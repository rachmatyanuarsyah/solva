/**
 * Alamat klien untuk throttle per IP — ADR-0045.
 *
 * Alamat socket dipercaya apa adanya. `X-Forwarded-For` hanya dibaca bila
 * socket berasal dari proxy tepercaya (`platform.trusted_proxy_cidrs`, env
 * `TRUSTED_PROXY_CIDRS`). Header dibaca dari KANAN: entri paling kanan
 * ditulis proxy kita sendiri; entri yang ditulis klien (sebelah kiri) tidak
 * pernah dipercaya. Proxy tepercaya berantai dilewati.
 */
import { BlockList, isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';

export interface TrustedProxies {
  readonly has: (address: string) => boolean;
  readonly size: number;
}

/** `::ffff:10.0.0.1` → `10.0.0.1`; alamat lain tidak berubah. */
function normalize(address: string): string {
  const trimmed = address.trim();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(trimmed);
  return mapped?.[1] ?? trimmed;
}

/**
 * Parse `TRUSTED_PROXY_CIDRS` ("10.0.0.0/8, 172.18.0.2"). Entri tidak sah
 * melempar: konfigurasi proxy yang salah lebih baik gagal start daripada
 * diam-diam mempercayai/menolak semua.
 */
export function parseTrustedProxies(raw: string | undefined): TrustedProxies {
  const list = new BlockList();
  let size = 0;
  for (const entry of (raw ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter((e) => e !== '')) {
    const parts = entry.split('/');
    if (parts.length > 2) throw new Error(`TRUSTED_PROXY_CIDRS: entri tidak sah "${entry}"`);
    // Entri `::ffff:a.b.c.d` dinormalkan sama seperti alamat socket, supaya cocok.
    const addr = normalize(parts[0] ?? '');
    const prefix = parts[1];
    const family = isIP(addr);
    if (family === 0) throw new Error(`TRUSTED_PROXY_CIDRS: alamat tidak sah "${entry}"`);
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (prefix === undefined) {
      list.addAddress(addr, type);
    } else {
      const bits = Number(prefix);
      // `/0` = mempercayai semua klien: setiap klien dapat memilih bucket-nya sendiri.
      if (!/^\d+$/.test(prefix) || bits === 0 || bits > (family === 4 ? 32 : 128)) {
        throw new Error(`TRUSTED_PROXY_CIDRS: prefix tidak sah "${entry}"`);
      }
      list.addSubnet(addr, bits, type);
    }
    size += 1;
  }
  return {
    size,
    has: (address) => {
      const a = normalize(address);
      const family = isIP(a);
      return family !== 0 && list.check(a, family === 4 ? 'ipv4' : 'ipv6');
    },
  };
}

export function clientAddress(req: IncomingMessage, trusted: TrustedProxies): string {
  const socket = normalize(req.socket.remoteAddress ?? 'unknown');
  if (trusted.size === 0 || !trusted.has(socket)) return socket;
  const header = req.headers['x-forwarded-for'];
  const raw = Array.isArray(header) ? header.join(',') : (header ?? '');
  const hops = raw
    .split(',')
    .map(normalize)
    .filter((h) => h !== '');
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    const hop = hops[i] as string;
    if (isIP(hop) === 0) return socket; // header rusak: jangan menebak
    if (!trusted.has(hop)) return hop;
  }
  return socket;
}
