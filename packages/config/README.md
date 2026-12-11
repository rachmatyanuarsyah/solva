# @solva/config

Preset bersama supaya seluruh workspace memakai aturan yang identik.

| Berkas               | Isi                                                                  |
| -------------------- | -------------------------------------------------------------------- |
| `tsconfig/base.json` | TypeScript `strict` penuh, `NodeNext`, target ES2022                 |
| `eslint/base.mjs`    | ESLint 9 flat config + `typescript-eslint` + kompatibilitas Prettier |

## Pemakaian

`tsconfig` paket/aplikasi:

```json
{ "extends": "../../tsconfig.base.json" }
```

Root `tsconfig.base.json` meneruskan ke `packages/config/tsconfig/base.json`, sehingga
satu tempat perubahan berlaku untuk semua. `eslint.config.mjs` di root meng-`export`
`packages/config/eslint/base.mjs`.

Paket ini tidak punya skrip `build`/`typecheck` — ia hanya berisi berkas konfigurasi.
