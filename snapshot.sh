#!/usr/bin/env bash
set -euo pipefail
source_root=$1
snapshot=$2
# The core shows this script's stderr when a staged review cannot proceed. Git
# names a lock it could not take but not who holds it, and the holder is gone by
# the time anyone reads the report, so a failure also names its command and
# every lock still present in either repository, with any process holding it.
report_failure() {
  local status=$1 line=$2 command=$3 source_git_dir common_dir git_dir lock holders
  printf 'snapshot.sh:%s: `%s` exited %s\n' "$line" "$command" "$status" >&2
  source_git_dir=$(git -C "$source_root" rev-parse --path-format=absolute --git-dir 2>/dev/null) || source_git_dir=""
  common_dir=$(git -C "$source_root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || common_dir=""
  [[ "$common_dir" != "$source_git_dir" ]] || common_dir=""
  for git_dir in "$snapshot/.git" "$source_git_dir" "$common_dir"; do
    [[ -n "$git_dir" && -d "$git_dir" ]] || continue
    for lock in "$git_dir"/*.lock; do
      [[ -e "$lock" ]] || continue
      if ! command -v lsof >/dev/null 2>&1; then
        holders='holder unknown: lsof is unavailable'
      elif holders=$(lsof -t -- "$lock" 2>/dev/null | paste -sd , -) && [[ -n "$holders" ]]; then
        holders="held by $(ps -o pid=,command= -p "$holders" 2>/dev/null | sed 's/^ *//' | paste -sd ';' - || printf 'pid %s' "$holders")"
      else
        holders='no process has it open'
      fi
      printf 'lock %s: %s\n' "$lock" "$holders" >&2
    done
  done
}
trap 'report_failure $? $LINENO "$BASH_COMMAND"' ERR
isolated_git=(env)
while IFS= read -r name; do isolated_git+=(-u "$name"); done \
  < <(git -C "$source_root" rev-parse --local-env-vars)
isolated_git+=(git)
# The caller owns $snapshot exclusively and may hand it to a later review, so
# this script reconciles whatever an earlier run left there. Naming the Git
# directory explicitly keeps `git clean` from ever reaching an enclosing repository.
snapshot_git=(env GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null "${isolated_git[@]}"
  --git-dir="$snapshot/.git" --work-tree="$snapshot" -c core.autocrlf=false -c core.quotePath=false)
if [[ ! -f "$snapshot/.git/gg-snapshot" ]]; then
  rm -rf "$snapshot"
  # Shared objects are read-only; the snapshot owns its index and configuration.
  # It borrows the source's object store and holds no refs. A clone copied every
  # source branch, and deleting them in one transaction failed whenever two
  # branch names differed only by case: both deletions lock one path on a
  # case-folding filesystem, so every staged review in that repository errored.
  objects=$(git -C "$source_root" rev-parse --path-format=absolute --git-path objects)
  env GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null "${isolated_git[@]}" init --quiet -- "$snapshot"
  printf '%s\n' "$objects" >"$snapshot/.git/objects/info/alternates"
  # Higher-precedence attributes prevent checkout filters from changing indexed bytes.
  mkdir -p "$snapshot/.git/info"
  printf '%s\n' '* -text -eol -filter -ident -working-tree-encoding' >"$snapshot/.git/info/attributes"
  "${snapshot_git[@]}" config core.logAllRefUpdates false
  : >"$snapshot/.git/gg-snapshot"
fi
# A run killed mid-update can leave Git's lock behind; nothing else writes here.
rm -f "$snapshot/.git/index.lock"
# Staged checks compare against HEAD, so it follows the source's commit.
if head=$(git -C "$source_root" rev-parse -q --verify 'HEAD^{commit}'); then
  "${snapshot_git[@]}" update-ref --no-deref HEAD "$head"
else
  "${snapshot_git[@]}" symbolic-ref HEAD refs/heads/gg-unborn
fi
# Preserve the caller's selected index only while reading source entries.
"${snapshot_git[@]}" read-tree --empty
git -C "$source_root" ls-files --stage -z | "${snapshot_git[@]}" update-index -z --index-info
# Paths the index dropped, and anything an earlier review's checks wrote, are untracked now.
"${snapshot_git[@]}" clean -ffdxq
if [[ -n "$("${snapshot_git[@]}" ls-files --unmerged)" ]]; then
  # Unmerged entries have no single checkout; drop bytes an earlier run left at
  # those paths, then take the full checkout that skips them.
  "${snapshot_git[@]}" ls-files --unmerged -z | while IFS= read -r -d '' entry; do
    rm -rf -- "${snapshot:?}/${entry#*$'\t'}"
  done
  "${snapshot_git[@]}" checkout-index --all --force --ignore-skip-worktree-bits
else
  # On a case-folding filesystem a case-only rename leaves the old spelling,
  # which `git clean` sees as the new entry. Unlink every path this snapshot's
  # previous review held and the index dropped, so the new spelling is written.
  tree=$("${snapshot_git[@]}" write-tree)
  if previous=$(cat "$snapshot/.git/gg-tree" 2>/dev/null) && "${snapshot_git[@]}" cat-file -e "$previous^{tree}" 2>/dev/null; then
    "${snapshot_git[@]}" diff-tree -r --name-only --diff-filter=D -z "$previous" "$tree" | while IFS= read -r -d '' path; do
      rm -rf -- "${snapshot:?}/$path"
      while [[ "$path" == */* ]] && path=${path%/*} && rmdir -- "$snapshot/$path" 2>/dev/null; do :; done
    done
  fi
  # Reloaded entries carry no stat data, so this compares every file's content;
  # only entries whose bytes differ are written. A filesystem can hold fewer
  # names than an index: on case-insensitive APFS, `LOA.pdf` and `loa.pdf` are
  # one file. --force writes each listed name, so a shared name holds exactly
  # one entry's bytes. Real write failures still exit nonzero.
  "${snapshot_git[@]}" update-index -q --refresh >/dev/null
  "${snapshot_git[@]}" diff-files --name-only -z | "${snapshot_git[@]}" checkout-index --force -z --stdin
  printf '%s\n' "$tree" >"$snapshot/.git/gg-tree"
fi
# The filesystem, not a reimplementation of its case or Unicode folding, decides
# which entries it could not hold. Whatever still differs after the refresh is
# printed for the core, which refuses to review those paths from this snapshot.
"${snapshot_git[@]}" update-index -q --refresh >/dev/null
"${snapshot_git[@]}" diff-files --name-only
