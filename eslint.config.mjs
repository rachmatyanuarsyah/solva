// Konfigurasi ESLint 9 (flat config) untuk seluruh monorepo.
// Preset tinggal di packages/config supaya paket dan aplikasi memakai aturan yang sama.
export { default } from './packages/config/eslint/base.mjs';
