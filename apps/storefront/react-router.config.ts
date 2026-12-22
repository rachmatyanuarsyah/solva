import type { Config } from '@react-router/dev/config';

// ADR-015: framework mode, SSR. Server Node kustom (server/server.ts) memegang cache HTML.
export default {
  appDirectory: 'app',
  ssr: true,
} satisfies Config;
