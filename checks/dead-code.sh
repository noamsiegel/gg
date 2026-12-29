#!/usr/bin/env bash
# gg-globs: *.py
#
# This check is structurally different from the other checks: it analyzes the
# whole repository, then reports only findings in GG_FILES. Vulture needs that
# whole-program view because a function defined in a changed file can be called
# from an unchanged file; analyzing only the diff would invent a dead-code
# finding. Git supplies the input set so tracked code is included while ignored
# files and common generated or vendored directories are excluded cheaply. Tracked
# files that a sparse checkout leaves out are read from the index, because their
# callers count too.

set -euo pipefail

check_directory="$(cd "$(dirname "$0")" && pwd)"
source "$check_directory/runners"
gg_require_runner python vulture

cd "$GG_ROOT"
# Bash 3.2 has no `mapfile`, so keep the Git-produced path set in a temporary
# file. The prepared runner's Python process loads that list after startup,
# avoiding ARG_MAX while preserving one whole-program usage graph.
# The explicit empty case command also avoids a Bash 3.2 parser bug.
python_file_list=$(mktemp)
output=$(mktemp)
trap 'rm -f "$python_file_list" "$output"' EXIT
# Tags from ls-files -t: S is left out by a sparse checkout, R is deleted from
# the working tree.
while IFS=" " read -r tag path; do
  [[ -n "$path" ]] || continue
  case "/$path/" in
    */.venv/*|*/node_modules/*|*/build/*|*/dist/*|*/.git/*) : ;;
    *) printf '%s %s\n' "$tag" "$path" ;;
  esac
done < <(git ls-files -t --cached --others --deleted --exclude-standard -- '*.py') >"$python_file_list"

if [[ ! -s "$python_file_list" ]]; then
  printf '%s\n' 'no Python files outside excluded directories'
  exit 4
fi

status=0
runner_python="${runner%/*}/python"
"$runner_python" -c '
import ast
import hashlib
import io
import json
import os
import sqlite3
import subprocess
import sys
import time
import tokenize
from pathlib import Path

import vulture as vulture_package
from vulture import utils as vulture_utils
from vulture.config import InputError, make_config
from vulture.core import Item, Vulture, _is_test_file
from vulture.utils import ExitCode

root = Path.cwd().resolve()
with open(sys.argv[1], encoding="utf-8") as file_list:
    entries = [line.rstrip("\n").split(" ", 1) for line in file_list]
deleted = {path for tag, path in entries if tag == "R"}
absent = {path for tag, path in entries if tag == "S" and not Path(path).exists()}
# Regular files only: the target of a left-out symlink is analyzed under its own path.
index_blobs = {}
if absent:
    index = subprocess.run(
        ["git", "ls-files", "--stage", "--", "*.py", "*cookiecutter.json"],
        stdout=subprocess.PIPE, check=True, encoding="utf-8",
    ).stdout
    for entry in index.splitlines():
        details, path = entry.split("\t", 1)
        mode, blob, _ = details.split()
        if mode.startswith("100"):
            index_blobs[path] = blob

def is_python_source(path):
    # A cookiecutter.json owns brace-path files as render inputs.
    source_path = Path(path)
    return not (
        ("{{" in path or "}}" in path)
        and any(
            (parent / "cookiecutter.json").is_file() or str(parent / "cookiecutter.json") in index_blobs
            for parent in source_path.parents
        )
    )

paths = [
    path
    for path in dict.fromkeys(path for _, path in entries)
    if path not in deleted and (path not in absent or path in index_blobs) and is_python_source(path)
]
if not paths:
    raise SystemExit(4)
try:
    config = make_config(paths)
except InputError as error:
    print(error, file=sys.stderr)
    raise SystemExit(ExitCode.InvalidCmdlineArguments)
vulture = Vulture(
    verbose=config["verbose"],
    ignore_names=config["ignore_names"],
    ignore_decorators=config["ignore_decorators"],
)
# Vulture requests type-comment parsing. Valid Python can contain a regular
# comment shaped like an invalid type comment; retry only that parser failure
# without type comments so the module remains in the whole-program graph.
original_parse = ast.parse
def parse_compatible_type_comments(*args, **kwargs):
    try:
        return original_parse(*args, **kwargs)
    except SyntaxError as type_comment_error:
        if not kwargs.get("type_comments"):
            raise
        kwargs["type_comments"] = False
        try:
            return original_parse(*args, **kwargs)
        except SyntaxError:
            raise type_comment_error

original_get_modules = vulture_utils.get_modules
absent_modules = {root / path: index_blobs[path] for path in paths if path in absent}
def get_modules(module_paths):
    return original_get_modules(
        [path for path in module_paths if root / path not in absent_modules]
    ) + list(absent_modules)

index_reader = None
def read_index(path):
    global index_reader
    if index_reader is None:
        # A review never downloads into the reviewed repository: in a partial
        # clone Git would otherwise fetch each left-out file on its own.
        index_reader = subprocess.Popen(
            ["git", "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            env={**os.environ, "GIT_NO_LAZY_FETCH": "1"},
        )
    index_reader.stdin.write(absent_modules[path].encode() + b"\n")
    index_reader.stdin.flush()
    header = index_reader.stdout.readline().split()
    if len(header) != 3:
        raise SystemExit(f"Error: {path.relative_to(root)} is not checked out and its content is not in this clone; gg does not download it.")
    source = io.BytesIO(index_reader.stdout.read(int(header[2]) + 1)[:-1])
    try:
        encoding, _ = tokenize.detect_encoding(source.readline)
        source.seek(0)
        return io.TextIOWrapper(source, encoding).read()
    except (SyntaxError, UnicodeDecodeError) as error:
        raise vulture_utils.VultureInputException from error

original_read_file = vulture_utils.read_file
def read_python_or_hex_cell(path):
    source = read_index(path) if path in absent_modules else original_read_file(path)
    lines = source.splitlines(keepends=True)
    if "Python cell template" not in "".join(lines[:30]):
        return source
    transformed = []
    for line in lines:
        body = line.rstrip("\r\n")
        ending = line[len(body):]
        if body.lstrip().startswith(("!", "%")):
            indentation = body[: len(body) - len(body.lstrip())]
            transformed.append(f"{indentation}# gg: Hex cell magic omitted{ending}")
        else:
            transformed.append(line)
    return "".join(transformed)

# Existing staged snapshots cache source bytes, not the Vulture AST walk. Cache
# per-module facts, never the final findings: every run still rebuilds the full
# graph, applies current exclusions and loads the current import whitelists.
# SQLite batches avoid creating thousands of cache files/filesystem events.
collections = (
    "defined_attrs", "defined_classes", "defined_funcs", "defined_imports",
    "defined_methods", "defined_props", "defined_vars", "unreachable_code",
)
cache = None
pending = []
fingerprint = hashlib.sha256(
    Path(sys.argv[2]).read_bytes()
    + json.dumps([
        vulture_package.__version__, sys.version,
        config["ignore_names"], config["ignore_decorators"],
    ]).encode()
).digest()
if not config["verbose"]:
    try:
        directory = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "gg/vulture.noindex"
        directory.mkdir(parents=True, exist_ok=True)
        cache = sqlite3.connect(directory / "analysis.sqlite3", timeout=0.05)
        cache.execute("PRAGMA journal_mode=WAL")
        cache.execute("CREATE TABLE IF NOT EXISTS analysis (key TEXT PRIMARY KEY, payload TEXT NOT NULL, created INTEGER NOT NULL) WITHOUT ROWID")
        cache.execute("CREATE INDEX IF NOT EXISTS analysis_created ON analysis (created)")
        with cache:
            cache.execute("DELETE FROM analysis WHERE created < ?", (int(time.time()) - 7 * 86400,))
    except (OSError, sqlite3.Error):
        if cache is not None:
            cache.close()
        cache = None

def flush_cache():
    global cache
    if cache is not None and pending:
        try:
            with cache:
                cache.executemany("INSERT OR REPLACE INTO analysis VALUES (?, ?, ?)", pending)
        except sqlite3.Error:
            cache.close()
            cache = None
    pending.clear()

def cached_scan(code, filename=""):
    global cache
    if cache is None:
        return Vulture.scan(vulture, code, filename)
    filename = Path(filename)
    # Vulture treats test files specially, including test-named ancestors outside
    # the repository. Retain that context while sharing facts across checkouts.
    path = str(filename.relative_to(root)) if filename.is_relative_to(root) else str(filename)
    digest = hashlib.sha256(fingerprint)
    digest.update(json.dumps([path, _is_test_file(filename)]).encode())
    digest.update(code.encode())
    key = digest.hexdigest()
    try:
        row = cache.execute("SELECT payload FROM analysis WHERE key = ?", (key,)).fetchone()
    except sqlite3.Error:
        cache.close()
        cache = None
        pending.clear()
        return Vulture.scan(vulture, code, filename)
    module = Vulture(ignore_names=config["ignore_names"], ignore_decorators=config["ignore_decorators"])
    hit = False
    if row is not None:
        try:
            facts = json.loads(row[0])
            if not isinstance(facts, list) or len(facts) != len(collections) + 1 or not all(isinstance(group, list) for group in facts):
                raise ValueError("invalid cached module")
            for name, group in zip(collections, facts):
                for fields in group:
                    if not isinstance(fields, list) or len(fields) != 6 or not all(type(value) is kind for value, kind in zip(fields, (str, str, int, int, str, int))):
                        raise ValueError("invalid cached definition")
                    item_name, typ, first, last, message, confidence = fields
                    if not 0 < first <= last or not 0 <= confidence <= 100:
                        raise ValueError("invalid cached location")
                    getattr(module, name).append(Item(item_name, typ, filename, first, last, message, confidence))
            if not all(isinstance(name, str) for name in facts[-1]):
                raise ValueError("invalid cached usage")
            module.used_names.update(facts[-1])
            hit = True
        except (TypeError, ValueError):
            # A damaged optional cache must never turn analysis into a clean run.
            module = Vulture(ignore_names=config["ignore_names"], ignore_decorators=config["ignore_decorators"])
    if not hit:
        Vulture.scan(module, code, filename)
        if module.exit_code == ExitCode.NoDeadCode:
            facts = [
                [[item.name, item.typ, item.first_lineno, item.last_lineno, item.message, item.confidence]
                 for item in getattr(module, name)]
                for name in collections
            ]
            facts.append(sorted(module.used_names))
            pending.append((key, json.dumps(facts, separators=(",", ":")), int(time.time())))
            if len(pending) >= 256:
                flush_cache()
    for name in collections:
        getattr(vulture, name).extend(getattr(module, name))
    vulture.used_names.update(module.used_names)
    if module.exit_code == ExitCode.InvalidInput:
        vulture.exit_code = module.exit_code

if cache is not None:
    vulture.scan = cached_scan

ast.parse = parse_compatible_type_comments
vulture_utils.get_modules = get_modules
vulture_utils.read_file = read_python_or_hex_cell
try:
    vulture.scavenge(config["paths"], exclude=config["exclude"])
finally:
    flush_cache()
    if cache is not None:
        cache.close()
    if index_reader is not None:
        index_reader.communicate()
    ast.parse = original_parse
    vulture_utils.get_modules = original_get_modules
    vulture_utils.read_file = original_read_file
scan_status = vulture.exit_code
report_status = vulture.report(
    min_confidence=config["min_confidence"],
    sort_by_size=config["sort_by_size"],
    make_whitelist=config["make_whitelist"],
)
# Vulture 2.14 overwrites InvalidInput with DeadCode when both occur.
raise SystemExit(
    ExitCode.InvalidInput if scan_status == ExitCode.InvalidInput else report_status
)
' "$python_file_list" "$check_directory/dead-code.sh" >"$output" || status=$?
# Vulture exits 3 when it found dead code. That is a successful check run.
# The adapter uses 4 when every discovered Python path is a declared template.
if (( status == 4 )); then
  printf '%s\n' 'no analyzable Python sources outside declared templates'
  exit 4
fi
# Vulture exits 1 on invalid input. Exit 2 is reserved for "runner unavailable"
# in the gg protocol, so remap execution failures after filtering any findings.
check_status=0
if (( status != 0 && status != 3 )); then
  check_status=3
fi

# GG_FILES is newline-separated, so it must reach awk through ENVIRON rather than
# -v: awk's -v processes escape sequences and cannot carry a literal newline.
awk '
  BEGIN {
    count = split(ENVIRON["GG_FILES"], paths, "\n")
    for (i = 1; i <= count; i++) wanted[paths[i]] = 1
  }
  {
    path = $0
    sub(/:[0-9]+:.*/, "", path)
    sub(/^\.\//, "", path)
    if (wanted[path]) print
  }
' "$output"

exit "$check_status"
