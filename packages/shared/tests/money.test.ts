import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MAX_SCALED_INTEGER,
  MONEY_SCALE,
  addMoney,
  formatMoney,
  fromScaledInteger,
  isMoneyAmount,
  toScaledInteger,
} from '../src/money.js';

describe('toScaledInteger / fromScaledInteger', () => {
  it('mengubah nominal ke bilangan bulat berskala 10^4', () => {
    assert.equal(toScaledInteger('1.0000'), 10000n);
    assert.equal(toScaledInteger('0.0001'), 1n);
    assert.equal(toScaledInteger('-2.5000'), -25000n);
    assert.equal(toScaledInteger('1250000'), 12500000000n);
  });

  it('bolak-balik menghasilkan 4 angka desimal', () => {
    for (const value of ['0.0000', '1.0000', '-1.0000', '999999999999999.9999']) {
      assert.equal(fromScaledInteger(toScaledInteger(value)), value);
    }
  });

  it('menolak format yang tidak sah', () => {
    for (const bad of ['', 'abc', '1.23456', '1,5', '1e3', '--1']) {
      assert.throws(() => toScaledInteger(bad), RangeError);
    }
  });

  it('isMoneyAmount sejalan dengan pola', () => {
    assert.equal(isMoneyAmount('10.5000'), true);
    assert.equal(isMoneyAmount('10.50001'), false);
  });
});

describe('addMoney', () => {
  it('menjumlahkan tanpa galat floating point', () => {
    assert.equal(addMoney('0.1000', '0.2000'), '0.3000');
    assert.equal(addMoney('0.1000', '0.2000'), '0.3000');
    assert.equal(addMoney('999999999999999.9999', '0.0000'), '999999999999999.9999');
  });

  it('menjaga tanda', () => {
    assert.equal(addMoney('1.0000', '-2.5000'), '-1.5000');
  });

  it('melempar saat hasil melampaui NUMERIC(19,4)', () => {
    assert.throws(() => addMoney('999999999999999.9999', '0.0001'), RangeError);
  });
});

describe('formatMoney', () => {
  it('IDR tanpa angka desimal, dengan pemisah ribuan titik', () => {
    assert.equal(formatMoney('1250000.0000'), 'Rp 1.250.000');
    assert.equal(formatMoney('0.0000'), 'Rp 0');
  });

  it('membulatkan setengah ke atas, bukan memotong', () => {
    assert.equal(formatMoney('0.5000'), 'Rp 1');
    assert.equal(formatMoney('0.9999'), 'Rp 1');
    assert.equal(formatMoney('0.4999'), 'Rp 0');
    assert.equal(formatMoney('0.0050', 'USD'), 'USD 0,01');
    assert.equal(formatMoney('0.0049', 'USD'), 'USD 0,00');
  });

  it('USD memakai 2 angka desimal dan koma', () => {
    assert.equal(formatMoney('1234.5678', 'USD'), 'USD 1.234,57');
    assert.equal(formatMoney('-1234.5678', 'USD'), '-USD 1.234,57');
  });

  it('tidak menampilkan "-Rp 0" saat pembulatan menghasilkan nol', () => {
    assert.equal(formatMoney('-0.4000'), 'Rp 0');
    assert.equal(formatMoney('-0.5000'), '-Rp 1');
  });

  it('tidak pernah menampilkan 16 digit integer (di luar NUMERIC(19,4))', () => {
    // Nilai maksimum yang bisa disimpan. Pembulatan ke 0 desimal akan
    // menghasilkan 10^15 = 16 digit, yang tidak mungkin ada di database.
    const shown = formatMoney('999999999999999.9999');
    const digits = shown.replace(/\D/g, '');
    assert.equal(digits.length, 15, `dapat ${shown}`);
    assert.equal(shown, 'Rp 999.999.999.999.999');

    // USD (2 desimal) juga tidak boleh melewati batas.
    const usd = formatMoney('999999999999999.9999', 'USD');
    assert.equal(usd.replace(/\D/g, '').length, 17, `dapat ${usd}`);
    assert.equal(usd, 'USD 999.999.999.999.999,99');
  });
});

describe('batas penyimpanan', () => {
  it('MAX_SCALED_INTEGER sesuai NUMERIC(19,4)', () => {
    assert.equal(MAX_SCALED_INTEGER, 10n ** 19n - 1n);
    assert.equal(MONEY_SCALE, 4);
    assert.equal(fromScaledInteger(MAX_SCALED_INTEGER), '999999999999999.9999');
  });
});
