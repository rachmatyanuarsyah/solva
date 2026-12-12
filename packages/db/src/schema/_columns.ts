/**
 * Helper kolom bersama — konvensi 9.1 (docs/data-model.md).
 *
 * - PK uuid diisi aplikasi dengan UUIDv7 (`@solva/shared` → `uuidv7()`), bukan default DB.
 * - Uang NUMERIC(19,4) · unit cost NUMERIC(24,8) · qty NUMERIC(20,6) · rate NUMERIC(12,8).
 * - `numeric()` dipetakan Drizzle ke string; jangan pernah `Number()`.
 * - Status TEXT + CHECK, bukan pgEnum.
 * - Waktu `timestamptz`, tanggal bisnis `date`.
 */
import { numeric, timestamp } from 'drizzle-orm/pg-core';

export const createdAt = () =>
  timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

/** Uang: NUMERIC(19,4). */
export const money = (name: string) => numeric(name, { precision: 19, scale: 4 });

/** Unit / average cost: NUMERIC(24,8). */
export const unitCost = (name: string) => numeric(name, { precision: 24, scale: 8 });

/** Quantity: NUMERIC(20,6). */
export const quantity = (name: string) => numeric(name, { precision: 20, scale: 6 });

/** Rate: NUMERIC(12,8). */
export const rate = (name: string) => numeric(name, { precision: 12, scale: 8 });
