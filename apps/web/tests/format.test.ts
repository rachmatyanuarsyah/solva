/** Isian angka admin: titik = ribuan, koma = desimal, sama dengan tampilannya (#187). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatDay,
  formatQuantity,
  parseQuantityInput,
  parseRupiahInput,
} from '../src/lib/format.js';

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
      '0.500',
      '0.001',
      '00.500',
    ])
      assert.equal(parseQuantityInput(raw), null, raw);
  });

  it('delta negatif hanya dengan `signed`; batas desimal biaya', () => {
    assert.equal(parseQuantityInput('-5', { signed: true }), '-5');
    assert.equal(parseQuantityInput('-1.000,5', { signed: true }), '-1000.5');
    assert.equal(parseQuantityInput('\u22125', { signed: true }), '-5');
    assert.equal(parseQuantityInput('5', { signed: true }), '5');
    assert.equal(parseQuantityInput('-0.500', { signed: true }), null);
    assert.equal(parseQuantityInput('1,23456789', { maxFraction: 8 }), '1.23456789');
    assert.equal(parseQuantityInput('1,234567891', { maxFraction: 8 }), null);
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

describe('parseRupiahInput', () => {
  it('titik hanya sebagai ribuan; bentuk lain ditolak', () => {
    for (const [raw, want] of [
      ['150000', '150000'],
      ['Rp 150.000', '150000'],
      ['15.000,5', '15000.5'],
      ['150.00', null],
      ['1.5', null],
      ['0.500', null],
      ['', null],
    ] as const) {
      assert.equal(parseRupiahInput(raw), want, raw);
    }
  });
});

describe('formatDay', () => {
  it('tanggal kalender tidak bergeser oleh zona waktu', () => {
    assert.equal(formatDay('2026-01-01'), '01 Jan 2026');
    assert.equal(formatDay('bukan'), 'bukan');
  });
});
