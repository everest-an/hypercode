// Long navigations and uploads need more than the original 30–60 seconds.
// Clamp malformed values so a typo cannot make timers invalid.
export const navigationTimeoutMs = Math.max(
  5_000,
  Number(process.env.WORKER_NAVIGATION_TIMEOUT_MS ?? 120_000) || 120_000,
);

export const requestTimeoutMs = Math.max(
  5_000,
  Number(process.env.WORKER_REQUEST_TIMEOUT_MS ?? 180_000) || 180_000,
);
