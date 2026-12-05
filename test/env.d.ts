/// <reference types="../worker-configuration.d.ts" />
import type { D1Migration } from '@cloudflare/vitest-plugin';

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Cloudflare.Env {
    TEST_MIGRATIONS: D1Migration[];
  }
}
