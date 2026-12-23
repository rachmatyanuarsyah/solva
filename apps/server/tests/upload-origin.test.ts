/**
 * Pemeriksaan Origin unggah bukti staf (kontrak R1a `10` §7.3): Origin wajib ada, http/https,
 * dan host-nya sama dengan `Host` request.
 */
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { describe, it } from 'node:test';

import { sameOrigin } from '../src/uploads.js';

const req = (headers: Record<string, string | undefined>): IncomingMessage =>
  ({ headers }) as unknown as IncomingMessage;

describe('sameOrigin', () => {
  it('menerima Origin dengan host sama (port dan huruf besar Host)', () => {
    assert.equal(
      sameOrigin(req({ origin: 'https://admin.contoh.test', host: 'admin.contoh.test' })),
      true,
    );
    assert.equal(
      sameOrigin(req({ origin: 'http://localhost:8080', host: 'LOCALHOST:8080' })),
      true,
    );
    assert.equal(
      sameOrigin(req({ origin: 'https://admin.contoh.test', host: 'admin.contoh.test:443' })),
      false,
    );
  });

  it('menolak Origin hilang, null, skema lain, host atau port berbeda', () => {
    assert.equal(sameOrigin(req({ host: 'admin.contoh.test' })), false);
    assert.equal(sameOrigin(req({ origin: 'null', host: 'admin.contoh.test' })), false);
    assert.equal(
      sameOrigin(req({ origin: 'file://admin.contoh.test', host: 'admin.contoh.test' })),
      false,
    );
    assert.equal(
      sameOrigin(req({ origin: 'https://toko.test', host: 'admin.contoh.test' })),
      false,
    );
    assert.equal(
      sameOrigin(req({ origin: 'http://localhost:5173', host: 'localhost:8080' })),
      false,
    );
    assert.equal(sameOrigin(req({ origin: 'https://admin.contoh.test' })), false);
  });
});
