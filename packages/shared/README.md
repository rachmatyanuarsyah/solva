# @solva/shared

Tipe dan utilitas murni yang dipakai lebih dari satu paket: tipe ID bertipe
(`TenantId`, `CompanyId`), `Result`, dan aritmetika uang tanpa floating point
(ADR-011).

Paket ini **tidak** boleh berisi aturan bisnis — domain per modul tinggal di
`packages/domain` (dibentuk pada task modulnya).

```bash
pnpm --filter @solva/shared build
```

## Aturan yang dijaga

- Nominal uang adalah `string`, bukan `number`; operasi lewat `addMoney`.
- ID memakai tipe bertipe supaya tenant dan company tidak tertukar.
