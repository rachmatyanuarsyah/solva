/**
 * CLI provisioning — R0-15 (3.1.1.5).
 *
 * TIDAK ADA LAYAR provisioning di R0. Ini keputusan yang tercatat dan
 * diserahkan ke SPM untuk disahkan (butir 10 delegasi N10).
 *
 * Pemakaian:
 *   node dist/cli/provision.js --file tenant.json
 *   node dist/cli/provision.js --seed-registry
 *
 * `--file` menerima JSON berbentuk `ProvisionTenantInput` tanpa
 * `correlationId` (dibuat di sini). `idempotencyKey` WAJIB ada di file: CLI
 * tidak mengarang key, karena key acak membuat setiap retry menjadi
 * provisioning baru.
 */
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { provisionTenant, verifyProvisionedTenant } from '../provisioning/provision.js';
import { seedRegistry } from '../registry/seed.js';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`Environment ${name} wajib diisi`);
  }
  return value;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const pool = new Pool({ connectionString: requireEnv('DATABASE_URL'), max: 2 });

  try {
    if (args.includes('--seed-registry')) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await seedRegistry(client);
        await client.query('COMMIT');
        process.stdout.write(
          `Registry ter-seed: ${result.modules} modul, ${result.parameters} parameter, ${result.permissions} permission\n`,
        );
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
      return;
    }

    const fileIndex = args.indexOf('--file');
    const filePath = fileIndex >= 0 ? args[fileIndex + 1] : undefined;
    if (filePath === undefined) {
      throw new Error('Pemakaian: --file <tenant.json> | --seed-registry');
    }

    const raw = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>;
    const correlationId = randomUUID();

    const result = await provisionTenant(pool, {
      ...(raw as unknown as Parameters<typeof provisionTenant>[1]),
      correlationId,
    });

    const client = await pool.connect();
    try {
      const missing = await verifyProvisionedTenant(client, result.tenantId);
      process.stdout.write(
        `${JSON.stringify(
          {
            correlationId,
            tenantId: result.tenantId,
            companyId: result.companyId,
            storefrontId: result.storefrontId,
            replayed: result.replayed,
            missingArtifacts: missing,
          },
          null,
          2,
        )}\n`,
      );
      if (missing.length > 0) {
        process.exitCode = 1;
      }
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
