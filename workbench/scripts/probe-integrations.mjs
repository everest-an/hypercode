#!/usr/bin/env node
// Read-only contract probe for HyperCode external integrations. No secrets, no mutations.
const checks = [
  {
    name: "hypercode shared health",
    url: "https://acme.cloud.awareliquid.ai/shared/api/health",
    expect: (r, body) => r.status === 200,
  },
  {
    name: "hypercode cloud web",
    url: "https://acme.cloud.awareliquid.ai/",
    expect: (r) => r.status === 200,
  },
  {
    name: "trust3 models requires auth",
    url: "https://api.trust3.pro/v1/models",
    expect: (r, body) => r.status === 401 && /API_KEY_(REQUIRED|INVALID)/i.test(body),
  },
  {
    name: "trust3 device token envelope",
    url: "https://api.trust3.pro/api/v1/hypercode/device/token",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device_code: "probe-invalid" }),
    expect: (r, body) => {
      if (r.status !== 200) return false;
      try {
        const parsed = JSON.parse(body);
        return parsed.code === 0 && parsed.data?.status === "expired";
      } catch {
        return false;
      }
    },
  },
  {
    name: "awareness onboarding templates",
    url: "https://awareness.market/api/v1/onboarding/templates",
    expect: (r, body) => r.status === 200 && Array.isArray(JSON.parse(body).templates),
  },
  {
    name: "mdhub health",
    url: "https://app.mdhub.md/api/health",
    expect: (r, body) => r.status === 200 && JSON.parse(body).ok === true,
  },
  {
    name: "mdhub auth me requires session",
    url: "https://app.mdhub.md/api/auth/me",
    expect: (r, body) => r.status === 401 && /unauthorized/i.test(body),
  },
];

let failed = 0;
for (const check of checks) {
  const started = Date.now();
  try {
    const response = await fetch(check.url, {
      method: check.method ?? "GET",
      headers: check.headers,
      body: check.body,
      signal: AbortSignal.timeout(20_000),
    });
    const body = await response.text();
    const ok = check.expect(response, body);
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"} ${check.name} (${response.status}, ${Date.now() - started}ms)`);
    if (!ok) console.log(body.slice(0, 240));
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${check.name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
if (failed) {
  console.error(`${failed} probe(s) failed`);
  process.exit(1);
}
console.log("ALL_INTEGRATION_PROBES_PASS");
