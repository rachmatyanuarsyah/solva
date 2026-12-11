// Preset ESLint 9 flat config untuk Solva.
// Dipakai oleh eslint.config.mjs di root, sehingga semua paket & aplikasi
// tunduk pada aturan yang sama tanpa menduplikasi konfigurasi.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettierConfig from 'eslint-config-prettier';

export const ignores = [
  '**/node_modules/**',
  '**/dist/**',
  // Output kompilasi tes (`tsc -p tsconfig.test.json`). Tanpa ini, ESLint
  // memeriksa JavaScript hasil build dan melaporkan `process`/`fetch` sebagai
  // undefined — kegagalan yang tidak ada hubungannya dengan kode sumber.
  '**/.test-dist/**',
  '**/.turbo/**',
  '**/coverage/**',
  '**/*.d.ts',
  '**/migrations/**',
];

export default tseslint.config(
  { ignores },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    name: 'solva/prettier-compat',
    rules: { ...(prettierConfig.rules ?? {}) },
  },
  {
    name: 'solva/overrides',
    files: ['**/*.{ts,tsx,mts,cts}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
    },
    rules: {
      // TypeScript sudah memeriksa identifier; `no-undef` hanya menghasilkan false positive.
      'no-undef': 'off',
      'no-unused-vars': 'off',
      // Batas publik tidak boleh memakai `any` (kriteria R0-03 di issue #8).
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      eqeqeq: ['error', 'always'],
      'no-console': 'off',
    },
  },
);
