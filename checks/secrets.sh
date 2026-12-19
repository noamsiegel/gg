#!/usr/bin/env bash
# gg-globs: *
#
# Range scans must inspect Git history, not merely the checked-out tree: a
# secret can be introduced and removed in separate commits while remaining in
# the range being published. A scoped range scans the same outgoing patches and
# reports only the Git-produced paths the core selected. Other review modes
# intentionally copy only gg's selected files into an isolated tree. Besides
# preserving repo-relative path attribution, that prevents a repository-local
# gitleaks configuration from weakening the personal review policy.

set -euo pipefail

if ! command -v gitleaks >/dev/null 2>&1; then
  echo "gitleaks is not available"
  exit 2
fi

tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/gg-secrets.XXXXXX")
trap 'rm -rf "$tmp_dir"' EXIT

# Extend the built-in rules without letting repository or environment config
# weaken them. Only complete Django dependency tuples, not other migration
# contents or tuple lines with appended code/comments, are false positives.
cat >"$tmp_dir/gitleaks.toml" <<'EOF'
[extend]
useDefault = true

[[rules]]
id = "generic-api-key"

[[rules.allowlists]]
description = "Django migration dependency tuples"
condition = "AND"
paths = ['''(^|/)migrations/[^/]+\.py$''']
regexTarget = "line"
regexes = ['''^\s*\([ \t]*(?:'[A-Za-z_][A-Za-z0-9_]*'|"[A-Za-z_][A-Za-z0-9_]*")[ \t]*,[ \t]*(?:'[0-9]{4}_[A-Za-z0-9_]+'|"[0-9]{4}_[A-Za-z0-9_]+")[ \t]*\)[ \t]*,?\s*$''']
EOF

# Each finding is two lines: its exact path, used only to apply a pathspec
# scope, then the record gg prints.
cat >"$tmp_dir/report.tmpl" <<'EOF'
{{- range . }}{{ .File }}
{{ .File }}:{{ .StartLine }}: {{ .RuleID }} {{ .Description }}
{{ end -}}
EOF

report="$tmp_dir/findings.txt"
stderr_log="$tmp_dir/gitleaks.err"

# `--report-template` is inert unless `--report-format template` accompanies it.
# Without the format flag gitleaks exits fatally, writes no report at all, and a
# naive reading of its exit status reports the repository as clean. Verified
# against gitleaks 8.30.1; a silent false "no secrets" is the worst failure this
# check has, so the report file's existence is treated as part of the verdict.
report_args=(
  --config "$tmp_dir/gitleaks.toml"
  --no-banner
  --report-format template
  --report-template "$tmp_dir/report.tmpl"
  --report-path "$report"
)

set +e
status=0
scoped=false
if [[ -n "${GG_RANGE:-}" ]]; then
  history_root="$tmp_dir/repository.git"
  if [[ $# -gt 0 ]]; then
    if [[ $1 == -- ]]; then
      scoped=true
    else
      printf 'secrets expected pathspecs after --\n' >"$stderr_log"
      status=3
    fi
  fi
  # A scoped push scans every outgoing patch and drops findings outside the
  # selected paths afterwards. Rewriting the changed files' history first
  # (fast-export of every ref) walked the whole repository history per push
  # and, in a partial clone, fetched every historical blob of those files: a
  # one-commit push on a 41,602-commit monorepo outran the 60-second pre-push
  # budget. It also needed a symbolic local ref, so a push of a raw object name
  # could not be scanned. GG_RANGE starts with the object name Git supplied on
  # pre-push stdin, which is exactly what the push publishes.
  if [[ $status -eq 0 ]]; then
    # `--mirror`, not `--bare`: a bare clone maps the source's branches into
    # refs/heads and carries NO refs/remotes at all, so a range that excludes what
    # remotes already have (`<sha> --not --remotes`) silently matches nothing to
    # exclude and degenerates into "everything reachable from <sha>". Pushing a
    # branch that merged upstream forward then scans the entire upstream history and
    # blocks on somebody else's already-published file. `--mirror` maps every ref
    # verbatim, remote-tracking refs included, so the exclusion resolves here the
    # same way it does in the working repository.
    # Borrow local objects instead of transport-cloning and repacking every
    # promised object in a partial clone. The source repository stays alive
    # until gitleaks finishes using this temporary clone's alternates.
    git clone --quiet --mirror --shared "$GG_ROOT" "$history_root" 2>>"$stderr_log"
    status=$?
  fi
  # Alternates expose existing objects, not the donor's lazy-fetch settings.
  # Fetch missing scan objects from its real promisor, never from the donor's
  # upload-pack (which does not hydrate promised objects for clients).
  if [[ $status -eq 0 ]]; then
    while IFS= read -r remote; do
      [[ "$(git -C "$GG_ROOT" config --bool --get "remote.$remote.promisor")" == true ]] || continue
      promisor_url=$(git -C "$GG_ROOT" remote get-url "$remote") || { status=3; break; }
      case "$promisor_url" in
        /*|*://*|*:*) ;;
        *) promisor_url="$GG_ROOT/$promisor_url" ;;
      esac
      git -C "$history_root" config "remote.$remote.url" "$promisor_url" &&
        git -C "$history_root" config "remote.$remote.promisor" true &&
        git -C "$history_root" config "remote.$remote.partialclonefilter" \
          "$(git -C "$GG_ROOT" config --get "remote.$remote.partialclonefilter" || printf 'blob:none')" ||
        { status=3; break; }
    done < <(git -C "$GG_ROOT" remote) 2>>"$stderr_log"
  fi
  if [[ $status -eq 0 ]]; then
    env -u GITLEAKS_CONFIG -u GITLEAKS_CONFIG_TOML gitleaks detect \
      --source "$history_root" \
      --log-opts="$GG_RANGE" \
      "${report_args[@]}" >/dev/null 2>>"$stderr_log"
    status=$?
  fi
else
  scan_root="$tmp_dir/source"
  mkdir -p "$scan_root"
  while IFS= read -r path; do
    [[ -n "$path" ]] || continue
    [[ -f "$GG_ROOT/$path" || -L "$GG_ROOT/$path" ]] || continue
    mkdir -p "$scan_root/$(dirname "$path")"
    cp -P "$GG_ROOT/$path" "$scan_root/$path"
  done <<<"${GG_FILES:-}"

  # Scan from inside the staging tree with `--source .` so gitleaks emits paths
  # relative to it, which are exactly the repo-relative paths gg passed in.
  # Passing an absolute --source makes every finding carry the temp directory,
  # and prefix-stripping it is unreliable because macOS resolves /var through a
  # /private symlink that gitleaks may or may not expand.
  (
    cd "$scan_root"
    env -u GITLEAKS_CONFIG -u GITLEAKS_CONFIG_TOML gitleaks detect \
      --source . \
      --no-git \
      "${report_args[@]}"
  ) >/dev/null 2>>"$stderr_log"
  status=$?
fi
set -e

# 0 = clean, 1 = leaks found. Anything else, or a missing report, means gitleaks
# never produced a verdict; that must surface as a check error rather than pass
# as clean. gg reserves exit 2 for an unavailable runner, so errors exit 3.
if (( status != 0 && status != 1 )) || [[ ! -f "$report" ]]; then
  printf 'gitleaks failed (exit %s): %s\n' "$status" "$(tr '\n' ' ' <"$stderr_log" | tail -c 300)"
  exit 3
fi

# A file name holding a newline splits its record and the pairs stop lining up.
# Refuse the verdict rather than drop or misattribute a finding.
kept="$tmp_dir/kept"
: >"$kept"
while IFS= read -r path; do
  if ! IFS= read -r finding || [[ "$finding" != "$path:"* ]]; then
    echo "cannot attribute a gitleaks finding to one path; a file name may contain a newline"
    exit 3
  fi
  if $scoped && ! grep -Fxq -- "$path" <<<"${GG_FILES:-}"; then continue; fi
  printf '%s\n' "$finding" >>"$kept"
done <"$report"
cat "$kept"

exit 0
