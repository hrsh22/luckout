#!/usr/bin/env bash
# Deploys the server on the VM, as the site user. Runs from the CI deploy key's forced command in
# ~/.ssh/authorized_keys (which fixes the branch per site, so CI can't choose it), or by hand:
#   bash deploy/remote-deploy.sh main        # api.luckout.wtf (mainnet)
#   bash deploy/remote-deploy.sh staging     # staging-api.luckout.wtf (mainnet, its own program)
# CI sends the commit it tested as the SSH command, which the forced command leaves in
# SSH_ORIGINAL_COMMAND; then the branch must still point at it. By hand, there's no such check.
# Going back, by hand only: a second argument names an earlier commit of the same branch to run instead,
#   bash deploy/remote-deploy.sh staging <commit>
set -euo pipefail
branch="${1:?usage: remote-deploy.sh <branch> [earlier commit to go back to]}"
back="${2:-}"
cd "$(dirname "$0")/.."
. ~/.nvm/nvm.sh >/dev/null
port=$(grep -E '^PORT=' .env | cut -d= -f2)
network=$(grep -E '^SOLANA_CLUSTER=' .env | cut -d= -f2)
# A site only ever runs its own branch: staging code on production (or the reverse) is refused, as is a site
# not set up for Solana mainnet.
case "$branch:$network:$(id -un)" in
  main:mainnet:luckout-api | staging:mainnet:luckout-staging-api) ;;
  *) echo "refusing to deploy $branch on $(id -un), a $network site" >&2; exit 1 ;;
esac
# A file edited by hand on the VM would ride along into the new checkout unseen, and the commit this
# script reports would no longer be what runs.
edited=$(git status --porcelain --untracked-files=no)
if [ -n "$edited" ]; then
  echo "refusing: tracked files were edited on this site; commit them through a PR or drop them (git checkout -- .):" >&2
  echo "$edited" >&2
  exit 1
fi
git fetch -q origin "$branch"
tested="${SSH_ORIGINAL_COMMAND:-}"
if [[ "$tested" =~ ^[0-9a-f]{40}$ ]] && [ "$(git rev-parse "origin/$branch")" != "$tested" ]; then
  echo "refusing: origin/$branch is no longer $tested, the commit CI tested" >&2; exit 1
fi
target="origin/$branch"
if [ -n "$back" ]; then
  # Going back is only ever to an earlier commit of this site's own branch.
  target=$(git rev-parse --verify -q "$back^{commit}") || { echo "refusing: $back is not a commit in this clone" >&2; exit 1; }
  git merge-base --is-ancestor "$target" "origin/$branch" || { echo "refusing: $back is not an earlier commit of origin/$branch" >&2; exit 1; }
fi
previous=$(git rev-parse HEAD)
git checkout -q -B "$branch" "$target"
commit=$(git rev-parse HEAD)
# The commit the running server was started from, written once it answered (below). When nothing it runs changed since
# (.github/inputs.sh, "server-run": a change to the web, the docs or the tests), it keeps running: a restart would only
# drop Telegram's connection and the purchases in progress for nothing.
running="$(git rev-parse --git-dir)/luckout-running"
if [ -s "$running" ] && bash .github/inputs.sh same server-run "$(cat "$running")" "$commit" 2>/dev/null; then
  echo "$network $branch ${commit:0:7} (was ${previous:0:7}): the server is unchanged since $(cut -c1-7 "$running"), so it keeps running"
  exit 0
fi
if ! pnpm install --frozen-lockfile --filter @luckout/server... >/dev/null; then
  # The running server still has the old code loaded. Put the old source back, so that if it restarts
  # by itself it doesn't start the new source on the old dependencies.
  git checkout -q -B "$branch" "$previous"
  pnpm install --frozen-lockfile --filter @luckout/server... >/dev/null || true
  echo "failed: installing dependencies for $commit failed; nothing was restarted, and the source is back at $previous" >&2
  exit 1
fi
# From here the old process is stopped, so a failure says how to go back. Going back is a human's call,
# not this script's: a migration the new code already ran stays in the database (deploy/README.md).
failed() {
  echo "failed: $1" >&2
  [ "$previous" = "$commit" ] || echo "to go back: bash deploy/remote-deploy.sh $branch $previous   (deploy/README.md, \"Going back\")" >&2
  exit 1
}
# "pm2 pid" can print notices first (its daemon starting, a version mismatch); the pid is its last line.
before=$(pm2 pid luckout-api | tail -n 1)
# Never "a && b" here: under "set -e" a failing "a" in such a list doesn't stop the script, and the old
# process went on answering /health while the deploy reported success.
pm2 startOrReload deploy/ecosystem.config.cjs --update-env >/dev/null || failed "pm2 could not reload the server for $commit"
pm2 save >/dev/null || failed "pm2 save failed, so after a reboot pm2 would bring back its old process list"
# The port opens a few seconds before the server answers, and a request in that gap is never answered: each try has a
# timeout, or one hung request held up every later deploy. Asked every second, for up to two and a half minutes.
answers() {
  curl -fsS -m 5 --retry 150 --retry-delay 1 --retry-max-time 150 --retry-all-errors -o /dev/null -w '%{http_code}' \
    "http://127.0.0.1:$port/health"
}
# /health says a server answers, not which one. Node reads the source when it starts, so the answer comes from this
# commit when pm2 runs a process it started after the checkout (any but the one before) that stayed the same while it
# answered. pm2 may have started it again meanwhile, as when the RPC didn't answer its first read of the program's
# Config: that one is new too, and is asked again. A server that keeps stopping fails the deploy.
restarts=0
while :; do
  pid=$(pm2 pid luckout-api | tail -n 1)
  health=$(answers) || failed "the server at $commit did not answer /health (pm2 logs luckout-api --lines 100)"
  [ "$(pm2 pid luckout-api | tail -n 1)" != "$pid" ] || break
  restarts=$((restarts + 1))
  [ "$restarts" -lt 3 ] || failed "pm2 keeps starting the server at $commit again: pm2 logs luckout-api --lines 100"
done
[ -n "$pid" ] && [ "$pid" != 0 ] && [ "$pid" != "$before" ] \
  || failed "pm2 is not running a new process for $commit (pid before $before, now ${pid:-none}): pm2 list"
echo "$commit" > "$running"
again=$([ "$restarts" = 0 ] || echo ", after pm2 started it $restarts more time(s)")
echo "$network $branch ${commit:0:7} (was ${previous:0:7}): health $health, served by pid $pid, started by this deploy$again"
