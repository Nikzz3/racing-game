#!/usr/bin/env bash
# Run the real selector offline, including the jq filters it passes to gh.
set -euo pipefail
cd "$(dirname "$0")"
export GITHUB_REPOSITORY=owner/game GITHUB_SHA=head BEFORE=
export MOCK_FILES MOCK_ARTIFACTS='[]' MOCK_RUN='{}'

gh() {
  local response
  case "$2" in
    repos/owner/game/commits/head)
      response='{"commit":{"tree":{"sha":"tree"}},"parents":[{"sha":"base"}]}' ;;
    repos/owner/game/compare/"${BEFORE:-base}"...head)
      [[ -n $MOCK_FILES ]] || return 1
      response="{\"files\":$MOCK_FILES}" ;;
    repos/owner/game/actions/artifacts\?name=tested-tree)
      response="{\"artifacts\":$MOCK_ARTIFACTS}" ;;
    repos/owner/game/actions/runs/42)
      response=$MOCK_RUN ;;
    *) return 1 ;;
  esac
  jq -r "$4" <<<"$response"
}
export -f gh

check() {
  local actual expected
  expected=$(printf 'tree=tree\ntests=%s\ne2e=%s' "$2" "$3")
  actual=$(./needed-jobs.sh)
  if [[ $actual != "$expected" ]]; then
    printf '%s\nExpected:\n%s\nGot:\n%s\n' "$1" "$expected" "$actual" >&2
    exit 1
  fi
  echo "ok - $1"
}

MOCK_FILES='[{"filename":"docs/guide.md"}]'
check "docs only" true false
MOCK_FILES='[{"filename":"docs/guide.md"},{"filename":"rl/policy.json"}]'
check "the client loads the RL policy" true true
MOCK_FILES='[{"filename":"docs/old.ts","previous_filename":"shared/physics.ts"}]'
check "moving game code into docs still removes it from the game" true true
MOCK_FILES='[{"filename":".github/workflows/ci.yml"}]'
check "CI edits exercise the full workflow" true true
MOCK_FILES=
check "compare API failure" true true
MOCK_FILES='[]'
check "empty diff" true true
MOCK_FILES=$(jq -nc '[range(100) | {filename:"docs/guide.md"}]')
check "possibly truncated diff" true true

# Lockfile hunk from a desktop release. A different workspace has the same indentation.
MOCK_FILES=$(jq -nc --arg patch '@@ -78,7 +78,7 @@
     },
     "desktop": {
       "name": "@racing/desktop",
-      "version": "0.1.39",
+      "version": "0.1.40",
       "dependencies": {' '[
  {filename:"desktop/package.json"},
  {filename:"package-lock.json",status:"modified",changes:2,patch:$patch}
]')
check "desktop release" true false
MOCK_FILES=$(jq '.[1].patch |= gsub("desktop"; "client")' <<<"$MOCK_FILES")
check "desktop edit alongside a client version change" true true
MOCK_FILES=$(jq 'del(.[1].patch)' <<<"$MOCK_FILES")
check "missing lockfile patch" true true

BEFORE=previous
MOCK_FILES='[{"filename":"README.md"}]'
check "push compares against the previous branch tip" true false
MOCK_FILES='[{"filename":"client/src/main.ts"}]'
MOCK_ARTIFACTS='[{"workflow_run":{"id":42,"head_repository_id":2,"repository_id":1}}]'
MOCK_RUN='{"path":".github/workflows/ci.yml","event":"pull_request","conclusion":"success"}'
check "a fork cannot vouch for a push" true true
MOCK_ARTIFACTS='[{"workflow_run":{"id":42,"head_repository_id":1,"repository_id":1}}]'
check "same tree passed CI on the PR" false false
MOCK_RUN=$(jq '.event = "push"' <<<"$MOCK_RUN")
check "a successful push is not a PR run" true true
MOCK_RUN=$(jq '.event = "pull_request" | .path = ".github/workflows/desktop.yml"' <<<"$MOCK_RUN")
check "only the CI workflow counts" true true
MOCK_RUN=$(jq '.path = ".github/workflows/ci.yml" | .conclusion = "failure"' <<<"$MOCK_RUN")
check "a failed PR still has an artifact" true true
