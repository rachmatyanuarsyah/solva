# @solva/db

Koneksi PostgreSQL + Drizzle ORM. **Belum ada schema bisnis di sini** — schema
fisik R0 dimiliki R0-06 dan mengikuti `docs/contracts/r0/01-erd-fisik-r0.md`.

## Isi

| Berkas                | Isi                                                                                                   |
| --------------------- | ----------------------------------------------------------------------------------------------------- |
| `src/env.ts`          | `loadDatabaseConfig()` — membaca `DATABASE_URL`, `DATABASE_POOL_MAX`, `DATABASE_STATEMENT_TIMEOUT_MS` |
| `src/client.ts`       | `createDb()` — membuat `Pool` + instance Drizzle, tanpa koneksi global                                |
| `src/schema/index.ts` | Kosong dengan sengaja; diisi R0-06                                                                    |
| `drizzle.config.ts`   | Konfigurasi `drizzle-kit generate/check`                                                              |

## Pemakaian

```ts
import { createDb, loadDatabaseConfig, unwrap } from '@solva/db';

const handle = createDb(unwrap(loadDatabaseConfig()));
await handle.close();
```

## Yang sengaja TIDAK ada

- Tabel, migration, RLS, helper `SET LOCAL`, trigger. Semua itu area wajib
  review manusia dan menjadi lingkup R0-06/R0-07/R0-08.
