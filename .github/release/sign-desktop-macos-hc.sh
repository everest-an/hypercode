#!/usr/bin/env bash
# HyperCode macOS desktop signing/notarization for the migrated desktop package.
#
# Adapted from .github/release/sign-desktop-macos.sh but authenticated with the secrets HyperCode
# actually has (APPLE_ID + app-specific password + team id) instead of an App Store Connect API key.
#
#   sign-desktop-macos-hc.sh <out dir> <app tarball>...
#
# Each input is the unsigned opencode-desktop-mac-<arch>.app.tar produced by `bun run pack`.
# For every tarball it:
#   1. extracts the single .app,
#   2. signs inside-out with hardened runtime (nested Mach-O + frameworks first, then the app), giving the
#      bundled Bun CLI desktop-cli.plist (it loads bun-pty's dylib and needs disable-library-validation)
#      and everything else desktop.plist,
#   3. notarizes all apps in one notarytool submission, waits for acceptance, staples and validates,
#   4. writes hypercode-desktop-mac-<arch>.zip and .dmg from the stapled app.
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

# Import the Developer ID certificate into an isolated keychain.
keychain=build.keychain
security delete-keychain "$keychain" 2>/dev/null || true
security create-keychain -p "" "$keychain"
security default-keychain -s "$keychain"
security unlock-keychain -p "" "$keychain"
security set-keychain-settings -t 3600 -l "$keychain"
p12=$(mktemp)
printf '%s' "$MAC_CERT_P12_BASE64" | base64 -D > "$p12"
security import "$p12" -k "$keychain" -P "$MAC_CERT_PASSWORD" -T /usr/bin/codesign -T /usr/bin/security -A
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "" "$keychain"
security list-keychains -d user -s "$keychain"
rm -f "$p12"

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
