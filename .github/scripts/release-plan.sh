#!/usr/bin/env bash
# Plan a release: compute the version with git-cliff and render the notes.
#
# Inputs, as environment variables:
#   BUMP      auto | patch | minor | major (auto = from the commits)
#   GIT_CLIFF the git-cliff command, defaults to a pinned uvx run
#
# Outputs: notes.md in the working directory, tag/version/target appended to
# $GITHUB_OUTPUT, a summary appended to $GITHUB_STEP_SUMMARY.
set -euo pipefail

BUMP="${BUMP:-auto}"
GIT_CLIFF="${GIT_CLIFF:-uvx git-cliff@2.10.1}"
GITHUB_OUTPUT="${GITHUB_OUTPUT:-/dev/null}"
GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/null}"

cliff() { $GIT_CLIFF --unreleased "$@"; }

# Stable tags only, as cliff.toml's tag_pattern.
previous="$(git tag --list 'v*' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n1 || true)"
target="$(git rev-parse HEAD)"

bump_flag=()
[ "$BUMP" = auto ] || bump_flag=(--bump "$BUMP")
tag="$(cliff --bumped-version ${bump_flag[@]+"${bump_flag[@]}"})"
version="${tag#v}"

if [ "$tag" = "$previous" ]; then
  echo "::error::Nothing to release: no commits since $previous"
  exit 1
fi
if [ -n "$previous" ] &&
   [ "$(printf '%s\n%s\n' "$previous" "$tag" | sort -V | tail -n1)" != "$tag" ]; then
  echo "::error::$tag is not newer than $previous"
  exit 1
fi
if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
  echo "::error::$tag already exists"
  exit 1
fi
cliff --tag "$tag" --strip all > notes.md

{
  echo "## $tag at ${target:0:7}"
  echo
  cat notes.md
} >> "$GITHUB_STEP_SUMMARY"
{
  echo "tag=$tag"
  echo "version=$version"
  echo "target=$target"
} >> "$GITHUB_OUTPUT"
echo "$tag at ${target:0:7}"
