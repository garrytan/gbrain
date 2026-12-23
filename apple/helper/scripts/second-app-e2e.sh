#!/usr/bin/env bash
# Checks HelperCore as a library, run by .github/workflows/apple-helper.yml on a throwaway macOS runner only:
#   - GBrain Helper from before HelperCore's names could be set saves its send keys; after the update it has the same signing
#     identity and answers while macOS waits for the owner's password, refuses only sending, and reads the same keys once allowed
#   - a second app that includes HelperCore under its own name reads a made-up picture and PDF, and has its own config, log,
#     attachment folder and keychain item
#   - GBrain Helper's files and keychain item stay as they were, also when the second app claims to be GBrain Helper
#   - an app that forgets to name itself, or does it too late, stops before it writes anything
# It installs GBrain Helper and changes the default keychain, so it refuses to run anywhere else.
set -euo pipefail

[ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] && [ "$(id -un)" = runner ] || {
  echo "second-app-e2e.sh installs GBrain Helper and changes the default keychain, so it runs only on a throwaway GitHub runner." >&2
  exit 1
}

repo="$(cd "$(dirname "$0")/../../.." && pwd)"
work="$(mktemp -d)"
# A master commit whose HelperCore has fixed names.
before="438397529ebfcbaf5b725490a7f5c462e3c425c6"
helper_app="$HOME/Applications/GBrain Helper.app"
helper="$helper_app/Contents/MacOS/gbrain-apple-helper"
support="$HOME/Library/Application Support/GBrain Helper"
second="$HOME/Applications/Second App.app"
port=18792

step() { printf '\n== %s\n' "$*"; }
die() { echo "FAILED: $*" >&2; exit 1; }
designated() { codesign -d -r- "$helper_app" 2>&1 | grep '^designated'; }
restart() {
  launchctl kickstart -k "gui/$(id -u)/io.gbrain.apple-helper"
  for _ in $(seq 1 30); do curl -fsS -m 2 "http://127.0.0.1:$port/health" >/dev/null 2>&1 && return; sleep 1; done
  die "GBrain Helper isn't answering"
}
keeps_its_keys() { # turning sending off reads and saves the keychain item, and needs nobody at the Mac
  "$helper" send-setup --off | tee "$work/off"
  grep -q 'GBrain Helper confirmed sending is off' "$work/off" || die "GBrain Helper can't read its send keys: $1"
  echo "send keys read: $1"
}
item() { security find-generic-password -s "$1" -a send-keys 2>/dev/null; }
files() {
  find "$support" "$HOME/Library/Logs/gbrain-apple-helper.log" "$HOME/Library/Caches/io.gbrain.apple-helper.attachments" -type f -exec shasum -a 256 {} + 2>/dev/null | sort -k 2
  find "$support" "$HOME/Library/Caches/io.gbrain.apple-helper.attachments" 2>/dev/null | sort
}

# A keychain with a known password, so the owner's answer to macOS can be given without a dialog. macOS ties items to one build
# only in keychains inside ~/Library/Keychains.
password=made-up
keychain="$HOME/Library/Keychains/second-app-e2e.keychain-db"
old_default="$(security default-keychain -d user | sed -e 's/^ *"//' -e 's/"$//')"
trap 'pkill -f "send-key allow" || true; security default-keychain -d user -s "$old_default"; security list-keychains -d user -s "$old_default"; security delete-keychain "$keychain"; rm -rf "$second"' EXIT
security create-keychain -p "$password" "$keychain"
security set-keychain-settings "$keychain"
security unlock-keychain -p "$password" "$keychain"
security list-keychains -d user -s "$keychain" "$old_default"
security default-keychain -d user -s "$keychain"

step "GBrain Helper from before ($before), with send keys"
[ -z "$(item io.gbrain.apple-helper)" ] || die "there is already a send-keys item here; nothing was changed"
git -C "$repo" fetch -q --depth=1 origin "$before"
git -C "$repo" worktree add -q --detach "$work/before" FETCH_HEAD
! grep -q 'func use(' "$work/before/apple/helper/Sources/HelperCore/Config.swift" || die "$before can already be renamed"
[ ! -e "$support/config.json" ] || mv "$support/config.json" "$work/config.before"
bash "$work/before/apple/helper/scripts/install.sh" >"$work/install.log" 2>&1 || { cat "$work/install.log"; die "installing the earlier helper"; }
identity="$(designated)"
"$helper" init --port "$port"
restart
keeps_its_keys "by the earlier helper"
[ -n "$(item io.gbrain.apple-helper)" ] || die "the earlier helper saved no send keys"
security dump-keychain -a "$keychain" | grep -q 'description: cdhash:' || die "macOS didn't tie the send keys to the earlier build, so the update below would prove nothing"

step "the update, with nobody at the Mac"
item io.gbrain.apple-helper >"$work/item"
bash "$repo/apple/helper/scripts/install.sh" >"$work/install.log" 2>&1 || { cat "$work/install.log"; die "installing this helper"; }
[ "$(designated)" = "$identity" ] || die "the signing identity changed"
grep "Until then GBrain Helper can't send" "$work/install.log" || { cat "$work/install.log"; die "the installer doesn't say that sending waits for the owner"; }
restart
if "$helper" send-setup --off >"$work/off" 2>&1; then cat "$work/off"; die "the updated helper read the send keys without the owner"; fi
grep 'send_keys_unreadable' "$work/off" || { cat "$work/off"; die "the updated helper doesn't say it can't read its send keys"; }
item io.gbrain.apple-helper | cmp - "$work/item" || die "the update changed the send keys"

step "the owner allows it"
cdhash="$(codesign -dvvv "$helper_app" 2>&1 | sed -n 's/^CDHash=//p')"
security set-generic-password-partition-list -S "cdhash:$cdhash" -s io.gbrain.apple-helper -a send-keys -k "$password" "$keychain" >/dev/null
"$helper" send-key allow
keeps_its_keys "after the owner allowed the update"
"$helper" self-test

step "a second app with its own name"
swift build --package-path "$repo/apple/helper/Tests/SecondApp" >"$work/build.log" 2>&1 || { tail -n 30 "$work/build.log"; die "building the second app"; }
program="$(swift build --package-path "$repo/apple/helper/Tests/SecondApp" --show-bin-path)/second-app"
mkdir -p "$second/Contents/MacOS" "$second/Contents/Helpers"
cp "$program" "$second/Contents/MacOS/second-app"
cp "$program" "$second/Contents/Helpers/gbrain-attachment-reader"
plutil -create xml1 "$second/Contents/Info.plist"
for pair in "CFBundleIdentifier com.example.second-app" "CFBundleExecutable second-app" "CFBundlePackageType APPL"; do
  plutil -insert "${pair% *}" -string "${pair#* }" "$second/Contents/Info.plist"
done
codesign --force --sign - --identifier com.example.second-app.attachment-reader "$second/Contents/Helpers/gbrain-attachment-reader"
codesign --force --sign - "$second"
app="$second/Contents/MacOS/second-app"
item io.gbrain.apple-helper >"$work/item"; files >"$work/files"
untouched() {
  item io.gbrain.apple-helper | cmp - "$work/item" || die "GBrain Helper's keychain item changed: $1"
  files | diff "$work/files" - || die "GBrain Helper's files changed: $1"
  echo "GBrain Helper untouched: $1"
}
own=("$HOME/Library/Application Support/Second App" "$HOME/Library/Logs/second-app.log" "$HOME/Library/Caches/com.example.second-app.attachments")
for way in forgets-its-name names-itself-late; do
  if "$app" "$way" >"$work/out" 2>&1; then cat "$work/out"; die "an app that $way kept running"; fi
  grep -q 'HelperIdentity.use' "$work/out" || { cat "$work/out"; die "an app that $way doesn't say why it stopped"; }
  untouched "$way"
done
for copy in "$program" "$second/Contents/Helpers/gbrain-attachment-reader"; do
  if "$copy" forgets-its-name >"$work/out" 2>&1; then cat "$work/out"; die "$copy kept running without a name"; fi
  grep -q 'HelperIdentity.use' "$work/out" || { cat "$work/out"; die "$copy doesn't say why it stopped"; }
  untouched "$(basename "$copy") without a name"
done
for path in "${own[@]}"; do [ ! -e "$path" ] || die "$path was there before the second app ran"; done
"$app" run
for path in "${own[@]}"; do [ -e "$path" ] || die "the second app has no $path"; done
[ -n "$(item com.example.second-app)" ] || die "the second app has no keychain item of its own"
untouched "the second app ran"
"$app" claims-to-be-gbrain-helper | tee "$work/out"
grep -q '^refused, send_keys_tampered$' "$work/out" || die "an app that claims to be GBrain Helper wasn't refused"
untouched "the second app claimed to be GBrain Helper"
keeps_its_keys "after the second app"

git -C "$repo" worktree remove --force "$work/before"
printf '\nHelperCore works in a second app beside GBrain Helper on macOS %s.\n' "$(sw_vers -productVersion)"
