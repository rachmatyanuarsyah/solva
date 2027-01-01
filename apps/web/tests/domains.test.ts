/** Layar domain (SCR-005) = salinan domain (kontrak R1a 19); web tidak mengimpor paket domain. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import {
  DOMAIN_FAILURE,
  DOMAIN_STATUS,
  canSetPrimary,
  canVerify,
  failureHint,
  removeImpact,
  type StorefrontDomain,
} from '../src/lib/contracts-domains.js';

const source = readFileSync('../../packages/domain/src/storefront/domains.ts', 'utf8');
const union = (name: string): string[] => {
  const block = new RegExp(`type ${name} =([^;]+);`).exec(source)?.[1] ?? '';
  return [...block.matchAll(/'(\w+)'/g)].map((m) => m[1] ?? '').sort();
};

it('status dan alasan gagal di layar sama dengan domain', () => {
  assert.equal(union('DomainStatus').length, 5);
  assert.deepEqual(Object.keys(DOMAIN_STATUS).sort(), union('DomainStatus'));
  assert.deepEqual(Object.keys(DOMAIN_FAILURE).sort(), union('DomainFailureReason'));
});

it('aksi mengikuti status (19 §3.1, §5)', () => {
  const d = (over: Partial<StorefrontDomain>): StorefrontDomain => ({
    id: 'x',
    storefrontId: 's',
    domain: 'toko.example.com',
    domainType: 'CUSTOM',
    status: 'ACTIVE',
    isPrimary: false,
    failureReason: null,
    lastCheckedAt: null,
    dnsRecords: [],
    ...over,
  });
  for (const status of ['PENDING_VERIFICATION', 'FAILED', 'DISABLED'] as const) {
    assert.equal(canVerify(d({ status })), true, status);
    assert.equal(canSetPrimary(d({ status })), false, status);
  }
  for (const status of ['VERIFIED', 'ACTIVE'] as const) {
    assert.equal(canVerify(d({ status })), false, status);
  }
  assert.equal(canVerify(d({ domainType: 'PLATFORM_SUBDOMAIN', status: 'DISABLED' })), false);
  assert.equal(canSetPrimary(d({})), true);
  assert.equal(canSetPrimary(d({ isPrimary: true })), false);
});

it('petunjuk gagal dan dampak hapus (19 §5, §6)', () => {
  const d = (over: Partial<StorefrontDomain>): StorefrontDomain => ({
    id: 'x',
    storefrontId: 's',
    domain: 'toko.example.com',
    domainType: 'CUSTOM',
    status: 'ACTIVE',
    isPrimary: false,
    failureReason: 'TXT_MISSING',
    lastCheckedAt: null,
    dnsRecords: [],
    ...over,
  });
  assert.match(failureHint(d({})) ?? '', /7 hari/);
  assert.match(failureHint(d({ status: 'FAILED' })) ?? '', /Periksa sekarang/);
  assert.match(failureHint(d({ status: 'PENDING_VERIFICATION' })) ?? '', /beberapa jam/);
  assert.equal(failureHint(d({ failureReason: 'TLS_FAILED', status: 'VERIFIED' })), null);
  assert.equal(removeImpact(d({})).length, 1);
  assert.ok(removeImpact(d({ isPrimary: true })).includes('Pembeli harus masuk lagi.'));
});
