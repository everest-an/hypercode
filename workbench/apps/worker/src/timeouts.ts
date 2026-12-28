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

// Busy single-page apps keep long-polling/analytics connections open forever.
// Cap the post-load idle wait so interactive pages become usable promptly.
function networkIdleTimeout() {
  const raw = Number(process.env.WORKER_NETWORK_IDLE_MS ?? 2_000);
  return Number.isFinite(raw) ? Math.max(0, Math.min(15_000, raw)) : 2_000;
}

export const networkIdleTimeoutMs = networkIdleTimeout();
