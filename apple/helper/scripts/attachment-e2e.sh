#!/usr/bin/env bash
# End-to-end check of attachment reading, run by .github/workflows/apple-helper.yml on a throwaway macOS runner only.
#
# With a made-up Messages database where macOS keeps the real one, it goes from the last helper without attachments to this
# one and back, and at each step reads through the signed, installed helper with the real gbrain command:
#   - the signing identity macOS ties Full Disk Access to is the same after the update and after going back
#   - reading messages answers the same before, after and back
#   - attachments are refused until a token is named, and a second token stays refused
#   - one conversation, message or attachment can't be read through another
#   - one other machine, on a made-up private network, reads an attachment with a token of its own; from there it gets
#     nothing else, another machine gets nothing, and the token is no use on the Mac
#   - a video arrives unchanged, on the Mac and on the other machine
#   - the brain is unchanged, and no text, name or path of an attachment is in a log
# GitHub's runners have System Integrity Protection off and let any program read the Messages folder, so this can't show
# macOS keeping the permission itself; that takes a real Mac.
# It writes to the Messages folder, so it refuses to run anywhere else.
set -euo pipefail

[ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] && [ "$(id -un)" = runner ] || {
  echo "attachment-e2e.sh changes the Messages folder, so it runs only on a throwaway GitHub runner." >&2
  exit 1
}
messages="$HOME/Library/Messages"

repo="$(cd "$(dirname "$0")/../../.." && pwd)"
work="$(mktemp -d)"
# The last master commit whose helper has no attachment routes.
before="23539808f6692d5fe9a7ad48fdce2c13851d2b7f"
app="$HOME/Applications/GBrain Helper.app"
helper="$app/Contents/MacOS/gbrain-apple-helper"
config="$HOME/Library/Application Support/GBrain Helper/config.json"
log="$HOME/Library/Logs/gbrain-apple-helper.log"
port=18791
agent="gui/$(id -u)/io.gbrain.apple-helper"
started="$(date '+%Y-%m-%d %H:%M:%S')"

step() { printf '\n== %s\n' "$*"; }
die() { echo "FAILED: $*" >&2; exit 1; }
designated() { codesign -d -r- "$app" 2>&1 | grep '^designated'; }

step "a made-up Messages database"
# macOS makes an empty database on a new machine. One with messages in it is somebody's, and stops the run.
if [ -e "$messages/chat.db" ]; then
  [ "$(sqlite3 -readonly "$messages/chat.db" 'SELECT count(*) FROM message')" = 0 ] || die "there are already messages here; nothing was changed"
  mkdir "$work/empty-messages"
  find "$messages" -mindepth 1 -maxdepth 1 -exec mv {} "$work/empty-messages/" \;
fi
mkdir -p "$messages/Attachments/a/1" "$messages/Attachments/b/2" "$messages/Attachments/c/3"
python3 - "$messages" "$work" <<'PY'
import os, sqlite3, sys
folder, work = sys.argv[1:]

def pdf(path, pages, size):
    objects = [b'<< /Type /Catalog /Pages 2 0 R >>', None, b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
    kids = []
    for lines in pages:
        body = ('BT /F1 %d Tf 40 700 Td %d TL ' % (size, size * 2) + ' '.join('(%s) Tj T*' % line for line in lines) + ' ET').encode()
        objects.append(b'<< /Length %d >>\nstream\n' % len(body) + body + b'\nendstream')
        objects.append(b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents %d 0 R /Resources << /Font << /F1 3 0 R >> >> >>' % len(objects))
        kids.append('%d 0 R' % len(objects))
    objects[1] = ('<< /Type /Pages /Kids [%s] /Count %d >>' % (' '.join(kids), len(kids))).encode()
    out, offsets = b'%PDF-1.4\n', []
    for number, item in enumerate(objects, 1):
        offsets.append(len(out))
        out += b'%d 0 obj\n' % number + item + b'\nendobj\n'
    start = len(out)
    out += b'xref\n0 %d\n0000000000 65535 f \n' % (len(objects) + 1) + b''.join(b'%010d 00000 n \n' % o for o in offsets)
    out += b'trailer << /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(objects) + 1, start)
    open(path, 'wb').write(out)

pdf(work + '/one.pdf', [['Zebra Harbor 4471']], 44)
pdf(work + '/two.pdf', [['Walrus Station 8812']], 44)
pdf(work + '/three.pdf', [['Otter Palace 3306']], 44)
pdf(folder + '/Attachments/b/2/plan.pdf', [['Heron itinerary page %d line %d' % (p, n) for n in range(1, 13)] for p in range(1, 8)], 14)
open(folder + '/Attachments/b/2/clip.mov', 'wb').write(os.urandom(10_000_000))

db = sqlite3.connect(folder + '/chat.db')
db.executescript('''
CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE, id TEXT NOT NULL, service TEXT);
CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, style INTEGER, chat_identifier TEXT, service_name TEXT, display_name TEXT);
CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER, UNIQUE(chat_id, handle_id));
CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, text TEXT, handle_id INTEGER DEFAULT 0, date INTEGER, is_from_me INTEGER DEFAULT 0, attributedBody BLOB,
  associated_message_type INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0, cache_has_attachments INTEGER DEFAULT 0, date_edited INTEGER DEFAULT 0, date_retracted INTEGER DEFAULT 0);
CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER DEFAULT 0, PRIMARY KEY (chat_id, message_id));
CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, filename TEXT, uti TEXT, mime_type TEXT, transfer_state INTEGER DEFAULT 0, transfer_name TEXT, total_bytes INTEGER DEFAULT 0);
CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER, UNIQUE(message_id, attachment_id));
INSERT INTO handle VALUES (1, '+15550100', 'iMessage'), (2, '+15550199', 'iMessage');
INSERT INTO chat VALUES (1, 'iMessage;-;+15550100', 45, '+15550100', 'iMessage', NULL), (2, 'iMessage;-;+15550199', 45, '+15550199', 'iMessage', NULL);
INSERT INTO chat_handle_join VALUES (1, 1), (2, 2);
''')
base = 788_918_400 * 10**9
for row, chat, text in [(1, 1, 'here is the ticket'), (2, 1, 'and the plan'), (3, 2, 'another chat')]:
    db.execute('INSERT INTO message (ROWID, guid, text, handle_id, date, cache_has_attachments) VALUES (?, ?, ?, ?, ?, 1)', (row, 'GUID-%d' % row, text, chat, base + row * 60 * 10**9))
    db.execute('INSERT INTO chat_message_join VALUES (?, ?, ?)', (chat, row, base + row * 60 * 10**9))
for row, message, path in [(1, 1, 'a/1/ticket.png'), (2, 2, 'b/2/ticket.png'), (3, 3, 'c/3/ticket.png'), (4, 2, 'b/2/plan.pdf'), (5, 1, 'a/1/never-arrived.png'), (6, 2, 'b/2/clip.mov')]:
    db.execute('INSERT INTO attachment VALUES (?, ?, ?, NULL, ?, ?, ?, 1)', (row, 'ATT-%d' % row, '~/Library/Messages/Attachments/' + path, {'pdf': 'application/pdf', 'mov': 'video/quicktime'}.get(path[-3:], 'image/png'), 0 if row == 5 else 5, path.split('/')[-1]))
    db.execute('INSERT INTO message_attachment_join VALUES (?, ?)', (message, row))
db.commit()
PY
for pair in "one a/1" "two b/2" "three c/3"; do
  sips -s format png "$work/${pair% *}.pdf" --out "$messages/Attachments/${pair#* }/ticket.png" >/dev/null
done

step "today's helper, before attachments ($before)"
git -C "$repo" fetch -q --depth=1 origin "$before"
git -C "$repo" worktree add -q --detach "$work/before" FETCH_HEAD
[ ! -e "$work/before/apple/helper/Sources/HelperCore/Attachments.swift" ] || die "$before already reads attachments"
[ ! -e "$config" ] || mv "$config" "$work/config.before"
bash "$work/before/apple/helper/scripts/install.sh" >"$work/install.log" 2>&1 || { cat "$work/install.log"; die "installing the earlier helper"; }
identity="$(designated)"
"$helper" init --port "$port" --enable imessage
reader="$(openssl rand -hex 24)"; other="$(openssl rand -hex 24)"
for pair in "reader $reader" "other $other"; do
  "$helper" token add --name "${pair% *}" --scope read:imessage --verifier "$(printf %s "${pair#* }" | shasum -a 256 | cut -d' ' -f1)"
done
restart() {
  launchctl kickstart -k "$agent"
  for _ in $(seq 1 30); do curl -fsS -m 2 "http://127.0.0.1:$port/health" >/dev/null 2>&1 && return; sleep 1; done
  die "the helper isn't answering"
}
threads() { curl -sS -m 20 -H "Authorization: Bearer $reader" "http://127.0.0.1:$port/v1/imessage/threads"; }
thread() { curl -sS -m 20 -H "Authorization: Bearer $reader" "http://127.0.0.1:$port/v1/imessage/thread?thread_id=%2B15550100"; }
restart
threads >"$work/threads.before"; thread >"$work/thread.before"
grep -q 'here is the ticket' "$work/thread.before" || { cat "$work/thread.before"; die "the earlier helper can't read messages"; }

export GBRAIN_HOME="$work/brain" GBRAIN_TELEMETRY=off GBRAIN_CONNECTOR_IMESSAGE_TOKEN="$reader"
mkdir -p "$GBRAIN_HOME"
gbrain() { bun "$repo/src/cli.ts" "$@"; }
gbrain init --pglite --no-embedding </dev/null >"$work/init.log" 2>&1 || { cat "$work/init.log"; die "gbrain init"; }
field() { python3 -c 'import json,sys
value = json.load(sys.stdin)
for key in sys.argv[1].split("."): value = value.get(key) if isinstance(value, dict) else None
print("" if value is None else value)' "$1"; }
attachment() { gbrain imessage-attachment text --thread "$1" --message "$2" --attachment "$3" --json 2>"$work/stderr" || true; }
refused() { # refused <what> <code> <output>: that code, and none of the made-up text
  [ "$(printf %s "$3" | field error.code)" = "$2" ] || [ "$(printf %s "$3" | field code)" = "$2" ] || { printf '%s\n' "$3"; cat "$work/stderr"; die "$1: expected $2"; }
  ! printf '%s' "$3" | grep -qE 'Zebra|Walrus|Otter|Heron' || die "$1 returned text"
  echo "refused, $2: $1"
}
refused "a brain that isn't set up" apple_helper_not_running "$(attachment +15550100 GUID-1 ATT-1)"
gbrain config set apple.helper.port "$port" >/dev/null
refused "a helper from before attachments" apple_helper_outdated "$(attachment +15550100 GUID-1 ATT-1)"
gbrain stats --json >"$work/stats.before" 2>/dev/null

step "the update"
bash "$repo/apple/helper/scripts/install.sh" >"$work/install.log" 2>&1 || { cat "$work/install.log"; die "installing this helper"; }
[ "$(designated)" = "$identity" ] || die "the signing identity changed"
worker="$app/Contents/Helpers/gbrain-attachment-reader"
codesign -dv "$worker" 2>&1 | grep -q '^Identifier=io.gbrain.apple-helper.attachment-reader$' || die "the attachment reader has the app's identity"
[ -z "$(codesign -d --entitlements - "$worker" 2>/dev/null)" ] || die "the attachment reader has entitlements"
restart
same() { threads | cmp - "$work/threads.before" && thread | cmp - "$work/thread.before" || die "reading messages changed $1"; echo "same messages: $1"; }
same "after the update"
refused "a token that only reads messages" apple_attachments_off "$(attachment +15550100 GUID-1 ATT-1)"

step "turned on for one token"
"$helper" attachments-setup --token reader
"$helper" self-test
expect_text() { # expect_text <message> <attachment> <text>
  answer="$(attachment +15550100 "$1" "$2")"
  [ "$(printf %s "$answer" | field status)" = ok ] || { printf '%s\n' "$answer"; cat "$work/stderr"; die "reading $2"; }
  printf %s "$answer" | field text | grep -qF "$3" || { printf '%s\n' "$answer"; die "$2 has the wrong text"; }
  printf %s "$answer" | field text | head -n 1 | grep -q '^\[UNTRUSTED ATTACHMENT TEXT ' || die "$2 is not marked"
  [ "$(printf %s "$answer" | field trust)" = external_untrusted ] || die "$2 has no trust label"
  echo "read: $2"
}
expect_text GUID-1 ATT-1 'Zebra Harbor 4471'
expect_text GUID-2 ATT-2 'Walrus Station 8812'
expect_text GUID-2 ATT-4 'Heron itinerary page 7 line 12'
gbrain imessage-attachment list --thread +15550100 --message GUID-2 --json | grep -q '"ATT-4"' || die "the list"
for ids in "+15550100 GUID-1 ATT-2" "+15550100 GUID-2 ATT-1" "+15550100 GUID-3 ATT-3" "+15550199 GUID-1 ATT-1" "+15550199 GUID-3 ATT-1" "+15550100 GUID-1 ATT-3"; do
  # shellcheck disable=SC2086
  refused "$ids" attachment_not_found "$(attachment $ids)"
done
refused "a file that never arrived" attachment_not_downloaded "$(attachment +15550100 GUID-1 ATT-5)"
refused "the token nobody named" apple_attachments_off "$(GBRAIN_CONNECTOR_IMESSAGE_TOKEN="$other" attachment +15550100 GUID-1 ATT-1)"
whole_file() { # whole_file <address> <token> [curl arguments]: the video, in pieces, as the README says
  local address="$1" key="$2" at=0 total=1 version="" now
  shift 2
  : >"$work/clip"
  while [ "$at" -lt "$total" ]; do
    curl -fsS -m 90 "$@" -D "$work/headers" -H "Authorization: Bearer $key" \
      "http://$address/v1/imessage/attachment-file?thread_id=%2B15550100&message_id=GUID-2&attachment_id=ATT-6&offset=$at${version:+&version=$version}" >>"$work/clip" || die "a piece of the video at $at"
    total="$(tr -d '\r' <"$work/headers" | sed -n 's/^X-Attachment-Bytes: //p')"
    version="$(tr -d '\r' <"$work/headers" | sed -n 's/^X-Attachment-Version: //p')"
    now="$(stat -f %z "$work/clip")"
    [ "$now" -gt "$at" ] || die "the video stopped at $at of $total"
    at="$now"
  done
  cmp "$work/clip" "$messages/Attachments/b/2/clip.mov" || die "the video arrived changed"
  echo "whole video, unchanged: $at bytes"
}
clip='/v1/imessage/attachment-file?thread_id=%2B15550100&message_id=GUID-2&attachment_id=ATT-6'
whole_file "127.0.0.1:$port" "$reader"
[ "$(curl -sS -m 20 -H "Authorization: Bearer $other" "http://127.0.0.1:$port$clip" | field code)" = attachments_not_allowed ] || die "the token nobody named gets the video"
[ "$(curl -sS -m 20 -H "Authorization: Bearer $reader" "http://127.0.0.1:$port${clip/GUID-2/GUID-1}" | field code)" = attachment_not_found ] || die "the video comes through another message"
same "with attachments on"

step "from another machine"
# Three made-up machines, each behind its own proxy: the one the owner names, one that may only send, and a stranger.
named=18055; listed=18056; stranger=18057
server="$(openssl rand -hex 24)"
sudo python3 "$repo/apple/helper/scripts/private-network-stub.py" >"$work/network.log" 2>&1 &
trap 'sudo pkill -f private-network-stub.py || true' EXIT
for _ in $(seq 1 20); do ! grep -q ready "$work/network.log" || break; sleep 1; done
grep -q ready "$work/network.log" || { cat "$work/network.log"; die "the made-up network"; }
"$helper" token add --name server --verifier "$(printf %s "$server" | shasum -a 256 | cut -d' ' -f1)"
! "$helper" attachments-setup --token server --from 100.64.0.10 2>"$work/stderr" || die "a machine that isn't in allowed_peers was accepted"
grep -q allowed_peers "$work/stderr" || { cat "$work/stderr"; die "the refusal doesn't say what to do"; }
python3 - "$config" <<'PY'
import json, sys
config = json.load(open(sys.argv[1]))
config['listen'] = {'tailnet': {'host': '100.100.0.1', 'allowed_peers': ['100.64.0.10', '100.64.0.11']}}
json.dump(config, open(sys.argv[1], 'w'))
PY
door() { curl -sS -m 20 -x "socks5h://127.0.0.1:$1" -H "Authorization: Bearer $2" "http://100.100.0.1:$port$3" 2>/dev/null || true; } # door <proxy> <token> <path>
restart_door() {
  restart
  for _ in $(seq 1 40); do [ -z "$(door "$named" "$server" /)" ] || return 0; sleep 1; done
  tail -n 5 "$log"; die "the private-network door isn't answering"
}
far() { # far <proxy> <token> <thread> <message> <attachment>
  GBRAIN_CONNECTOR_IMESSAGE_TOKEN="$2" gbrain imessage-attachment text --thread "$3" --message "$4" --attachment "$5" --json \
    --helper-host 100.100.0.1 --helper-port "$port" --proxy "socks5h://127.0.0.1:$1" 2>"$work/stderr" || true
}
far_text() {
  answer="$(far "$named" "$server" +15550100 GUID-1 ATT-1)"
  printf %s "$answer" | field text | grep -qF 'Zebra Harbor 4471' || { printf '%s\n' "$answer"; cat "$work/stderr" "$work/network.log"; tail -n 5 "$log"; die "another machine can't read: $1"; }
  echo "read from another machine: $1"
}
restart_door
refused "another machine before it is named" apple_attachments_off "$(far "$named" "$server" +15550100 GUID-1 ATT-1)"
"$helper" attachments-setup --token server --from 100.64.0.10
far_text "one page"
whole_file "100.100.0.1:$port" "$server" -x "socks5h://127.0.0.1:$named"
[ "$(door "$listed" "$server" "$clip" | field code)" = attachments_not_allowed ] || die "a machine that may only send gets the video"
[ "$(door "$named" "$reader" "$clip" | field code)" = attachments_not_allowed ] || die "the Mac's own token gets the video from another machine"
answer="$(far "$named" "$server" +15550100 GUID-2 ATT-4)"
printf %s "$answer" | field text | grep -qF 'Heron itinerary page 7 line 12' || { printf '%s\n' "$answer"; die "seven pages from another machine"; }
refused "another machine, through the wrong message" attachment_not_found "$(far "$named" "$server" +15550100 GUID-2 ATT-1)"
refused "a machine that may only send" apple_attachments_off "$(far "$listed" "$server" +15550100 GUID-1 ATT-1)"
turned_away() { grep -c 'route=- status=403' "$log" || true; }
before_stranger="$(turned_away)"
answer="$(far "$stranger" "$server" +15550100 GUID-1 ATT-1)"
! printf %s "$answer" | grep -q Zebra && [ "$(printf %s "$answer" | field status)" != ok ] || die "a stranger got in"
[ "$(turned_away)" -gt "$before_stranger" ] || die "the stranger never reached the helper, so this proved nothing"
refused "another machine with the Mac's own token" apple_attachments_off "$(far "$named" "$reader" +15550100 GUID-1 ATT-1)"
refused "the other machine's token on the Mac" apple_helper_unauthorized "$(GBRAIN_CONNECTOR_IMESSAGE_TOKEN="$server" attachment +15550100 GUID-1 ATT-1)"
[ "$(curl -sS -m 20 -H "Authorization: Bearer $server" "http://127.0.0.1:$port/v1/imessage/threads" | field code)" = unauthorized ] || die "the other machine's token reads messages on the Mac"
for path in /health /v1/sources /v1/imessage/threads '/v1/imessage/thread?thread_id=%2B15550100' /v1/admin/send; do
  for key in "$server" "$reader"; do
    [ "$(door "$named" "$key" "$path" | field code)" = not_found ] || die "the private-network door answers $path"
  done
done
[ "$(door "$named" "$server" /v1/contacts/changes | field code)" = source_disabled ] || die "the private-network door answers contacts"
echo "nothing else is served to another machine"
same "with another machine named"

step "nothing was imported and nothing was logged"
gbrain stats --json 2>/dev/null | cmp - "$work/stats.before" || die "the brain changed"
grep -q 'route=/v1/imessage/attachment-text status=200' "$log" || die "the log has no attachment request to check"
sudo log show --start "$started" --style compact --predicate 'process == "gbrain-apple-helper" OR process == "gbrain-attachment-reader"' >"$work/system.log" 2>/dev/null
for secret in Zebra Walrus Otter Heron ticket.png plan.pdf clip.mov Attachments/a 15550100 GUID- ATT- "$reader" "$server"; do
  ! grep -qF -- "$secret" "$log" || die "the helper's log names '$secret'"
  ! grep -F -- "$secret" "$work/system.log" | head -n 3 | grep . || die "the system log names '$secret'"
done
echo "$(wc -l <"$log") helper log lines and $(wc -l <"$work/system.log") system log lines name nothing"

step "going back"
bash "$work/before/apple/helper/scripts/install.sh" >"$work/install.log" 2>&1 || { cat "$work/install.log"; die "going back"; }
[ "$(designated)" = "$identity" ] || die "the signing identity changed"
grep -q '"attachments"' "$config" || die "the config lost its attachments block before the check"
restart
same "after going back"
refused "the earlier helper" apple_helper_outdated "$(attachment +15550100 GUID-1 ATT-1)"
restart_door
refused "another machine, with the earlier helper" apple_helper_outdated "$(far "$named" "$server" +15550100 GUID-1 ATT-1)"

step "forward again, then off"
bash "$repo/apple/helper/scripts/install.sh" >"$work/install.log" 2>&1 || { cat "$work/install.log"; die "updating again"; }
restart_door
expect_text GUID-1 ATT-1 'Zebra Harbor 4471'
far_text "after going back and forward"
"$helper" token add --name server --verifier "$(printf %s "$other$server" | shasum -a 256 | cut -d' ' -f1)" >"$work/replaced"
grep -qF -- '--token server --from 100.64.0.10' "$work/replaced" || { cat "$work/replaced"; die "replacing the token doesn't say how to allow it again"; }
refused "another machine, after its token was replaced" apple_helper_unauthorized "$(far "$named" "$server" +15550100 GUID-1 ATT-1)"
"$helper" token add --name server --verifier "$(printf %s "$server" | shasum -a 256 | cut -d' ' -f1)"
refused "another machine, before its token is named again" apple_attachments_off "$(far "$named" "$server" +15550100 GUID-1 ATT-1)"
"$helper" attachments-setup --token server --from 100.64.0.10
far_text "after it was named again"
"$helper" attachments-setup --off --token server
refused "another machine, after it was turned off" apple_attachments_off "$(far "$named" "$server" +15550100 GUID-1 ATT-1)"
[ "$(door "$named" "$server" "$clip" | field code)" = attachments_not_allowed ] || die "another machine gets the video after it was turned off"
[ "$(curl -sS -m 20 -H "Authorization: Bearer $server" "http://127.0.0.1:$port/v1/imessage/threads" | field code)" = insufficient_scope ] || die "turning it off let the token read messages"
expect_text GUID-1 ATT-1 'Zebra Harbor 4471'
"$helper" attachments-setup --off
refused "after it was turned off" apple_attachments_off "$(attachment +15550100 GUID-1 ATT-1)"
same "after it was turned off"
git -C "$repo" worktree remove --force "$work/before"
printf '\nAttachment reading works end to end on macOS %s.\n' "$(sw_vers -productVersion)"
