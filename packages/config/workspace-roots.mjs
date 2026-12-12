// Satu-satunya tempat nama folder aplikasi pertama ditulis.
//
// Blueprint §7.3 menamai container server `apps/server`. Scaffold R0-03 sempat
// memakai `apps/api`; keputusan final Principal Architect (R0-05b) adalah
// `apps/server` — `apps/api` hanyalah artefak scaffold, dan nama `api` ambigu
// karena repo sudah punya `api/openapi.yaml` (kontrak REST publik).
// Semua workflow, Makefile, Dockerfile, dan skrip memakai ekspor di bawah ini
// sehingga rename hanya perlu mengubah SATU baris (`server`).
//
// Dipakai dari:
//   - .github/workflows/ci.yml   (lewat `node --input-type=module -e`)
//   - Makefile                   (lewat `node --input-type=module -e`)
//   - docker-compose.yml         (default SOLVA_SERVER_DIR)
//   - deploy/Dockerfile.server   (build arg SERVER_DIR)
//   - scripts/check-workspace-roots.mjs (memastikan semuanya setuju)
export const server = 'server';
export const web = 'web';

/** Nama paket npm untuk tiap aplikasi. */
export const packageName = {
  server: `@solva/${server}`,
  web: `@solva/${web}`,
};
