/**
 * Pengolah gambar asli (ADR-0051, kontrak R1a `20` §2.3, AT-MED-02).
 */
/* global Buffer */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import { UnreadableImageError } from '@solva/domain';
import { renderRenditions } from '../dist/render.js';

const picture = (width, height) =>
  sharp({ create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } } });

describe('AT-MED-02: rendition', () => {
  it('WebP dan AVIF tanpa memperbesar, orientasi diterapkan, metadata dibuang', async () => {
    // Orientasi 6: berkas 900×500 tampil 500×900.
    const original = await picture(900, 500)
      .withMetadata({ orientation: 6, exif: { IFD0: { Copyright: 'rahasia-lokasi' } } })
      .jpeg()
      .toBuffer();
    assert.ok(original.includes(Buffer.from('rahasia-lokasi')));

    const out = await renderRenditions(original);
    assert.deepEqual(
      out.map((r) => `${r.format}:${r.width}x${r.height}`),
      ['webp:320x576', 'avif:320x576'],
    );
    for (const r of out) {
      const meta = await sharp(r.bytes).metadata();
      assert.equal(meta.format, r.format === 'avif' ? 'heif' : 'webp');
      assert.equal(meta.orientation, undefined);
      assert.equal(meta.exif, undefined);
      assert.ok(!r.bytes.includes(Buffer.from('rahasia-lokasi')));
    }
  });

  it('gambar lebih kecil dari 320 mendapat satu rendition selebar aslinya', async () => {
    const out = await renderRenditions(await picture(100, 50).png().toBuffer());
    assert.deepEqual(
      out.map((r) => `${r.format}:${r.width}x${r.height}`),
      ['webp:100x50', 'avif:100x50'],
    );
  });

  it('berkas terpotong, bukan gambar, atau melebihi batas piksel → tidak terbaca', async () => {
    const whole = await picture(800, 800).jpeg().toBuffer();
    await assert.rejects(renderRenditions(whole.subarray(0, 400)), UnreadableImageError);
    await assert.rejects(
      renderRenditions(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'),
      ),
      UnreadableImageError,
    );
    await assert.rejects(
      renderRenditions(await picture(6000, 4001).png().toBuffer()),
      UnreadableImageError,
    );
  });
});
