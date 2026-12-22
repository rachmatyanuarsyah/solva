/**
 * Entry `@solva/domain/testing` — HANYA untuk kode uji (kontrak R1a `04` §5.2).
 *
 * Mengekspor factory mesin posting ber-port sehingga uji dapat memakai port
 * periode/jurnal palsu atau membungkus port produksi (S3b). Kode aplikasi DILARANG
 * mengimpor entry ini (ESLint `no-restricted-imports` + uji AT-POST-07); database
 * tetap menolak posting tanpa `inventory_posting_gl_links` saat commit.
 */
export { createInventoryPoster } from './inventory/posting.js';
export type { InventoryPostingPorts, GlOutcome, PostedLine } from './inventory/posting.js';
/** Port produksi S3b, untuk uji yang membungkusnya (mis. gagal setelah insert jurnal). */
export { PRODUCTION_PORTS } from './inventory/gl-ports.js';
/** Ganti parameter `inventory.adjustment_requires_approval` per company (uji AT-ADJ-03). */
export { setAdjustmentApprovalOverrideForTests } from './inventory/adjustment-approval.js';
