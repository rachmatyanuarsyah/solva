import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isUuid } from '../src/ids.js';
import { uuidv7 } from '../src/uuid.js';

describe('uuidv7', () => {
  it('versi 7, varian RFC 9562, prefix waktu milidetik', () => {
    const now = Date.now() + 10_000;
    const id = uuidv7(now);
    assert.equal(isUuid(id), true);
    assert.equal(id[14], '7');
    assert.match(id[19] ?? '', /[89ab]/);
    assert.equal(parseInt(id.replace(/-/g, '').slice(0, 12), 16), now);
  });

  it('monoton dalam milidetik yang sama (urutan pembuatan = urutan id)', () => {
    const now = Date.now() + 20_000;
    const ids = Array.from({ length: 5000 }, () => uuidv7(now));
    const sorted = [...ids].sort();
    assert.deepEqual(sorted, ids);
    assert.equal(new Set(ids).size, ids.length);
  });
});
