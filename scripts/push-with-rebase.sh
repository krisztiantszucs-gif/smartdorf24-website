#!/usr/bin/env bash
# Commit is already made. Rebase onto the remote branch and push, retrying if
# another writer lands first. If the only conflicts are the generated files
# named as arguments, keep the freshly generated version from this job.
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "usage: push-with-rebase.sh <generated-file>..." >&2
  exit 2
fi

generated=("$@")

branch="$(git rev-parse --abbrev-ref HEAD)"
if [[ "$branch" == "HEAD" ]]; then
  branch="${GITHUB_REF_NAME:-main}"
fi

is_generated() {
  local path="$1" item
  for item in "${generated[@]}"; do
    [[ "$path" == "$item" ]] && return 0
  done
  return 1
}

rebase_in_progress() {
  [[ -d .git/rebase-merge || -d .git/rebase-apply ]]
}

# During rebase, --theirs is the commit being replayed: this job's generated file.
keep_generated_conflicts() {
  local path
  local -a conflicted=()
  mapfile -t conflicted < <(git diff --name-only --diff-filter=U)
  if [[ ${#conflicted[@]} -eq 0 ]]; then
    return 1
  fi
  for path in "${conflicted[@]}"; do
    if ! is_generated "$path"; then
      echo "Rebase conflict is not limited to generated data files:"
      printf '  %s\n' "${conflicted[@]}"
      return 1
    fi
  done
  for path in "${conflicted[@]}"; do
    echo "Keeping freshly generated $path"
    git checkout --theirs -- "$path"
    git add -- "$path"
  done
  GIT_EDITOR=true git rebase --continue
}

fetch_branch() {
  if ! git fetch origin "$branch"; then
    return 1
  fi
  # Shallow Actions checkouts can lack the history rebase needs.
  if [[ "$(git rev-parse --is-shallow-repository)" == "true" ]]; then
    git fetch --deepen=100 origin "$branch" || git fetch --unshallow origin "$branch" || true
  fi
}

delays=(2 4 8 16)
attempt=1
while [[ $attempt -le 5 ]]; do
  echo "Push attempt $attempt/5 to $branch"
  if fetch_branch && git rebase --autostash "origin/$branch"; then
    if git push origin "HEAD:$branch"; then
      echo "Pushed to $branch"
      exit 0
    fi
    echo "Push rejected; remote moved again."
  else
    echo "Rebase onto origin/$branch did not finish cleanly."
    if rebase_in_progress; then
      if keep_generated_conflicts; then
        if git push origin "HEAD:$branch"; then
          echo "Pushed to $branch after keeping generated files"
          exit 0
        fi
        echo "Push rejected after resolving generated-file conflicts."
      else
        git rebase --abort || true
        exit 1
      fi
    fi
  fi
  if [[ $attempt -lt 5 ]]; then
    sleep "${delays[$((attempt - 1))]}"
  fi
  attempt=$((attempt + 1))
done

echo "Push failed after 5 attempts."
exit 1
