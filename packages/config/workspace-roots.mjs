// Satu-satunya tempat nama folder aplikasi pertama ditulis.
//
// Blueprint §7.3 menamai container server `apps/server`, sedangkan scaffold
// R0-03 memakai `apps/api`. Keputusan itu milik Principal Architect dan belum
// diambil. Semua workflow, Makefile, Dockerfile, dan skrip memakai ekspor di
// bawah ini sehingga rename hanya perlu mengubah SATU baris (`server`).
//
// Dipakai dari:
//   - .github/workflows/ci.yml   (lewat `node --input-type=module -e`)
//   - Makefile                   (lewat `node --input-type=module -e`)
//   - docker-compose.yml         (default SOLVA_SERVER_DIR)
//   - deploy/Dockerfile.server   (build arg SERVER_DIR)
//   - scripts/check-workspace-roots.mjs (memastikan semuanya setuju)
export const server = 'api';
export const web = 'web';

/** Nama paket npm untuk tiap aplikasi. */
export const packageName = {
  server: `@solva/${server}`,
  web: `@solva/${web}`,
};
