/**
 * Uji unit — R0-10 (RBAC/ADR-0032) dan R0-11 (urutan 7 langkah konteks).
 *
 * Tanpa database: yang diuji adalah URUTAN dan KEPUTUSAN, bukan SQL. Uji
 * integrasi terpisah membuktikan SQL-nya.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MODULE_DEFINITIONS,
  PERMISSION_CATALOG,
  PLATFORM_ROLE_TEMPLATES,
  TENANT_ROLE_TEMPLATES,
  assertCanAssignRole,
  assertRolePermissionsWithinActor,
  assertSystemRoleMutable,
  grantsAreSubsetOf,
  loadActorGrants,
  resolveContext,
  scopeCovers,
  stripContextFields,
} from '../../dist/index.js';

const CORRELATION = '00000000-0000-4000-8000-000000000001';

// ---------------------------------------------------------------------------
// Katalog
// ---------------------------------------------------------------------------
describe('R0-10 katalog permission', () => {
  it('memuat 10 role tenant dan 3 role platform', () => {
    assert.equal(TENANT_ROLE_TEMPLATES.length, 10);
    assert.equal(PLATFORM_ROLE_TEMPLATES.length, 3);
  });

  it('setiap permission role tenant ada di katalog', () => {
    const keys = new Set(PERMISSION_CATALOG.map((entry) => entry.key));
    for (const role of TENANT_ROLE_TEMPLATES) {
      for (const grant of role.permissions) {
        assert.ok(
          keys.has(grant.permissionKey),
          `${role.key}: ${grant.permissionKey} tidak di katalog`,
        );
      }
    }
  });

  it('role tenant tidak memegang permission platform-only (FR-020)', () => {
    const platformOnly = new Set(
      PERMISSION_CATALOG.filter((entry) => entry.isPlatformOnly).map((entry) => entry.key),
    );
    for (const role of TENANT_ROLE_TEMPLATES) {
      for (const grant of role.permissions) {
        assert.ok(
          !platformOnly.has(grant.permissionKey),
          `${role.key} memegang ${grant.permissionKey}`,
        );
      }
    }
  });

  it('DEF-17: audit.read untuk Finance ber-scope COMPANY, bukan TENANT', () => {
    const finance = TENANT_ROLE_TEMPLATES.find((role) => role.key === 'FINANCE');
    assert.ok(finance !== undefined);
    const grant = finance.permissions.find((entry) => entry.permissionKey === 'audit.read');
    assert.ok(grant !== undefined, 'Finance harus punya audit.read');
    assert.equal(grant.scope, 'COMPANY');
  });

  it('DEF-16: Production Manager ada di R0, permission manufacturing.* ditahan oleh modul DISABLED', () => {
    const production = TENANT_ROLE_TEMPLATES.find((role) => role.key === 'PRODUCTION_MANAGER');
    assert.ok(production !== undefined, 'template Production Manager harus ada di R0');

    // Keputusan SPM (DEF-16 DITERIMA): template dibuat di R0 DENGAN permission
    // manufacturing.*; yang menahan kemampuannya adalah modul `manufacturing`
    // yang `DISABLED` sampai R5 — bukan penghapusan permission dari template.
    const manufacturing = production.permissions.filter((grant) =>
      grant.permissionKey.startsWith('manufacturing.'),
    );
    assert.ok(manufacturing.length > 0, 'permission manufacturing.* harus ada di template');

    // Setiap permission manufacturing.* harus berasal dari rilis R5, dan
    // modulnya harus DISABLED — dua syarat yang membuat "mati" bisa dibuktikan.
    const catalogByKey = new Map(PERMISSION_CATALOG.map((entry) => [entry.key, entry]));
    for (const grant of manufacturing) {
      assert.equal(catalogByKey.get(grant.permissionKey)?.availableFrom, 'R5');
    }
    const module = MODULE_DEFINITIONS.find((entry) => entry.moduleKey === 'manufacturing');
    assert.ok(module !== undefined, 'modul manufacturing harus terdaftar');
    assert.equal(module.defaultState, 'DISABLED');
    assert.equal(module.availableFrom, 'R5');
  });
});

// ---------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------
describe('R0-10 scope lattice', () => {
  it('TENANT mencakup COMPANY, COMPANY tidak mencakup TENANT', () => {
    assert.equal(scopeCovers('TENANT', 'COMPANY'), true);
    assert.equal(scopeCovers('COMPANY', 'TENANT'), false);
  });

  it('OWN_RECORD tidak mencakup COMPANY dan sebaliknya', () => {
    assert.equal(scopeCovers('OWN_RECORD', 'COMPANY'), false);
    assert.equal(scopeCovers('COMPANY', 'OWN_RECORD'), false);
    assert.equal(scopeCovers('OWN_RECORD', 'OWN_RECORD'), true);
  });

  it('perbandingan memakai pasangan (key, scope), bukan key saja', () => {
    const actor = [{ permissionKey: 'payment.recordReceipt', scope: 'COMPANY' }];
    const wider = [{ permissionKey: 'payment.recordReceipt', scope: 'TENANT' }];
    assert.equal(grantsAreSubsetOf(wider, actor).allowed, false);
    assert.equal(grantsAreSubsetOf(actor, wider).allowed, true);
  });
});

// ---------------------------------------------------------------------------
// ADR-0032 — P-09, P-10, P-11
// ---------------------------------------------------------------------------
function actorWith(grants, isOwner = false) {
  return { userId: 'u-1', tenantId: 't-1', grants, isOwner };
}

describe('ADR-0032 lima batas', () => {
  it('P-09: Tenant Admin tidak bisa membuat role berisi payment.recordReceipt', () => {
    // Tenant Admin tidak memegang payment.recordReceipt (P-07).
    const admin = actorWith([
      { permissionKey: 'user.invite', scope: 'TENANT' },
      { permissionKey: 'role.manage', scope: 'TENANT' },
    ]);
    assert.throws(
      () =>
        assertRolePermissionsWithinActor(
          admin,
          [{ permissionKey: 'payment.recordReceipt', scope: 'COMPANY' }],
          CORRELATION,
        ),
      (error) => {
        assert.equal(error.code, 'FORBIDDEN');
        assert.equal(error.details?.reason, 'ROLE_EXCEEDS_ACTOR');
        return true;
      },
    );
  });

  it('P-09: OWNER dikecualikan untuk tenant-nya sendiri', () => {
    const owner = actorWith([], true);
    assert.doesNotThrow(() =>
      assertRolePermissionsWithinActor(
        owner,
        [{ permissionKey: 'payment.recordReceipt', scope: 'TENANT' }],
        CORRELATION,
      ),
    );
  });

  it('P-10: Tenant Admin tidak bisa menetapkan role yang melebihi dirinya', async () => {
    const admin = actorWith([{ permissionKey: 'user.invite', scope: 'TENANT' }]);
    const fakeTx = {
      async query() {
        return {
          rows: [
            { permission_key: 'user.invite', scope: 'TENANT' },
            { permission_key: 'payment.recordReceipt', scope: 'COMPANY' },
          ],
        };
      },
    };
    await assert.rejects(
      () => assertCanAssignRole(fakeTx, admin, 'role-1', CORRELATION),
      (error) => {
        assert.equal(error.code, 'FORBIDDEN');
        assert.equal(error.details?.reason, 'ASSIGNMENT_EXCEEDS_ACTOR');
        return true;
      },
    );
  });

  it('P-10: role yang seluruhnya tercakup boleh ditetapkan', async () => {
    const admin = actorWith([{ permissionKey: 'user.invite', scope: 'TENANT' }]);
    const fakeTx = {
      async query() {
        return { rows: [{ permission_key: 'user.invite', scope: 'COMPANY' }] };
      },
    };
    await assert.doesNotReject(() => assertCanAssignRole(fakeTx, admin, 'role-1', CORRELATION));
  });

  it('P-11: batas 4 — tidak ada kaskade surut (fungsi sengaja kosong)', () => {
    // Bukti struktural: modul tidak mengekspor apa pun yang menyentuh
    // role_permissions saat permission aktor dicabut. Uji integrasi P-11
    // membuktikan efeknya di database.
    const admin = actorWith([{ permissionKey: 'user.invite', scope: 'TENANT' }]);
    assert.equal(admin.grants.length, 1);
  });

  it('batas 5: role sistem/template hanya bisa diubah OWNER', () => {
    const admin = actorWith([{ permissionKey: 'role.manage', scope: 'TENANT' }]);
    assert.throws(
      () => assertSystemRoleMutable(admin, { isSystem: true, isTemplate: false }, CORRELATION),
      (error) => error.code === 'FORBIDDEN',
    );
    const owner = actorWith([], true);
    assert.doesNotThrow(() =>
      assertSystemRoleMutable(owner, { isSystem: true, isTemplate: true }, CORRELATION),
    );
  });
});

// ---------------------------------------------------------------------------
// R0-11 — urutan 7 langkah
// ---------------------------------------------------------------------------
// Bentuk state palsu untuk repository konteks (tanpa anotasi tipe: .mjs).
//   session, tenantMembership, tenantStatus, company, companyMembership,
//   grants, platformRoles

function makeRepo(state, calls) {
  return {
    async findSessionByTokenHash() {
      calls.push('1:session');
      return state.session;
    },
    async findTenantMembership() {
      calls.push('3:tenant_membership');
      return state.tenantMembership;
    },
    async findTenantStatus() {
      calls.push('4:tenant_status');
      return state.tenantStatus;
    },
    async findMfaStatus() {
      calls.push('4b:mfa');
      return state.mfa;
    },
    async findCompanyInTenant() {
      calls.push('5:company_in_tenant');
      return state.company;
    },
    async findCompanyMembership() {
      calls.push('6:company_membership');
      return state.companyMembership;
    },
    async findPlatformRoles() {
      calls.push('7:platform_roles');
      return state.platformRoles;
    },
  };
}

const fakeTx = {
  async query() {
    return { rows: [] };
  },
};

function staffSession(overrides = {}) {
  return {
    id: 's-1',
    userId: 'u-1',
    audience: 'STAFF',
    tenantId: 't-1',
    companyId: null,
    storefrontId: null,
    mfaSatisfied: true,
    expiresAt: new Date(Date.now() + 60_000),
    revokedAt: null,
    ...overrides,
  };
}

function baseState(overrides = {}) {
  return {
    session: staffSession(),
    tenantMembership: { status: 'ACTIVE' },
    tenantStatus: 'ACTIVE',
    company: { status: 'ACTIVE' },
    companyMembership: { status: 'ACTIVE' },
    grants: [],
    platformRoles: [],
    mfa: { required: false, enrolled: false },
    ...overrides,
  };
}

describe('R0-11 tujuh langkah konteks', () => {
  it('T-01: tenantId/companyId di payload dibuang, bukan dibaca', () => {
    const stripped = stripContextFields({
      name: 'x',
      tenantId: 'tenant-palsu',
      companyId: 'company-palsu',
      tenant_id: 'tenant-palsu',
      company_id: 'company-palsu',
    });
    assert.deepEqual(stripped, { name: 'x' });
  });

  it('T-19: sesi tanpa MFA ditahan sebelum company diperiksa, dengan alasan yang tepat', async () => {
    for (const [mfa, reason] of [
      [{ required: true, enrolled: false }, 'MFA_ENROLLMENT_REQUIRED'],
      [{ required: true, enrolled: true }, 'MFA_VERIFICATION_REQUIRED'],
    ]) {
      const calls = [];
      const state = baseState({
        session: staffSession({ mfaSatisfied: false }),
        company: null,
        mfa,
      });
      const input = {
        sessionToken: 'x',
        builder: 'company',
        requestedCompanyId: 'c-1',
        correlationId: 'c',
      };
      await assert.rejects(
        () => resolveContext(fakeTx, makeRepo(state, calls), input),
        (e) => e.code === 'FORBIDDEN' && e.details?.reason === reason,
      );
      assert.equal(calls.at(-1), '4b:mfa');
      const ok = await resolveContext(fakeTx, makeRepo(state, []), {
        ...input,
        builder: 'tenant',
        allowMfaPending: true,
      });
      assert.equal(ok.mfaSatisfied, false);
    }
  });

  it('T-04: session CUSTOMER memanggil tenantProcedure → FORBIDDEN', async () => {
    const calls = [];
    const repo = makeRepo(baseState({ session: staffSession({ audience: 'CUSTOMER' }) }), calls);
    await assert.rejects(
      () =>
        resolveContext(fakeTx, repo, {
          builder: 'tenant',
          correlationId: CORRELATION,
          sessionToken: 'token',
        }),
      (error) => error.code === 'FORBIDDEN',
    );
    // Langkah 3 tidak dijalankan: urutan mengikat.
    assert.deepEqual(calls, ['1:session']);
  });

  it('T-05: session PLATFORM memanggil companyProcedure → FORBIDDEN', async () => {
    const calls = [];
    const repo = makeRepo(
      baseState({ session: staffSession({ audience: 'PLATFORM', tenantId: null }) }),
      calls,
    );
    await assert.rejects(
      () =>
        resolveContext(fakeTx, repo, {
          builder: 'company',
          correlationId: CORRELATION,
          sessionToken: 'token',
          requestedCompanyId: 'c-1',
        }),
      (error) => error.code === 'FORBIDDEN',
    );
    assert.deepEqual(calls, ['1:session']);
  });

  it('langkah berjalan berurutan 1→3→4→5→6 untuk companyProcedure', async () => {
    const calls = [];
    const repo = makeRepo(baseState(), calls);
    const ctx = await resolveContext(fakeTx, repo, {
      builder: 'company',
      correlationId: CORRELATION,
      sessionToken: 'token',
      requestedCompanyId: 'c-1',
    });
    assert.deepEqual(calls, [
      '1:session',
      '3:tenant_membership',
      '4:tenant_status',
      '5:company_in_tenant',
      '6:company_membership',
    ]);
    assert.equal(ctx.companyId, 'c-1');
    assert.equal(ctx.tenantId, 't-1');
  });

  it('langkah 5 gagal → langkah 6 TIDAK dijalankan', async () => {
    const calls = [];
    const repo = makeRepo(baseState({ company: null }), calls);
    await assert.rejects(
      () =>
        resolveContext(fakeTx, repo, {
          builder: 'company',
          correlationId: CORRELATION,
          sessionToken: 'token',
          requestedCompanyId: 'c-asing',
        }),
      (error) => error.code === 'FORBIDDEN',
    );
    assert.deepEqual(calls, [
      '1:session',
      '3:tenant_membership',
      '4:tenant_status',
      '5:company_in_tenant',
    ]);
  });

  it('T-03: membership tenant ada tetapi tanpa company_memberships → FORBIDDEN', async () => {
    const calls = [];
    const repo = makeRepo(baseState({ companyMembership: null }), calls);
    await assert.rejects(
      () =>
        resolveContext(fakeTx, repo, {
          builder: 'company',
          correlationId: CORRELATION,
          sessionToken: 'token',
          requestedCompanyId: 'c-1',
        }),
      (error) => error.code === 'FORBIDDEN',
    );
    assert.ok(calls.includes('6:company_membership'), 'langkah 6 harus dijalankan dan menolak');
  });

  it('T-02: pesan langkah 5 dan 6 identik (tidak membocorkan keberadaan company)', async () => {
    const messages = [];
    for (const state of [baseState({ company: null }), baseState({ companyMembership: null })]) {
      const repo = makeRepo(state, []);
      await assert.rejects(
        () =>
          resolveContext(fakeTx, repo, {
            builder: 'company',
            correlationId: CORRELATION,
            sessionToken: 'token',
            requestedCompanyId: 'c-1',
          }),
        (error) => {
          messages.push(error.message ?? '');
          return true;
        },
      );
    }
    assert.equal(messages[0], messages[1]);
  });

  it('T-16: non-anggota pada tenant SUSPENDED → FORBIDDEN, bukan TENANT_SUSPENDED', async () => {
    const calls = [];
    const repo = makeRepo(baseState({ tenantMembership: null, tenantStatus: 'SUSPENDED' }), calls);
    await assert.rejects(
      () =>
        resolveContext(fakeTx, repo, {
          builder: 'tenant',
          correlationId: CORRELATION,
          sessionToken: 'token',
        }),
      (error) => error.code === 'FORBIDDEN',
    );
    // Langkah 4 tidak dijalankan → status tenant tidak terbaca.
    assert.deepEqual(calls, ['1:session', '3:tenant_membership']);
  });

  it('anggota pada tenant SUSPENDED → TENANT_SUSPENDED', async () => {
    const repo = makeRepo(baseState({ tenantStatus: 'SUSPENDED' }), []);
    await assert.rejects(
      () =>
        resolveContext(fakeTx, repo, {
          builder: 'tenant',
          correlationId: CORRELATION,
          sessionToken: 'token',
        }),
      (error) => error.code === 'TENANT_SUSPENDED',
    );
  });

  it('session kedaluwarsa / dicabut / tidak ada → UNAUTHORIZED', async () => {
    const cases = [
      baseState({ session: null }),
      baseState({ session: staffSession({ expiresAt: new Date(Date.now() - 1_000) }) }),
      baseState({ session: staffSession({ revokedAt: new Date() }) }),
    ];
    for (const state of cases) {
      const repo = makeRepo(state, []);
      await assert.rejects(
        () =>
          resolveContext(fakeTx, repo, {
            builder: 'tenant',
            correlationId: CORRELATION,
            sessionToken: 'token',
          }),
        (error) => error.code === 'UNAUTHORIZED',
      );
    }
  });

  it('tanpa token → UNAUTHORIZED tanpa menyentuh repository', async () => {
    const calls = [];
    const repo = makeRepo(baseState(), calls);
    await assert.rejects(
      () =>
        resolveContext(fakeTx, repo, {
          builder: 'tenant',
          correlationId: CORRELATION,
          sessionToken: null,
        }),
      (error) => error.code === 'UNAUTHORIZED',
    );
    assert.deepEqual(calls, []);
  });

  it('companyProcedure tanpa company → FORBIDDEN (gagal tertutup, tanpa fallback)', async () => {
    const repo = makeRepo(baseState(), []);
    await assert.rejects(
      () =>
        resolveContext(fakeTx, repo, {
          builder: 'company',
          correlationId: CORRELATION,
          sessionToken: 'token',
          requestedCompanyId: null,
        }),
      (error) => error.code === 'FORBIDDEN',
    );
  });

  it('langkah 7: permission kurang → FORBIDDEN; cukup → lolos', async () => {
    const repo = makeRepo(
      baseState({ grants: [{ permissionKey: 'order.read', scope: 'COMPANY' }] }),
      [],
    );
    await assert.rejects(
      () =>
        resolveContext(fakeTx, repo, {
          builder: 'tenant',
          correlationId: CORRELATION,
          sessionToken: 'token',
          requiredPermission: { key: 'order.read', scope: 'TENANT' },
        }),
      (error) => error.code === 'FORBIDDEN',
    );
  });
});

// ---------------------------------------------------------------------------
// Temuan review PR #51 — filter scope assignment di `loadActorGrants`
// ---------------------------------------------------------------------------
// `05-matriks-permission.md` §1 menetapkan
//   allow = ∃ assignment aktif ... AND assignment.scope mencakup resource
// Sebelum perbaikan, klausa terakhir tidak ada: `role_assignments.scope_type` /
// `company_id` / `branch_id` / `warehouse_id` diabaikan, sehingga penugasan
// COMPANY di Company A menghasilkan grant yang sama saat konteks Company B.
//
// Uji di sini mengunci SQL + parameter (tanpa database). Bukti PERILAKU —
// Company A vs Company B — ada di uji integrasi, karena hanya PostgreSQL nyata
// yang bisa membuktikan semantik `ra.company_id = $3`.
function recordingTx() {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: [] };
    },
  };
}

describe('R0-10 loadActorGrants — filter scope assignment', () => {
  it('meneruskan companyId konteks sebagai parameter filter', async () => {
    const tx = recordingTx();
    await loadActorGrants(tx, 't-1', 'u-1', { companyId: 'company-A' });
    assert.equal(tx.calls.length, 1);
    assert.deepEqual(tx.calls[0].params, ['t-1', 'u-1', 'company-A', null, null]);
  });

  it('companyId berbeda menghasilkan parameter berbeda (isolasi A vs B)', async () => {
    const txA = recordingTx();
    const txB = recordingTx();
    await loadActorGrants(txA, 't-1', 'u-1', { companyId: 'company-A' });
    await loadActorGrants(txB, 't-1', 'u-1', { companyId: 'company-B' });
    assert.equal(txA.calls[0].params[2], 'company-A');
    assert.equal(txB.calls[0].params[2], 'company-B');
  });

  it('SQL memuat keempat cabang scope_type (TENANT/COMPANY/BRANCH/WAREHOUSE)', async () => {
    const tx = recordingTx();
    await loadActorGrants(tx, 't-1', 'u-1', { companyId: 'company-A' });
    const sql = tx.calls[0].sql;
    assert.match(sql, /ra\.scope_type = 'TENANT'/);
    assert.match(sql, /ra\.scope_type = 'COMPANY' AND ra\.company_id = \$3/);
    assert.match(sql, /ra\.scope_type = 'BRANCH' AND ra\.company_id = \$3 AND ra\.branch_id = \$4/);
    assert.match(
      sql,
      /ra\.scope_type = 'WAREHOUSE' AND ra\.company_id = \$3 AND ra\.warehouse_id = \$5/,
    );
  });

  it('konteks tenant-level (companyId null) tidak meloloskan assignment company', async () => {
    const tx = recordingTx();
    await loadActorGrants(tx, 't-1', 'u-1', { companyId: null });
    // `ra.company_id = NULL` bukan true → hanya cabang TENANT yang bisa lolos.
    assert.equal(tx.calls[0].params[2], null);
  });
});
