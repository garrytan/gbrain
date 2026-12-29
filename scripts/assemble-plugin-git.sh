#!/usr/bin/env bash
# scripts/assemble-plugin-git.sh — turn the plugin dist tree into a git
# repository made of plain files, and commit those files to the branch
# `codex-plugin-git` of <plugin-dist>/.git (created here when missing).
#
# Why: Codex updates a marketplace with a full `git clone` of its URL and stops
# after 30 seconds. A clone of this repository brings every branch, gigabytes,
# so the plugin never updated. Git can also clone a repository from any web
# server that hands out its files (`git update-server-info`), and
# raw.githubusercontent.com does that for a branch:
#   https://raw.githubusercontent.com/garrytan/gbrain/codex-plugin-git/gbrain.git
# holds the plugin and nothing else (under 1 MB).
#
# The release job pushes this branch together with `codex-plugin`.
#
# Usage: bash scripts/assemble-plugin-git.sh <plugin-dist> <commit-message> [<published-url>]
#   <published-url>: the static repository people fetch today. Its commit goes
#   into the new pack too: raw.githubusercontent.com caches each file for five
#   minutes, and a client that still reads the old commit id must find it.
set -euo pipefail

dist=$(cd "${1:?usage: assemble-plugin-git.sh <plugin-dist> <commit-message> [<published-url>]}" && pwd)
message=${2:?usage: assemble-plugin-git.sh <plugin-dist> <commit-message> [<published-url>]}
published=${3:-}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
bare="$work/bare"
static="$work/tree/gbrain.git"

[ -d "$dist/.git" ] || git -C "$dist" init -q -b codex-plugin
git -C "$dist" config user.name "gbrain-release-bot"
git -C "$dist" config user.email "41898282+github-actions[bot]@users.noreply.github.com"

# commit_tree <work-tree> <message> <ref>: one history-less commit, without touching the dist's index or HEAD.
commit_tree() {
  local tree
  GIT_INDEX_FILE="$work/index" git --git-dir="$dist/.git" --work-tree="$1" add -A
  tree=$(GIT_INDEX_FILE="$work/index" git --git-dir="$dist/.git" write-tree)
  rm -f "$work/index"
  git --git-dir="$dist/.git" update-ref "$3" "$(git --git-dir="$dist/.git" commit-tree "$tree" -m "$2")"
}

commit_tree "$dist" "$message" refs/plugin-git/source
git init -q --bare -b codex-plugin "$bare"
git -C "$bare" fetch -q "$dist" refs/plugin-git/source:refs/heads/codex-plugin
if [ -n "$published" ]; then
  git -C "$bare" fetch -q "$published" refs/heads/codex-plugin:refs/previous/release \
    || echo "assemble-plugin-git: could not read $published; the new pack holds this release only" >&2
fi
git -C "$bare" -c repack.writeBitmaps=false -c pack.writeReverseIndex=false repack -adq
git -C "$bare" update-ref -d refs/previous/release
git -C "$bare" update-server-info

mkdir -p "$static/info" "$static/objects/info" "$static/objects/pack"
cp "$bare/HEAD" "$static/HEAD"
cp "$bare/info/refs" "$static/info/refs"
cp "$bare/objects/info/packs" "$static/objects/info/packs"
cp "$bare"/objects/pack/*.pack "$bare"/objects/pack/*.idx "$static/objects/pack/"
commit_tree "$work/tree" "$message, as a static git repository" refs/heads/codex-plugin-git
