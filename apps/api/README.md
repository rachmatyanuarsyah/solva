# @solva/api

Server aplikasi Solva — padanan `apps/server` di blueprint §7.3 (tRPC + HTTP
routes). Nama direktori mengikuti keputusan Owner pada R0-03.

## Isi R0-03

Kerangka saja: HTTP server `node:http` tanpa dependency runtime pihak ketiga,
endpoint `GET /health`, pembacaan konfigurasi dari environment, dan shutdown
SIGINT/SIGTERM yang rapi.

```bash
pnpm --filter @solva/api build
node apps/api/dist/index.js
curl http://127.0.0.1:3000/health
```

## Yang menyusul (bukan lingkup R0-03)

| Lingkup                           | Task         |
| --------------------------------- | ------------ |
| Router tRPC + 6 jenis procedure   | R0-09, R0-13 |
| Middleware konteks tenant/company | R0-11        |
| RBAC + scope guard                | R0-10        |
| Outbox / idempotency              | R0-14        |
