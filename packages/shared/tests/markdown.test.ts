import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { markdownImageIds, parseMarkdown, safeHref } from '../src/markdown.js';

const ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const text = (t: string) => ({ type: 'text', text: t });

describe('Markdown terbatas (kontrak R1a 20 §3)', () => {
  it('judul, paragraf, tebal, miring, daftar, kutipan', () => {
    assert.deepEqual(parseMarkdown('## Judul\n\nSatu **dua**\n*tiga*\n\n- a\n- b\n\n1. c\n\n> d'), [
      { type: 'heading', level: 2, children: [text('Judul')] },
      {
        type: 'paragraph',
        children: [
          text('Satu '),
          { type: 'strong', children: [text('dua')] },
          text(' '),
          { type: 'em', children: [text('tiga')] },
        ],
      },
      { type: 'list', ordered: false, items: [[text('a')], [text('b')]] },
      { type: 'list', ordered: true, items: [[text('c')]] },
      { type: 'quote', children: [text('d')] },
    ]);
  });

  it('AT-CMS-02: HTML mentah tetap teks', () => {
    const raw = '<script>alert(1)</script> <img src=x onerror=alert(1)>';
    assert.deepEqual(parseMarkdown(raw), [{ type: 'paragraph', children: [text(raw)] }]);
  });

  it('AT-CMS-02: hanya https, mailto, tel, dan path lokal yang menjadi tautan', () => {
    for (const ok of ['https://a.test/x', 'mailto:a@a.test', 'tel:+62811', '/halaman/retur']) {
      assert.equal(safeHref(ok), ok);
    }
    for (const bad of [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'java\tscript:alert(1)',
      '\u0001javascript:alert(1)',
      'data:text/html,x',
      'http://a.test',
      '//a.test',
      '/\\a.test',
      'halaman',
    ]) {
      assert.equal(safeHref(bad), null, bad);
    }
    assert.deepEqual(parseMarkdown('[w](https://a.test/A_(b))'), [
      {
        type: 'paragraph',
        children: [{ type: 'link', href: 'https://a.test/A_(b)', children: [text('w')] }],
      },
    ]);
    assert.deepEqual(parseMarkdown('[klik](javascript:alert(1))'), [
      { type: 'paragraph', children: [text('klik')] },
    ]);
  });

  it('gambar hanya dari media sendiri dan wajib ber-alt', () => {
    const source = `![Toko](media:${ID}) ![luar](https://a.test/x.png) ![](media:${ID})`;
    assert.deepEqual(markdownImageIds(source), [ID]);
    const [block] = parseMarkdown(source);
    assert.equal(
      block?.type === 'paragraph' && block.children.filter((c) => c.type === 'image').length,
      1,
    );
    assert.ok(!JSON.stringify(block).includes('a.test'));
  });

  it('kurung siku lain di depan tidak menelan tautan atau gambar', () => {
    const source = `Harga [promo] lihat [di sini](https://x.test) [1] ![foto](media:${ID})`;
    assert.deepEqual(markdownImageIds(source), [ID]);
    assert.ok(JSON.stringify(parseMarkdown(source)).includes('[promo] lihat '));
    assert.deepEqual(markdownImageIds(`[![foto](media:${ID})](https://x.test)`), [ID]);
  });

  it('penanda tanpa pasangan dalam jumlah besar tetap cepat', () => {
    const started = Date.now();
    const spaced = `## ${' '.repeat(40_000)}a\u2028b\n- ${' '.repeat(40_000)}a\u2028b`;
    for (const bomb of ['*'.repeat(50_000), '['.repeat(50_000), '!['.repeat(25_000), spaced]) {
      parseMarkdown(bomb);
    }
    assert.ok(Date.now() - started < 3_000);
  });
});
