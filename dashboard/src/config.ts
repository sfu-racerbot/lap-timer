// Deployment configuration, fixed at build time (Vite env variables) with
// runtime overrides in Settings. See docs/DEPLOYMENT.md.
//
//   VITE_API_BASE   backend API base, default '/api/v1' (same origin)
//   VITE_TIMER_ID   timer to offer by default, e.g. 'lt-01'
//   BASE_PATH       (vite.config.ts) URL path the site is served under

const env = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env ?? {};

export const DEFAULT_API_BASE: string = env.VITE_API_BASE || '/api/v1';
export const DEFAULT_TIMER_ID: string = env.VITE_TIMER_ID || '';
