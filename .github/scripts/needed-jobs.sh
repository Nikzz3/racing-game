#!/usr/bin/env bash
# Prints which CI jobs could tell us something new, as GITHUB_OUTPUT lines:
#   tree=<sha>   the exact files under test (for a PR, merged with its base)
#   tests=false  a run on a PR into master already passed on exactly these files
#   e2e=false    the above, or no changed file can reach the game in a browser
# Anything unexpected (an API error, a truncated diff) prints true: when in doubt, test.
# Needs GH_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA and, for a push, BEFORE (the commit master
# pointed at until then). It only reads, so try it:
#   GITHUB_REPOSITORY=<owner/repo> BEFORE=<sha> GITHUB_SHA=<sha> .github/scripts/needed-jobs.sh
set -uo pipefail
api() { gh api "repos/$GITHUB_REPOSITORY/$1" "${@:2}"; }

tree=$(api "commits/$GITHUB_SHA" --jq .commit.tree.sha) || tree=
BEFORE=${BEFORE:-}

# Each run on a PR into master leaves an artifact named after the tree it tested (ci.yml).
already_passed() {
  [[ -n $BEFORE && -n $tree ]] || return 1
  local runs run
  runs=$(api "actions/artifacts?name=tested-$tree" --jq '.artifacts[].workflow_run
    | select(.head_repository_id == .repository_id) | .id') || return 1
  for run in $runs; do
    [[ $(api "actions/runs/$run" --jq '"\(.path) \(.event) \(.conclusion)"') == \
      ".github/workflows/ci.yml pull_request success" ]] && return 0
  done
  return 1
}

# Files the browser suite never loads. rl/ is not one: the client imports rl/policy.json.
UNREACHABLE='^(docs|assets|desktop|\.claude|\.sandcastle)/|\.md$|^(LICENSE|t3\.json|\.env\.example|\.gitignore|\.worktreeinclude|docker-compose\.yml)$'

e2e_unaffected() {
  local files count from=$BEFORE
  # GITHUB_SHA of a PR is its merge into the base, which is the first parent.
  [[ -n $from ]] || from=$(api "commits/$GITHUB_SHA" --jq '.parents[0].sha') || return 1
  files=$(api "compare/$from...$GITHUB_SHA" --jq .files) || return 1
  count=$(jq length <<<"$files") || return 1
  # An empty or full page may not be the whole change.
  ((count > 0 && count < 100)) || return 1
  # Every package has the same indentation. Only skip a version change when
  # the patch context identifies the desktop workspace.
  jq -e --arg unreachable "$UNREACHABLE" '
    def version_bump:
      .filename == "package-lock.json" and .status == "modified" and .changes == 2 and
      (.patch // "" | test(
        "\n     \"desktop\": [{]\n" +
        "       \"name\": \"@racing/desktop\",\n" +
        "-      \"version\": \"[^\"]+\",\n" +
        "[+]      \"version\": \"[^\"]+\",(\n|$)"));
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
echo "tree=$tree"
echo "tests=$tests"
echo "e2e=$e2e"
