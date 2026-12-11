# @solva/web

Admin SPA + platform console. Vite + React + TypeScript, mengonsumsi tipe dan
utilitas dari `@solva/shared`.

```bash
pnpm --filter @solva/web dev      # http://127.0.0.1:5173
pnpm --filter @solva/web build
```

`vite.config.ts` mem-proxy `/api` ke `API_BASE_URL` (default `http://127.0.0.1:3000`),
sehingga layar admin bisa memanggil server lokal tanpa konfigurasi tambahan.

## Yang menyusul

| Lingkup                     | Task  |
| --------------------------- | ----- |
| Layar admin SCR-001/002/003 | R0-12 |
| Login, MFA, sesi            | R0-09 |
| Menu berbasis permission    | R0-10 |

Layar saat ini hanya kerangka: menampilkan status API dan satu contoh
`formatMoney`. Tidak ada autentikasi palsu dan tidak ada data contoh yang
seolah-olah nyata.
