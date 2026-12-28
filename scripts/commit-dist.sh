#!/usr/bin/env bash
#
# Commit the built dist/ to a branch through the GitHub API.
#
# Commits made through the API with an App token are signed, which main
# requires. Run it from the folder that holds dist/. It needs gh and jq.
#
# Environment:
#   GH_TOKEN  token that can write to the repo
#   REPO      owner/name
#   BRANCH    branch to commit to
#   HEAD      commit that dist/ was built from

set -euo pipefail

: "${GH_TOKEN:?}" "${REPO:?}" "${BRANCH:?}" "${HEAD:?}"

if [ ! -s dist/index.js ]; then
  echo "::error::No dist/index.js in the bundle built for $BRANCH"
  exit 1
fi

# Build the dist/ tree from nothing, so files that are no longer built go away.
entries='[]'
while IFS= read -r file; do
  blob=$(base64 < "dist/$file" | tr -d '\n' \
    | jq --raw-input --slurp '{content: ., encoding: "base64"}' \
    | gh api "repos/$REPO/git/blobs" --input - --jq .sha)
  entries=$(jq --compact-output --arg path "$file" --arg sha "$blob" \
    '. + [{path: $path, mode: "100644", type: "blob", sha: $sha}]' \
    <<< "$entries")
done < <(cd dist && find . -type f | sed 's|^\./||' | sort)

dist_tree=$(jq '{tree: .}' <<< "$entries" \
  | gh api "repos/$REPO/git/trees" --input - --jq .sha)
base_tree=$(gh api "repos/$REPO/git/commits/$HEAD" --jq .tree.sha)
tree=$(jq --null-input --arg base "$base_tree" --arg dist "$dist_tree" \
  '{base_tree: $base, tree: [{path: "dist", mode: "040000", type: "tree", sha: $dist}]}' \
  | gh api "repos/$REPO/git/trees" --input - --jq .sha)

if [ "$tree" = "$base_tree" ]; then
  echo "dist/ on $BRANCH is already up to date."
  exit 0
fi

commit=$(jq --null-input --arg tree "$tree" --arg parent "$HEAD" \
  '{message: "build: bundle dist/", tree: $tree, parents: [$parent]}' \
  | gh api "repos/$REPO/git/commits" --input - --jq .sha)

# Without force, this fails if the branch moved since the build.
gh api --method PATCH "repos/$REPO/git/refs/heads/$BRANCH" \
  --raw-field sha="$commit" --field force=false --silent
echo "Committed dist/ to $BRANCH as $commit"
