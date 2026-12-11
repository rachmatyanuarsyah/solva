import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  isUuid,
  parseCompanyId,
  parseStorefrontId,
  parseTenantId,
  parseUserId,
} from '../src/ids.js';

const VALID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

describe('isUuid', () => {
  it('menerima UUID v1-v8', () => {
    assert.equal(isUuid(VALID), true);
    assert.equal(isUuid(VALID.toUpperCase()), true);
  });

  it('menolak yang bukan UUID', () => {
    assert.equal(isUuid(''), false);
    assert.equal(isUuid('bukan-uuid'), false);
    assert.equal(isUuid('3f2504e0-4f89-01d3-9a0c-0305e82c3301'), false);
  });
});

describe('parse*Id', () => {
  it('mengembalikan ok untuk UUID sah', () => {
    for (const parse of [parseTenantId, parseCompanyId, parseUserId, parseStorefrontId]) {
      const result = parse(VALID);
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.equal(result.value, VALID);
      }
    }
  });

  it('mengembalikan err dengan label tipe untuk nilai tidak sah', () => {
    const result = parseTenantId('bukan-uuid');
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /TenantId/);
    }
  });
});
