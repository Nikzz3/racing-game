#!/usr/bin/env bash
# Prints which CI jobs could tell us something new, as GITHUB_OUTPUT lines:
#   tests=false  a merged PR's run already passed on exactly these files
#   e2e=false    the above, or no changed file can reach the game in a browser
# Anything unexpected (an API error, a truncated diff) prints true: when in doubt, test.
# Needs GH_TOKEN, GITHUB_REPOSITORY and either PR (a PR's number) or, for a push,
# GITHUB_SHA and BEFORE (the commit master pointed at until then). It only reads, so try it:
#   GITHUB_REPOSITORY=<owner/repo> BEFORE=<sha> GITHUB_SHA=<sha> .github/scripts/needed-jobs.sh
set -uo pipefail
api() { gh api "repos/$GITHUB_REPOSITORY/$1" "${@:2}"; }

already_passed() {
  [[ -z ${PR:-} ]] || return 1
  local tree head
  tree=$(api "commits/$GITHUB_SHA" --jq .commit.tree.sha) || return 1
  # Only PRs into master: a stacked PR's run merged its head into another branch.
  head=$(api "commits/$GITHUB_SHA/pulls" \
    --jq 'map(select(.base.ref == "master" and .merged_at))[0].head.sha // empty') || return 1
  [[ -n $tree && -n $head ]] || return 1
  api "actions/workflows/ci.yml/runs?event=pull_request&status=success&head_sha=$head" \
    --jq '.workflow_runs[].head_commit.tree_id' | grep -qx "$tree"
}

# Files the browser suite never loads. rl/ is not one: the client imports rl/policy.json.
UNREACHABLE='^(docs|assets|desktop|\.claude|\.sandcastle)/|\.md$|^(LICENSE|t3\.json|\.env\.example|\.gitignore|\.worktreeinclude|docker-compose\.yml)$'

e2e_unaffected() {
  local files count
  if [[ -n ${PR:-} ]]; then
    files=$(api "pulls/$PR/files?per_page=100") || return 1
  else
    # The whole push, which may be several commits.
    files=$(api "compare/$BEFORE...$GITHUB_SHA" --jq .files) || return 1
  fi
  count=$(jq length <<<"$files") || return 1
  # An empty or full page may not be the whole change.
  ((count > 0 && count < 100)) || return 1
  # A release bump changes nothing in the lockfile but one "version" line.
  jq -e --arg unreachable "$UNREACHABLE" '
    def version_bump: .filename == "package-lock.json" and .changes == 2 and
      ([(.patch // "") | split("\n")[] | select(test("^[-+]"))]
        | length == 2 and all(test("^[-+]      \"version\": ")));
    (any(.[]; .filename == "desktop/package.json")) as $release |
    all(.[]; ([.filename, .previous_filename // .filename] | all(test($unreachable)))
      or ($release and version_bump))' <<<"$files" >/dev/null
}

tests=true e2e=true
if already_passed; then
  tests=false e2e=false
elif e2e_unaffected; then
  e2e=false
fi
echo "tests=$tests"
echo "e2e=$e2e"
