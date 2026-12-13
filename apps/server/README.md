# @solva/server

Server aplikasi Solva — `apps/server` di blueprint §7.3 (tRPC + HTTP routes).
Nama direktori mengikuti keputusan final Principal Architect pada R0-05b:
`apps/server`, bukan `apps/api` (artefak scaffold R0-03).

## Isi R0-03

Kerangka saja: HTTP server `node:http` tanpa dependency runtime pihak ketiga,
endpoint `GET /health`, pembacaan konfigurasi dari environment, dan shutdown
SIGINT/SIGTERM yang rapi.

```bash
pnpm --filter @solva/server build
node apps/server/dist/index.js
curl http://127.0.0.1:3000/health
```

## Yang menyusul (bukan lingkup R0-03)

| Lingkup                           | Task         |
| --------------------------------- | ------------ |
| Router tRPC + 6 jenis procedure   | R0-09, R0-13 |
| Middleware konteks tenant/company | R0-11        |
| RBAC + scope guard                | R0-10        |
| Outbox / idempotency              | R0-14        |
