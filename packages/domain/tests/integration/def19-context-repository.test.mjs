/**
 * DEF-19 â€” `ContextRepository` NYATA dipakai `resolve.ts` (R0-11 end-to-end).
 *
 * Sebelum ini `resolveContext` hanya diuji dengan repository palsu, sehingga
 * R0-11 tidak dapat diverifikasi end-to-end. Test ini membuktikan dua hal yang
 * diminta SPM:
 *
 *   1. `createSqlContextRepository()` benar-benar menjalankan query nyata ke
 *      `sessions` (by `token_hash`), `tenant_memberships`, dan
 *      `company_memberships` â€” bukan repository palsu.
 *   2. Bentuk hash token SATU: penulis `sessions.token_hash` (`hashToken`, auth
 *      R0-09) dan pembaca (`hashSessionToken`, context) menghasilkan string
 *      yang sama. Bila berbeda, gejalanya "semua user logout".
 *
 * PostgreSQL nyata, data sintetis. Bukan H6.
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  createInMemoryRateLimiter,
  createSqlContextRepository,
  hashPassword,
  hashSessionToken,
  hashToken,
  login,
  provisionTenant,
  resolveContext,
  seedRegistry,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';
const AUTH_URL =
  process.env.AUTH_DATABASE_URL ?? 'postgres://app_auth:app_auth@127.0.0.1:5432/solva';

let admin;
let appPool;
let authPool;
const createdTenants = [];

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
  appPool = new Pool({ connectionString: APP_URL, max: 4 });
  authPool = new Pool({ connectionString: AUTH_URL, max: 4 });

  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await seedRegistry(client);
    await client.query(
      `INSERT INTO plans (id, code, name, status, limits)
       VALUES (gen_random_uuid(), 'R0_TEST', 'R0 Test', 'ACTIVE', '{}'::jsonb)
       ON CONFLICT (code) DO NOTHING`,
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
});

after(async () => {
  const client = await admin.connect();
  try {
    for (const tenantId of createdTenants) {
      await client.query('DELETE FROM config_parameters WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM module_settings WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM document_sequences WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM sessions WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM storefront_domains WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM storefronts WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM channels WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM role_assignments WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM roles WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM tenant_memberships WHERE[˜[ÚYH	IËİ[˜[YJNÂˆ]ØZ]ÛY[œ]Y\J	ÑSUH”“ÓHY[\İ[˜ŞWÜ™XÛÜ™ÈÒT‘H[˜[ÚYH	IËİ[˜[YJNÂˆ]ØZ]ÛY[œ]Y\J	ÑSUH”“ÓHÛÛ\[šY\ÈÒT‘H[˜[ÚYH	IËİ[˜[YJNÂˆ]ØZ]ÛY[œ]Y\J	ÑSUH”“ÓH[˜[ÈÒT‘HYH	IËİ[˜[YJNÂˆBˆHš[˜[HÂˆÛY[œ™[X\ÙJ
NÂˆ]ØZ]YZ[‹™[™

NÂˆ]ØZ]\ÛÛ™[™

NÂˆ]ØZ]]]ÛÛ™[™

NÂˆBŸJNÂ‚˜\Ş[˜È[˜İ[ÛˆÜ™X]U\Ù\Š[XZ[\ÜİÛÜ™
HÂˆÛÛœİÛY[H]ØZ]YZ[‹˜ÛÛ›™Xİ

NÂˆHÂˆÛÛœİ\Ù\’YH˜[™ÛUURQ

NÂˆ]ØZ]ÛY[œ]Y\JˆS”ÑT•S•È\Ù\œÈ
Y[XZ[Û›Ü›X[^™Y\Ü^WÛ˜[YKİ]\ÊBˆSQTÈ
	K	‹	Ë	ĞPÕU‘IÊXˆİ\Ù\’Y[XZ[ÓİÙ\Ø\ÙJ
K[XZ[Kˆ
NÂˆ]ØZ]ÛY[œ]Y\JˆS”ÑT•S•È\Ù\—ØÜ™Y[X[È
\Ù\—ÚY\ÜİÛÜ™Ú\Ú\ÜİÛÜ™İ\]YØ]
BˆSQTÈ
	K	‹›İÊ
JXˆİ\Ù\’Y]ØZ]\Ú\ÜİÛÜ™
\ÜİÛÜ™
WKˆ
NÂˆ™]\›ˆ\Ù\’YÂˆHš[˜[HÂˆÛY[œ™[X\ÙJ
NÂˆBŸB‚™[˜İ[Ûˆ]]\Ê
HÂˆ™]\›ˆÂˆ]]ÛÛˆ\ÛÛˆ˜]S[Z]\ˆÜ™X]R[“Y[[ÜT˜]S[Z]\Š
KˆËÈÜ\İ[Û›NˆY[X˜XØH[\È[˜[]Ø]ÛÛ™ZÜÚHYZ[‹ˆ›ÙZÜÚBˆËÈY[XZØZH[\[Y[\ÚH™\ÛZNÈ[š]Y[X™\œÚ\™\ÛÛ][Û•[˜]˜Z[X›Q\œ›Ü‹‚ˆY[X™\œÚ\™\ÛÛ™\ˆÂˆ\Ş[˜È™\ÛÛ™Tš[X\SY[X™\œÚ\
\Ù\’Y
HÂˆÛÛœİÛY[H]ØZ]YZ[‹˜ÛÛ›™Xİ

NÂˆHÂˆÛÛœİÈ›İÜÈHH]ØZ]ÛY[œ]Y\JˆÑSPÕK[˜[ÚYˆ
ÑSPÕÛK˜ÛÛ\[WÚY”“ÓHÛÛ\[WÛY[X™\œÚ\ÈÛBˆÒT‘HÛK[˜[ÚYHK[˜[ÚYS‘ÛK\Ù\—ÚYHK\Ù\—ÚYˆS‘ÛKœİ]\ÈH	ĞPÕU‘IÂˆÔ‘Tˆ–HÛK˜Ü™X]YØ]SRUJHTÈÛÛ\[WÚYˆ”“ÓH[˜[ÛY[X™\œÚ\ÈBˆÒT‘HK\Ù\—ÚYH	HS‘Kœİ]\ÈH	ĞPÕU‘IÂˆÔ‘Tˆ–HK˜Ü™X]YØ]SRUXˆİ\Ù\’YKˆ
NÂˆÛÛœİ›İÈH›İÜÖÌNÂˆ™]\›ˆ›İÈOOH[™Yš[™YÈ[ˆÈ[˜[Yˆ›İË[˜[ÚYÛÛ\[RYˆ›İË˜ÛÛ\[WÚYNÂˆHš[˜[HÂˆÛY[œ™[X\ÙJ
NÂˆBˆKˆKˆNÂŸB‚™\ØÜšX™J	ÑQ‹LNH8 %ÛÛ^™\ÜÚ]ÜHX]H
È\ÚÚÙ[ˆØ]H™[ZÉË

HOˆÂˆ]
	Ú\Ú[[\È
]]
H[ˆ[X˜XØH
ÛÛ^
HY[ZÉË

HOˆÂˆÛÛœİÚÙ[ˆHÚËIÜ˜[™ÛUURQ

_XÂˆ\ÜÙ\™\]X[
\ÚÚÙ[ŠÚÙ[ŠK\ÚÙ\ÜÚ[Û•ÚÙ[ŠÚÙ[ŠJNÂˆËÈÚLMˆ^HØ\˜Zİ\ˆZÜØY\Ú[X[‚ˆ\ÜÙ\›X]Ú
\ÚÙ\ÜÚ[Û•ÚÙ[ŠÚÙ[ŠK×–ÌNXKY—^ÍIÊNÂˆJNÂ‚ˆ]
	Ü™\ÛÛ™PÛÛ^Y[™[]ZØ[ˆÙ\ÜÚ[Ûˆ]Ø]™\ÜÚ]ÜHÔSX]IË\Ş[˜È

HOˆÂˆÛÛœİ[XZ[HİIÜ˜[™ÛUURQ

_P^[\K˜ÛÛXÂˆÛÛœİ\Ù\’YH]ØZ]Ü™X]U\Ù\Š[XZ[	ÒØ]TØ[™P™[˜\ŒLŒÈIÊNÂ‚ˆÛÛœİ›İš\Ú[Û™YH]ØZ]›İš\Ú[Û•[˜[
YZ[‹ÂˆY[\İ[˜ŞRÙ^Nˆ˜[™ÛUURQ

KˆÛYÎˆİIÜ˜[™ÛUURQ

KœÛXÙJ
_Xˆ[˜[˜[YNˆ	ĞÛÛ^\İ	Ëˆ[ÛÙNˆ	ÔŒÕTÕ	ËˆÛÛ\[NˆÈYØ[˜[YNˆ	ÔÛÛ^	Ë\Ü^S˜[YNˆ	ĞÛÛ^	ÈKˆİÛ™\ˆÈ\Ù\’YKˆİÜ™Yœ›ÛˆÈ˜[YNˆ	ÕÚÛÈÛÛ^	ËİX™ÛXZ[ˆİIÜ˜[™ÛUURQ

_KœÛXÙJ
_XKˆÛÜœ™[][Û’Yˆ	ØÉËˆJNÂˆÜ™X]Y[˜[Ëœ\Ú
›İš\Ú[Û™Y[˜[Y
NÂ‚ˆÛÛœİ™\İ[H]ØZ]ÙÚ[Š]]\Ê
KÂˆ[XZ[ˆ\ÜİÛÜ™ˆ	ÒØ]TØ[™P™[˜\ŒLŒÈIËˆ]YY[˜ÙNˆ	ÔÕQ‘‰ËˆÛÜœ™[][Û’Yˆ	ØÉËˆJNÂˆ\ÜÙ\›ÚÊ™\İ[œÙ\ÜÚ[Û•ÚÙ[ŠNÂ‚ˆËÈ™\ÜÚ]ÜH–PUH8 %ZØ[ˆ[İKˆ]Y\HÙ\ÜÚ[ÛœØHÚÙ[—Ú\Ú™\š˜[[‚ˆËÈÙX˜YØZH\ÜÈH[[H˜[œØZÜÚH™\‹XÑUĞĞS\[˜[ÚY‚ˆÛÛœİ™\ÈHÜ™X]TÜ[ÛÛ^™\ÜÚ]ÜJ
NÂˆÛÛœİÛY[H]ØZ]\ÛÛ˜ÛÛ›™Xİ

NÂˆHÂˆ]ØZ]ÛY[œ]Y\J	Ğ‘QÒS‰ÊNÂˆ]ØZ]ÛY[œ]Y\J	ÔÑSPÕÙ]ØÛÛ™šYÊ	K	‹YJIËÂˆ	Ø\[˜[ÚY	Ëˆ›İš\Ú[Û™Y[˜[YˆJNÂˆ]ØZ]ÛY[œ]Y\J	ÔÑSPÕÙ]ØÛÛ™šYÊ	K	‹YJIËÉØ\˜ÛÛ\[WÚY	Ë	É×JNÂ‚ˆÛÛœİİH]ØZ]™\ÛÛ™PÛÛ^
ÛY[™\ËÂˆZ[\ˆ	İ[˜[	ËˆÛÜœ™[][Û’Yˆ	ØİLIËˆÙ\ÜÚ[Û•ÚÙ[ˆ™\İ[œÙ\ÜÚ[Û•ÚÙ[‹ˆJNÂ‚ˆ\ÜÙ\™\]X[
İ\Ù\’Y\Ù\’Y
NÂˆ\ÜÙ\™\]X[
İ˜]YY[˜ÙK	ÔÕQ‘‰ÊNÂˆ\ÜÙ\™\]X[
İ[˜[Y›İš\Ú[Û™Y[˜[Y
NÂˆ]ØZ]ÛY[œ]Y\J	ĞÓÓSRU	ÊNÂˆHš[˜[HÂˆÛY[œ™[X\ÙJ
NÂˆBˆJNÂ‚ˆ]
	İÚÙ[ˆX[™ÈYZÈ\›˜Z][\È8¡¤ˆSUUÔ’V‘Q
ZØ[ˆÜ˜\Ú
IË\Ş[˜È

HOˆÂˆÛÛœİ™\ÈHÜ™X]TÜ[ÛÛ^™\ÜÚ]ÜJ
NÂˆÛÛœİÛY[H]ØZ]\ÛÛ˜ÛÛ›™Xİ

NÂˆHÂˆ]ØZ]ÛY[œ]Y\J	Ğ‘QÒS‰ÊNÂˆ]ØZ]ÛY[œ]Y\J	ÔÑSPÕÙ]ØÛÛ™šYÊ	K	‹YJIËÂˆ	Ø\[˜[ÚY	Ëˆ	ÌLLLL	ËˆJNÂˆÛÛœİ\œ›ÜˆH]ØZ]™\ÛÛ™PÛÛ^
ÛY[™\ËÂˆZ[\ˆ	İ[˜[	ËˆÛÜœ™[][Û’Yˆ	ØİL‰ËˆÙ\ÜÚ[Û•ÚÙ[ˆYZËXYKIÜ˜[™ÛUURQ

_XˆJK˜Ø]Ú

JHOˆJNÂˆ\ÜÙ\™\]X[
\œ›Ü‹˜ÛÙK	ÕSUUÔ’V‘Q	ÊNÂˆ]ØZ]ÛY[œ]Y\J	Ô“ÓPÒÉÊNÂˆHš[˜[HÂˆÛY[œ™[X\ÙJ
NÂˆBˆJNÂŸJNÂ