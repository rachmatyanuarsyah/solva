/**
 * Uji unit — konfigurasi gerbang kebijakan posting (kontrak R1a `06` §4, DEC-R1A-07,
 * parameters.md `platform.deployment_env` / `platform.accounting_allow_pre_signoff_test`).
 * Tanpa database.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  acceptedApprovalKinds,
  configurePolicyGate,
  readPolicyGateConfig,
  STRICT_POLICY_GATE,
} from '../../dist/index.js';

describe('AT-ACC-04 (konfigurasi): gerbang kebijakan fail-closed', () => {
  it('default tanpa konfigurasi: hanya INTERNAL', () => {
    assert.deepEqual(acceptedApprovalKinds(STRICT_POLICY_GATE), ['INTERNAL']);
    const c = readPolicyGateConfig({});
    assert.equal(c.allowPreSignoffTest, false);
    assert.equal(c.deploymentEnv, null);
  });

  it('NODE_ENV=production tanpa DEPLOYMENT_ENV ditolak', () => {
    assert.throws(() => readPolicyGateConfig({ NODE_ENV: 'production' }), /DEPLOYMENT_ENV wajib/);
    assert.equal(
      readPolicyGateConfig({ NODE_ENV: 'production', DEPLOYMENT_ENV: 'staging' }).deploymentEnv,
      'staging',
    );
  });

  it('DEPLOYMENT_ENV dan flag hanya nilai yang dikenal', () => {
    assert.throws(() => readPolicyGateConfig({ DEPLOYMENT_ENV: 'prod' }), /tidak dikenal/);
    assert.throws(
      () =>
        readPolicyGateConfig({
          DEPLOYMENT_ENV: 'staging',
          ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST: 'yes',
        }),
      /true atau false/,
    );
  });

  it('PRE_SIGNOFF_TEST hanya untuk staging/development/test (allowlist)', () => {
    for (const env of ['staging', 'development', 'test']) {
      const c = readPolicyGateConfig({
        DEPLOYMENT_ENV: env,
        ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST: 'true',
      });
      assert.deepEqual(acceptedApprovalKinds(c), ['INTERNAL', 'PRE_SIGNOFF_TEST']);
    }
    assert.throws(
      () =>
        readPolicyGateConfig({
          DEPLOYMENT_ENV: 'production',
          ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST: 'true',
        }),
      /hanya untuk DEPLOYMENT_ENV/,
    );
    assert.throws(
      () => readPolicyGateConfig({ ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST: 'true' }),
      /hanya untuk DEPLOYMENT_ENV/,
    );
    assert.deepEqual(
      acceptedApprovalKinds(
        readPolicyGateConfig({
          DEPLOYMENT_ENV: 'staging',
          ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST: 'false',
        }),
      ),
      ['INTERNAL'],
    );
  });

  it('configurePolicyGate menolak objek yang melanggar allowlist (review #114 P1)', () => {
    assert.throws(
      () => configurePolicyGate({ deploymentEnv: 'production', allowPreSignoffTest: true }),
      /PRE_SIGNOFF_TEST hanya/,
    );
    assert.throws(
      () => configurePolicyGate({ deploymentEnv: 'prod', allowPreSignoffTest: false }),
      /tidak dikenal/,
    );
    assert.deepEqual(
      acceptedApprovalKinds({ deploymentEnv: 'production', allowPreSignoffTest: true }),
      ['INTERNAL'],
    );
    configurePolicyGate(STRICT_POLICY_GATE);
  });
});
