import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Apple's download page can answer with an HTML "Shield" error page. Shipping
// that as a .cer turns every purchase into a generic verification failure, so
// pin the published SHA-256 fingerprints.
test("App Store root certificates are the real Apple DER roots", () => {
  const g2 = new X509Certificate(
    readFileSync(new URL("../apps/server/src/certs/AppleRootCA-G2.cer", import.meta.url)),
  );
  const g3 = new X509Certificate(
    readFileSync(new URL("../apps/server/src/certs/AppleRootCA-G3.cer", import.meta.url)),
  );
  assert.match(g2.subject, /Apple Root CA - G2/);
  assert.match(g3.subject, /Apple Root CA - G3/);
  assert.equal(
    g2.fingerprint256,
    "C2:B9:B0:42:DD:57:83:0E:7D:11:7D:AC:55:AC:8A:E1:94:07:D3:8E:41:D8:8F:32:15:BC:3A:89:04:44:A0:50",
  );
  assert.equal(
    g3.fingerprint256,
    "63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79",
  );
  assert.ok(Date.parse(g2.validTo) > Date.now());
  assert.ok(Date.parse(g3.validTo) > Date.now());
});
