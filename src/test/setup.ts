import '@testing-library/jest-dom'
import { vi } from 'vitest'
import { SUPABASE_TEST_URL } from './supabaseTestUrl'

// Provide Supabase env vars for tests. stubEnv updates the env shared by every
// module (import.meta is per-module) and takes precedence over .env.local.
vi.stubEnv('VITE_SUPABASE_URL', SUPABASE_TEST_URL)
vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'test-anon-key')

// Node 25+ defines its own localStorage global, which stops Vitest exposing
// jsdom's version. Point the storage globals at jsdom explicitly.
const { jsdom } = globalThis as unknown as { jsdom: { window: Window } }
for (const key of ['localStorage', 'sessionStorage'] as const) {
  Object.defineProperty(globalThis, key, {
    value:        jsdom.window[key],
    configurable: true,
    writable:     true,
  })
}
