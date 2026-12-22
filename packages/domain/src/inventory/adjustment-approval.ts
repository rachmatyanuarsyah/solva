/**
 * Parameter company `inventory.adjustment_requires_approval` (default `true`,
 * docs/requirements/parameters.md). R1a belum punya penyimpanan nilai parameter
 * company, jadi nilai default berlaku. Penggantian hanya untuk uji (AT-ADJ-03), lewat entry
 * uji paket domain (`testing.ts`); entry utama tidak mengekspornya.
 */
let override: ((companyId: string) => boolean) | null = null;

export function setAdjustmentApprovalOverrideForTests(
  fn: ((companyId: string) => boolean) | null,
): void {
  override = fn;
}

export function adjustmentRequiresApproval(companyId: string): boolean {
  return override === null ? true : override(companyId);
}
