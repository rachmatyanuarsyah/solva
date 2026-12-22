/**
 * Gerbang kebijakan posting — R1a S6a (kontrak R1a `06` §4, 3.1.15.11, ADR-026, DEC-R1A-07).
 *
 *  - Posting `SYSTEM`, reversal `SYSTEM`, dan checkout ditolak `POLICY_APPROVAL_REQUIRED`
 *    bila company belum punya pengesahan untuk versi kebijakan aktif.
 *  - Gerbang aktif di SEMUA lingkungan. Pengesahan `PRE_SIGNOFF_TEST` (staging) hanya
 *    berlaku bila server dikonfigurasi `ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST=true` dan
 *    `DEPLOYMENT_ENV` ∈ {staging, development, test}. Default (tanpa konfigurasi): hanya
 *    `INTERNAL` — fail-closed.
 *
 * Konfigurasi dibaca server/worker saat start (`readPolicyGateConfig`) lalu dipasang
 * sekali lewat `configurePolicyGate`. Modul domain tidak membaca environment sendiri.
 */
import type { PoolClient } from 'pg';
import { AppError } from '@solva/shared';

export type DeploymentEnv = 'production' | 'staging' | 'development' | 'test';
export type ApprovalKind = 'INTERNAL' | 'PRE_SIGNOFF_TEST';

export interface PolicyGateConfig {
  readonly deploymentEnv: DeploymentEnv | null;
  readonly allowPreSignoffTest: boolean;
}

const DEPLOYMENT_ENVS: readonly DeploymentEnv[] = ['production', 'staging', 'development', 'test'];
const PRE_SIGNOFF_ENVS: readonly DeploymentEnv[] = ['staging', 'development', 'test'];

export const STRICT_POLICY_GATE: PolicyGateConfig = Object.freeze({
  deploymentEnv: null,
  allowPreSignoffTest: false,
});

/**
 * Baca dan validasi konfigurasi (parameters.md `platform.deployment_env`,
 * `platform.accounting_allow_pre_signoff_test`). Kombinasi terlarang = Error, agar
 * server menolak start (deployment.md §13.2).
 */
export function readPolicyGateConfig(
  env: Readonly<Record<string, string | undefined>>,
): PolicyGateConfig {
  const rawEnv = env['DEPLOYMENT_ENV']?.trim() ?? '';
  const rawFlag = env['ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST']?.trim() ?? '';
  let deploymentEnv: DeploymentEnv | null = null;
  if (rawEnv !== '') {
    if (!(DEPLOYMENT_ENVS as readonly string[]).includes(rawEnv)) {
      throw new Error(
        `DEPLOYMENT_ENV tidak dikenal: ${rawEnv} (production|staging|development|test)`,
      );
    }
    deploymentEnv = rawEnv as DeploymentEnv;
  }
  if (env['NODE_ENV'] === 'production' && deploymentEnv === null) {
    throw new Error('DEPLOYMENT_ENV wajib disetel bila NODE_ENV=production');
  }
  if (rawFlag !== '' && rawFlag !== 'true' && rawFlag !== 'false') {
    throw new Error('ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST hanya boleh true atau false');
  }
  const flag = rawFlag === 'true';
  if (flag && (deploymentEnv === null || !PRE_SIGNOFF_ENVS.includes(deploymentEnv))) {
    throw new Error(
      'ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST=true hanya untuk DEPLOYMENT_ENV staging, development, atau test',
    );
  }
  return Object.freeze({ deploymentEnv, allowPreSignoffTest: flag });
}

let gateConfig: PolicyGateConfig = STRICT_POLICY_GATE;

/** Dipanggil sekali saat start server/worker. Tanpa panggilan ini: hanya `INTERNAL`. */
export function configurePolicyGate(config: PolicyGateConfig): void {
  assertGateConfig(config);
  gateConfig = Object.freeze({
    deploymentEnv: config.deploymentEnv,
    allowPreSignoffTest: config.allowPreSignoffTest,
  });
}

/** Invarian DEC-R1A-07 yang sama dengan `readPolicyGateConfig`, untuk objek dari mana pun. */
function assertGateConfig(config: PolicyGateConfig): void {
  if (config.deploymentEnv !== null && !DEPLOYMENT_ENVS.includes(config.deploymentEnv)) {
    throw new Error(`DEPLOYMENT_ENV tidak dikenal: ${String(config.deploymentEnv)}`);
  }
  if (
    config.allowPreSignoffTest === true &&
    (config.deploymentEnv === null || !PRE_SIGNOFF_ENVS.includes(config.deploymentEnv))
  ) {
    throw new Error('PRE_SIGNOFF_TEST hanya untuk DEPLOYMENT_ENV staging, development, atau test');
  }
}

export function policyGateConfig(): PolicyGateConfig {
  return gateConfig;
}

export function acceptedApprovalKinds(
  config: PolicyGateConfig = gateConfig,
): readonly ApprovalKind[] {
  const allowed =
    config.allowPreSignoffTest === true &&
    config.deploymentEnv !== null &&
    PRE_SIGNOFF_ENVS.includes(config.deploymentEnv);
  return allowed ? ['INTERNAL', 'PRE_SIGNOFF_TEST'] : ['INTERNAL'];
}

export interface PolicyVersion {
  readonly id: string;
  readonly versionNo: number;
  readonly effectiveFrom: Date;
  readonly reviewStatus: 'NOT_REVIEWED' | 'ACCOUNTANT_REVIEWED';
}

export interface PolicyScope {
  readonly tenantId: string;
  readonly companyId: string;
  readonly correlationId: string;
}

/** Versi aktif = `version_no` terbesar dengan `effective_from <= now()` (06 §1.6). */
export async function activePolicyVersion(
  tx: PoolClient,
  correlationId: string,
): Promise<PolicyVersion> {
  const { rows } = await tx.query<{
    id: string;
    version_no: number;
    effective_from: Date;
    review_status: PolicyVersion['reviewStatus'];
  }>(
    `SELECT id, version_no, effective_from, review_status FROM posting_policy_versions
      WHERE effective_from <= now() ORDER BY version_no DESC LIMIT 1`,
  );
  const row = rows[0];
  if (row === undefined) {
    throw new AppError('INTERNAL_ERROR', 'Tidak ada versi kebijakan posting aktif', correlationId);
  }
  return {
    id: row.id,
    versionNo: row.version_no,
    effectiveFrom: row.effective_from,
    reviewStatus: row.review_status,
  };
}

/** `POLICY_APPROVAL_REQUIRED` bila company belum mengesahkan versi aktif (06 §4). */
export async function assertPolicyApproved(
  tx: PoolClient,
  scope: PolicyScope,
): Promise<PolicyVersion> {
  const version = await activePolicyVersion(tx, scope.correlationId);
  const { rowCount } = await tx.query(
    `SELECT 1 FROM company_policy_approvals
      WHERE tenant_id = $1 AND company_id = $2 AND policy_version_id = $3
        AND approval_kind = ANY ($4::text[])
      LIMIT 1`,
    [scope.tenantId, scope.companyId, version.id, acceptedApprovalKinds()],
  );
  if (!rowCount) {
    throw new AppError(
      'POLICY_APPROVAL_REQUIRED',
      'Kebijakan posting belum disahkan untuk company ini',
      scope.correlationId,
      { policyVersionId: version.id, policyVersionNo: version.versionNo },
    );
  }
  return version;
}
