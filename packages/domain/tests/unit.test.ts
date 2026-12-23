/**
 * Test aturan sesi, rate limit, TOTP, dan validasi parameter — tanpa database.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateSessionScope } from '../src/auth/session.js';
import { createInMemoryRateLimiter, enforceRateLimit } from '../src/auth/rate-limit.js';
import { captchaIdempotencyKey } from '../src/order/checkout.js';
import { TotpSecret, buildOtpauthUri, totpCodeAt, verifyTotp } from '../src/auth/totp.js';
import { PARAMETER_DEFINITIONS, validateParameterValue } from '../src/registry/parameters.js';
import { MODULE_DEFINITIONS } from '../src/registry/modules.js';
import { uuidv5 } from '../src/provisioning/provision.js';
import { AppError } from '@solva/shared';

describe('ADR-028 — tiga CHECK sesi', () => {
  it('PLATFORM tidak boleh punya tenant/company/storefront', () => {
    assert.deepEqual(
      validateSessionScope({
        audience: 'PLATFORM',
        tenantId: 't',
        companyId: null,
        storefrontId: null,
      }),
      ['PLATFORM_HAS_TENANT_SCOPE'],
    );
    assert.deepEqual(
      validateSessionScope({
        audience: 'PLATFORM',
        tenantId: null,
        companyId: null,
        storefrontId: null,
      }),
      [],
    );
  });

  it('CUSTOMER wajib punya storefront_id (dan tenant+company)', () => {
    assert.deepEqual(
      validateSessionScope({
        audience: 'CUSTOMER',
        tenantId: 't',
        companyId: 'c',
        storefrontId: null,
      }),
      ['CUSTOMER_MISSING_SCOPE'],
    );
    assert.deepEqual(
      validateSessionScope({
        audience: 'CUSTOMER',
        tenantId: 't',
        companyId: 'c',
        storefrontId: 's',
      }),
      [],
    );
  });

  it('STAFF wajib punya tenant_id', () => {
    assert.deepEqual(
      validateSessionScope({
        audience: 'STAFF',
        tenantId: null,
        companyId: null,
        storefrontId: null,
      }),
      ['STAFF_MISSING_TENANT'],
    );
  });
});

describe('ADR-0033 — rate limit', () => {
  it('T-18: panggilan ke-11 auth.login → RATE_LIMITED dengan retryAfterSeconds', () => {
    const limiter = createInMemoryRateLimiter();
    const now = 1_000_000;

    for (let i = 0; i < 10; i += 1) {
      enforceRateLimit(limiter, 'auth.login', 'user@example.com', 'cid', now);
    }

    assert.throws(
      () => enforceRateLimit(limiter, 'auth.login', 'user@example.com', 'cid', now),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, 'RATE_LIMITED');
        assert.equal(error.httpStatus, 429);
        assert.equal(typeof error.details?.['retryAfterSeconds'], 'number');
        return true;
      },
    );
  });

  it('usage(): porsi bucket tanpa menghitung panggilan, nol setelah jendela habis', () => {
    const limiter = createInMemoryRateLimiter();
    const now = 2_000_000;
    assert.equal(limiter.usage('storefront.checkout.ip', '203.0.113.7', now), 0);
    for (let i = 0; i < 10; i += 1) {
      enforceRateLimit(limiter, 'storefront.checkout.ip', '203.0.113.7', 'cid', now);
    }
    // 10 dari 20 per 600 detik.
    assert.equal(limiter.usage('storefront.checkout.ip', '203.0.113.7', now), 0.5);
    assert.equal(
      limiter.usage('storefront.checkout.ip', '203.0.113.7', now),
      0.5,
      'tidak menghitung',
    );
    assert.equal(limiter.usage('storefront.checkout.ip', '198.51.100.1', now), 0);
    assert.equal(limiter.usage('storefront.checkout.ip', '203.0.113.7', now + 600_000), 0);
  });

  it('jendela habis → boleh lagi', () => {
    const limiter = createInMemoryRateLimiter();
    const start = 1_000_000;
    for (let i = 0; i < 10; i += 1) {
      enforceRateLimit(limiter, 'auth.login', 'a@b.c', 'cid', start);
    }
    // 300 detik kemudian
    enforceRateLimit(limiter, 'auth.login', 'a@b.c', 'cid', start + 300_001);
  });

  it('identitas berbeda punya jendela terpisah', () => {
    const limiter = createInMemoryRateLimiter();
    for (let i = 0; i < 10; i += 1) {
      enforceRateLimit(limiter, 'auth.login', 'a@b.c', 'cid', 1);
    }
    enforceRateLimit(limiter, 'auth.login', 'lain@b.c', 'cid', 1);
  });
});

describe('NFR-014 — TOTP', () => {
  it('kode pada waktu yang sama cocok', () => {
    const secret = TotpSecret.generate();
    const now = 1_767_000_000;
    const code = totpCodeAt(secret, now);
    assert.equal(verifyTotp(secret, code, now), true);
  });

  it('kode dari langkah sebelumnya masih diterima (jendela ±1)', () => {
    const secret = TotpSecret.generate();
    const now = 1_767_000_000;
    const previous = totpCodeAt(secret, now - 30);
    assert.equal(verifyTotp(secret, previous, now), true);
  });

  it('kode dari 2 langkah lalu ditolak', () => {
    const secret = TotpSecret.generate();
    const now = 1_767_000_000;
    const old = totpCodeAt(secret, now - 90);
    assert.equal(verifyTotp(secret, old, now), false);
  });

  it('secret tidak bocor lewat toString/JSON.stringify', () => {
    const secret = TotpSecret.generate();
    assert.equal(String(secret), '[TotpSecret REDACTED]');
    assert.equal(JSON.stringify({ secret }), '{"secret":"[TotpSecret REDACTED]"}');
    assert.ok(!JSON.stringify({ secret }).includes(secret.toBase32()));
  });

  it('otpauth URI memuat parameter yang benar', () => {
    const secret = TotpSecret.generate();
    const uri = buildOtpauthUri({ secret, accountName: 'owner@example.com' });
    assert.ok(uri.startsWith('otpauth://totp/'));
    assert.ok(uri.includes('digits=6'));
    assert.ok(uri.includes('period=30'));
  });
});

describe('R0-13 — registry', () => {
  it('semua modul 3.1.1.7 company-scoped (DEF-04)', () => {
    for (const definition of MODULE_DEFINITIONS) {
      assert.equal(definition.scope, 'COMPANY', definition.moduleKey);
    }
  });

  it('accounting.basic tidak dapat dinonaktifkan', () => {
    const basic = MODULE_DEFINITIONS.find((m) => m.moduleKey === 'accounting.basic');
    assert.equal(basic?.isDisableable, false);
  });

  it('nilai di luar batas ditolak', () => {
    const definition = PARAMETER_DEFINITIONS.find(
      (p) => p.parameterKey === 'checkout.guest.max_unpaid_orders',
    );
    assert.ok(definition);
    assert.deepEqual(validateParameterValue(definition, 2), []);
    assert.notDeepEqual(validateParameterValue(definition, 99), []);
    assert.notDeepEqual(validateParameterValue(definition, 'dua'), []);
  });

  it('enum di luar daftar ditolak', () => {
    const definition = PARAMETER_DEFINITIONS.find(
      (p) => p.parameterKey === 'checkout.guest.captcha',
    );
    assert.ok(definition);
    assert.deepEqual(validateParameterValue(definition, 'ADAPTIVE'), []);
    assert.notDeepEqual(validateParameterValue(definition, 'SOMETIMES'), []);
  });

  it('tidak ada parameter duplikat', () => {
    const keys = PARAMETER_DEFINITIONS.map((p) => p.parameterKey);
    assert.equal(new Set(keys).size, keys.length);
  });
});

describe('R0-15 — UUID deterministik (DEF-08)', () => {
  it('slug sama → ID sama', () => {
    assert.equal(uuidv5('tenant:acme'), uuidv5('tenant:acme'));
  });

  it('slug berbeda → ID berbeda', () => {
    assert.notEqual(uuidv5('tenant:acme'), uuidv5('tenant:lain'));
  });

  it('berbentuk UUID v5', () => {
    assert.match(
      uuidv5('tenant:acme'),
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});

describe('captcha Turnstile (kontrak R1a 10 §10)', () => {
  it('kunci idempotency siteverify berbeda per token, sama untuk token yang sama', () => {
    const k = '0192f0a0-0000-7000-8000-0000000000aa';
    const a = captchaIdempotencyKey(k, 'token-1');
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(captchaIdempotencyKey(k, 'token-1'), a);
    assert.notEqual(captchaIdempotencyKey(k, 'token-2'), a);
    assert.notEqual(captchaIdempotencyKey('0192f0a0-0000-7000-8000-0000000000bb', 'token-1'), a);
  });
});
