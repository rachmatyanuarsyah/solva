/** Isian angka admin: titik = ribuan, koma = desimal, sama dengan tampilannya (#187). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatQuantity, parseQuantityInput } from '../src/lib/format.js';

describe('parseQuantityInput', () => {
  it('membaca ribuan dan desimal gaya Indonesia', () => {
    for (const [raw, want] of [
      ['1.000', '1000'],
      ['1.500', '1500'],
      ['1.234.567,25', '1234567.25'],
      ['1000', '1000'],
      ['1,5', '1.5'],
      [' 0,000001 ', '0.000001'],
      ['007', '7'],
    ] as const) {
      assert.equal(parseQuantityInput(raw), want, raw);
    }
  });

  it('menolak isian yang ambigu atau tidak sah', () => {
    for (const raw of [
      '',
      'a',
      '1.5',
      '1.00',
      '10.000000',
      '1,',
      ',5',
      '1,0000001',
      '1.0000',
      '-5',
    ])
      assert.equal(parseQuantityInput(raw), null, raw);
  });

  it('delta negatif hanya dengan `signed`; batas desimal biaya', () => {
    assert.equal(parseQuantityInput('-5', { signed: true }), '-5');
    assert.equal(parseQuantityInput('-1.000,5', { signed: true }), '-1000.5');
    assert.equal(parseQuantityInput('\u22125', { signed: true }), '-5');
    assert.equal(parseQuantityInput('5', { signed: true }), '5');
    assert.equal(parseQuantityInput('1,2345', { maxFraction: 4 }), '1.2345');
    assert.equal(parseQuantityInput('1,23456', { maxFraction: 4 }), null);
  });

  it('nilai server yang ditampilkan lalu dibaca ulang tidak berubah', () => {
    for (const [server, want] of [
      ['10.000000', '10'],
      ['1500.000000', '1500'],
      ['-1234567.500000', '-1234567.5'],
      ['0.000001', '0.000001'],
      ['11000.0000', '11000'],
    ] as const) {
      assert.equal(parseQuantityInput(formatQuantity(server), { signed: true }), want, server);
    }
  });
});
