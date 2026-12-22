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
  // apps/storefront: hasil build React Router, server terkompilasi, tipe hasil typegen.
  'apps/storefront/build/**',
  'apps/storefront/dist-server/**',
  'apps/storefront/.react-router/**',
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
  {
    // Kontrak R1a `04` §5.2 (AT-POST-07): factory mesin posting ber-port hanya
    // untuk uji. Kode aplikasi/paket tidak boleh mengimpornya.
    name: 'solva/no-domain-testing-in-src',
    files: [
      'apps/*/src/**/*.{ts,tsx,mts,cts}',
      'packages/*/src/**/*.{ts,tsx,mts,cts}',
      'src/**/*.{ts,tsx,mts,cts}',
    ],
    ignores: ['packages/domain/src/testing.ts', 'src/testing.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@solva/domain/testing',
              message: 'Hanya untuk kode uji (kontrak R1a 04 §5.2).',
            },
          ],
          patterns: [
            {
              group: ['**/inventory/posting.js', '**/inventory/posting'],
              importNames: ['createInventoryPoster'],
              message: 'createInventoryPoster hanya lewat @solva/domain/testing di kode uji.',
            },
          ],
        },
      ],
    },
  },
);
