#!/usr/bin/env bash
# The files each part of the repository reads, so CI checks, builds and deploys a part only when they changed
# (.github/workflows/ci.yml; deploy/remote-deploy.sh for the server).
#
#   inputs.sh key <part> [<commit>]   a hash of the part's files at <commit> (default HEAD), and of ci.yml
#   inputs.sh same <part> <a> <b>     exits 0 when the part's files are the same at commits a and b
#
# Parts:
#   web        the web as Vercel builds it: apps/web, the workspace packages it imports, and the install.
#   web-tests  the web's and the verifier's tests. They run the server's code on the program (apps/server/src/testing.ts)
#              and read the program's source.
#   server     the server and its tests: everything but the web's pages, the verifier, the docs and CI. The server
#              imports apps/web/lib (modes.ts) and its tests read apps/web/content and deploy/RUNBOOK.md, so those stay in.
#   server-run the server as it runs, for deploys: the server part without its tests, the docs or the program's source
#              (it reads only the program's IDL). Nothing else changes what the running server does, so a deploy restarts
#              it only when this changed.
#   types      formatting, types and Repo.test.ts, which read every file: the whole tree.
# Where a missed file would skip a check that matters, a part lists what it leaves out rather than what it keeps, so a
# new file counts until someone decides it doesn't.
set -euo pipefail
cd "$(dirname "$0")/.."

install=(package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json .nvmrc)

# The part's pathspecs, in groups: a file counts when it matches any group. Within a group, ":!" leaves out.
groups() {
  case "$1" in
    web) echo "apps/web packages ${install[*]}" ;;
    web-tests) echo "apps/web apps/verifier apps/server packages programs ${install[*]}" ;;
    server)
      echo ". :!apps/web :!apps/verifier :!docs :!.agents :!.claude :!.github :(exclude,glob)*.md"
      echo "apps/web/lib apps/web/content"
      ;;
    server-run)
      echo ". :!apps/web :!apps/verifier :!programs :!docs :!.agents :!.claude :!.github :(exclude,glob)**/*.md" \
        ":(exclude,glob)**/*.test.ts :!apps/server/src/testing.ts :!apps/server/src/PurchasesTesting.ts" \
        ":!apps/server/src/fixtures"
      echo "programs/idl"
      ;;
    types) echo "." ;;
    *) echo "inputs.sh: no part named $1" >&2; exit 2 ;;
  esac
}

case "${1:-}" in
  key)
    commit=${3:-HEAD}
    {
      # Every file of the part with its content's hash: a diff from the empty tree, since ls-tree takes no ":!".
      empty=$(git hash-object -t tree /dev/null)
      groups "$2" | while read -r -a specs; do
        git diff --raw --full-index --no-renames "$empty" "$commit" -- "${specs[@]}"
      done
      git rev-parse "$commit:.github/workflows/ci.yml"
    } | sha256sum | cut -c1-40
    ;;
  same)
    groups "$2" | while read -r -a specs; do git diff --quiet "$3" "$4" -- "${specs[@]}" || exit 1; done
    ;;
  *) echo "usage: inputs.sh key <part> [<commit>] | inputs.sh same <part> <a> <b>" >&2; exit 2 ;;
esac
