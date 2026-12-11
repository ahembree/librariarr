#!/usr/bin/env bash
# Remove text from the git history of every branch and tag.
#
# For real data that was committed by mistake (see CLAUDE.md, "No real data in
# the repository"): deleting it from the files leaves it in every earlier
# commit. This rewrites the commits that hold it, and their descendants, with
# each term replaced. Commits older than the first one that holds a term are
# left untouched, so they keep their ids and signatures.
#
# Usage:  scripts/scrub-history.sh <replacements-file> [repository-url]
#
#   <replacements-file>  one `real text==>replacement` per line, the format of
#                        `git filter-repo --replace-text`. Keep it OUTSIDE the
#                        repository and delete it afterwards.
#   [repository-url]     defaults to this checkout's `origin`.
#
# It works in a fresh clone in a temporary directory, verifies that no branch
# or tag still holds a term in a file, a commit message or an author field,
# and then prints the push command. It never pushes. Needs `git-filter-repo`
# (https://github.com/newren/git-filter-repo).
#
# After the push: every open pull request and every clone is based on the old
# history, and GitHub keeps the old commits reachable by id and through each
# pull request's `refs/pull/N/head` until GitHub Support removes them. Ask
# them to, citing "Removing sensitive data from a repository".
set -euo pipefail

if [ $# -lt 1 ] || [ ! -f "$1" ]; then
  sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
fi
command -v git-filter-repo >/dev/null || { echo "git-filter-repo is not installed." >&2; exit 2; }

replacements=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
url=${2:-$(git remote get-url origin)}
work=$(mktemp -d "${TMPDIR:-/tmp}/scrub-history.XXXXXX")

# The left-hand sides, as fixed strings for `git grep` and `git log`.
terms="$work/terms"
grep -v '^[[:space:]]*$' "$replacements" | sed 's/==>.*$//' > "$terms"
[ -s "$terms" ] || { echo "No replacements in $replacements." >&2; exit 2; }

echo "Cloning $url ..."
git clone --quiet --bare "$url" "$work/repo.git"
cd "$work/repo.git"
git for-each-ref --format='%(objectname) %(refname)' refs/heads refs/tags > "$work/refs-before"

# Does this commit hold a term: in a tracked file, its message or its author fields?
holds_term() {
  git grep -q -I -F -f "$terms" "$1" -- . 2>/dev/null && return 0
  git log -1 --format='%an%n%ae%n%cn%n%ce%n%B' "$1" | grep -q -F -f "$terms"
}

echo "Looking for the commits that hold a term ..."
: > "$work/affected"
for commit in $(git rev-list --all); do
  if holds_term "$commit"; then echo "$commit" >> "$work/affected"; fi
done
if [ ! -s "$work/affected" ]; then
  echo "No branch or tag holds any of the terms. Nothing to do."
  exit 0
fi

# Rewrite from each affected commit down to, but not including, its clean parents.
exclude=()
while read -r commit; do
  for parent in $(git rev-list --parents -n 1 "$commit" | cut -d' ' -f2-); do
    grep -q "^$parent$" "$work/affected" || exclude+=("^$parent")
  done
done < "$work/affected"
mapfile -t refs < <(
  while read -r commit; do git for-each-ref --format='%(refname)' refs/heads refs/tags --contains "$commit"; done \
    < "$work/affected" | sort -u
)
echo "$(wc -l < "$work/affected") commit(s) hold a term; rewriting ${#refs[@]} branch(es) and tag(s) ..."
# shellcheck disable=SC2046
git filter-repo --force --quiet --replace-text "$replacements" --replace-message "$replacements" \
  --refs "${refs[@]}" $(printf '%s\n' "${exclude[@]}" | sort -u)

echo "Verifying ..."
left=0
for commit in $(git rev-list --all); do
  if holds_term "$commit"; then left=$((left + 1)); fi
done
if [ "$left" -ne 0 ]; then
  echo "$left commit(s) still hold a term (an author field, or a spelling the replacements miss). Not safe to push." >&2
  exit 1
fi

push="git -C $work/repo.git push --atomic"
specs=""
changed=0
while read -r old ref; do
  new=$(git rev-parse "$ref")
  if [ "$old" != "$new" ]; then
    push="$push --force-with-lease=$ref:$old"
    specs="$specs $ref:$ref"
    changed=$((changed + 1))
  fi
done < "$work/refs-before"

cat <<DONE

Clean: no branch or tag holds a term any more. $changed ref(s) changed.
Old-to-new commit ids: $work/repo.git/filter-repo/commit-map

To publish (the default branch must allow force pushes while you do):

  $push "$url"$specs

Then delete $replacements and $work.
DONE
