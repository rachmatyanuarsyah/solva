/**
 * ID bertipe (branded) supaya `TenantId` tidak bisa tertukar dengan `CompanyId`
 * tanpa cast eksplisit.
 */
import { err, ok } from './result.js';
import type { Result } from './result.js';

declare const brand: unique symbol;

type Branded<TName extends string> = { readonly [brand]: TName };

export type TenantId = string & Branded<'TenantId'>;
export type CompanyId = string & Branded<'CompanyId'>;
export type UserId = string & Branded<'UserId'>;
export type StorefrontId = string & Branded<'StorefrontId'>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

function parseBranded<T extends string>(value: string, label: string): Result<T, string> {
  if (!isUuid(value)) {
    return err(`${label} bukan UUID yang sah`);
  }
  return ok(value as T);
}

export function parseTenantId(value: string): Result<TenantId, string> {
  return parseBranded<TenantId>(value, 'TenantId');
}

export function parseCompanyId(value: string): Result<CompanyId, string> {
  return parseBranded<CompanyId>(value, 'CompanyId');
}

export function parseUserId(value: string): Result<UserId, string> {
  return parseBranded<UserId>(value, 'UserId');
}

export function parseStorefrontId(value: string): Result<StorefrontId, string> {
  return parseBranded<StorefrontId>(value, 'StorefrontId');
}
