/** Daftar kurir layar = daftar domain (kontrak R1a 11 §9); web tidak mengimpor paket domain. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { COURIER_OPTIONS } from '../src/lib/contracts-shipments.js';

it('kurir di layar sama dengan COURIERS di domain', () => {
  const source = readFileSync('../../packages/domain/src/fulfillment/shipments.ts', 'utf8');
  const block = /COURIERS = \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? '';
  const domain = [...block.matchAll(/(\w+): '([^']+)'/g)].map((m) => [m[1], m[2]]);
  assert.ok(domain.length > 10);
  assert.deepEqual(COURIER_OPTIONS, domain);
});
