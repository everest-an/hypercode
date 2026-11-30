#!/usr/bin/env bash
# HyperCode macOS desktop signing/notarization for the migrated desktop package.
#
#   sign-desktop-macos-hc.sh <out dir> <app tarball>...
#
# Each input is the unsigned opencode-desktop-mac-<arch>.app.tar produced by `bun run pack`.
# Signs the .app inside-out with hardened runtime, notarizes with the APPLE_ID app-specific password,
# staples, then writes hypercode-desktop-mac-<arch>.{zip,dmg} from the stapled app.
#
# Why not let electron-builder sign: on macOS 26 runners its temporary keychain setup fails with
# "SecKeychainUnlock: passphrase not correct" (security set-key-partition-list). We import the certificate
# with -A (allow all apps) into our own keychain and never call set-key-partition-list.
#
# Requires: MAC_CERT_P12_BASE64, MAC_CERT_PASSWORD, APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID.
set -euo pipefail

release_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
die() { echo "::error::$*" >&2; exit 1; }

out=${1:?usage: sign-desktop-macos-hc.sh <out dir> <app tarball>...}
shift
[ "$#" -ge 1 ] || die "no app tarballs given"
mkdir -p "$out"
apps=$(mktemp -d)

for var in MAC_CERT_P12_BASE64 MAC_CERT_PASSWORD APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID; do
  [ -n "${!var:-}" ] || die "$var is empty; cannot sign/notarize"
done

# Import the Developer ID certificate into an isolated, unlocked keychain. -A grants codesign access, so
# no `security set-key-partition-list` (which fails on macOS 26) is needed.
keychain=hc-sign.keychain
keychain_password="hc-sign-$(openssl rand -hex 12)"
security delete-keychain "$keychain" 2>/dev/null || true
security create-keychain -p "$keychain_password" "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -t 3600 -u "$keychain"
p12=$(mktemp)
# CSC_LINK-style secrets may be a data URL (data:...;base64,...) or plain base64. Strip an optional
# "base64," prefix and whitespace, then decode. Log size + DER magic so a bad value is diagnosable.
node -e '
const fs = require("fs");
let v = process.env.MAC_CERT_P12_BASE64 || "";
const i = v.indexOf("base64,");
if (i >= 0) v = v.slice(i + "base64,".length);
v = v.replace(/\s+/g, "");
const b = Buffer.from(v, "base64");
process.stderr.write(`p12 bytes=${b.length} magic=${b.subarray(0, 4).toString("hex")}\n`);
fs.writeFileSync(process.argv[1], b);
' "$p12"
if ! security import "$p12" -f pkcs12 -k "$keychain" -P "$MAC_CERT_PASSWORD" -T /usr/bin/codesign -A; then
  echo "pkcs12 auto-import failed (file type: $(file -b "$p12")); converting to PEM"
  openssl pkcs12 -in "$p12" -nodes -passin "pass:$MAC_CERT_PASSWORD" -out "$p12.pem" \
    || die "cannot read the p12 with openssl (wrong password or unsupported format)"
  security import "$p12.pem" -f openssl -k "$keychain" -P "" -T /usr/bin/codesign -A \
    || die "PEM import failed"
fi
rm -f "$p12" "$p12.pem"
# Authorize non-interactive codesign access to the private key. Without this the first codesign blocks on a
# keychain access prompt on a headless runner and the job hangs. Use the same password the keychain was
# created with (electron-builder failed here because it passed a different one).
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$keychain_password" "$keychain" \
  || die "set-key-partition-list failed"
security list-keychains -d user -s "$keychain" "$HOME/Library/Keychains/login.keychain-db"
security default-keychain -s "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain" || die "unlock-keychain failed"

identity=$(security find-identity -v -p codesigning "$keychain" | sed -n 's/.*"\(Developer ID Application:.*\)"/\1/p' | head -n 1)
[ -n "$identity" ] || die "Developer ID Application identity not found in $keychain"

sign() {
  codesign --force --timestamp --options runtime --entitlements "$2" --sign "$identity" "$1"
}

bundle() {
  find "$apps/$1" -mindepth 1 -maxdepth 1 -name '*.app' -type d
}

for tarball in "$@"; do
  arch=$(basename "$tarball" .app.tar)
  arch=${arch#opencode-desktop-mac-}
  [ "$arch" = arm64 ] || [ "$arch" = x64 ] || die "Unexpected app tarball: $tarball"
  mkdir -p "$apps/$arch"
  tar -xf "$tarball" -C "$apps/$arch"

  app=$(bundle "$arch")
  [ -n "$app" ] || die "Expected exactly one .app bundle in $tarball"
  [ "$(printf '%s\n' "$app" | wc -l | tr -d ' ')" = "1" ] || die "Expected exactly one .app bundle in $tarball"

  # Every nested Mach-O file and bundle, deepest first, then the app itself.
  list=$(mktemp)
  {
    find "$app/Contents" -type f -print0 | while IFS= read -r -d '' file; do
      case "$(file -b --mime-type "$file")" in application/x-mach-binary*) printf '%s\n' "$file" ;; esac
    done
    find "$app/Contents" -type d \( -name '*.app' -o -name '*.framework' \) -print
  } | awk -F/ '{ print NF "\t" $0 }' | sort -t "$(printf '\t')" -k1,1nr | cut -f2- > "$list"
  echo "Signing $(wc -l < "$list" | tr -d ' ') items in $app"
  while IFS= read -r item; do
    if [ "$item" = "$app/Contents/Resources/opencode-cli" ]; then
      sign "$item" "$release_dir/entitlements/desktop-cli.plist"
    else
      sign "$item" "$release_dir/entitlements/desktop.plist"
    fi
  done < "$list"
  sign "$app" "$release_dir/entitlements/desktop.plist"
  codesign --verify --deep --strict --verbose=2 "$app"
done

# Notarize every app in one submission, then fail the build unless Apple accepted it.
ditto -c -k --sequesterRsrc "$apps" "$apps.zip"
xcrun notarytool submit "$apps.zip" \
  --apple-id "$APPLE_ID" \
  --password "$APPLE_APP_SPECIFIC_PASSWORD" \
  --team-id "$APPLE_TEAM_ID" \
  --wait --timeout 60m --output-format json > "$apps.json"
cat "$apps.json"
[ "$(jq -r .status "$apps.json")" = "Accepted" ] || die "Notarization was not accepted; see output above"

for dir in "$apps"/*; do
  arch=$(basename "$dir")
  app=$(bundle "$arch")
  name=$(basename "$app")
  xcrun stapler staple "$app"
  xcrun stapler validate "$app"
  spctl --assess --type execute --verbose=2 "$app"

  ditto -c -k --sequesterRsrc --keepParent "$app" "$out/hypercode-desktop-mac-$arch.zip"
  staging=$(mktemp -d)
  ditto "$app" "$staging/$name"
  ln -s /Applications "$staging/Applications"
  hdiutil create -volname "${name%.app}" -srcfolder "$staging" -fs HFS+ -format UDZO -ov "$out/hypercode-desktop-mac-$arch.dmg"
done
