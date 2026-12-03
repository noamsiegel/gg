# AGENTS.md

This file orients agents working on **gg** itself. Read `CONTEXT.md` for the load-bearing invariants and architecture decisions. See `README.md` for the user-facing surface.

## How to work here

- **This repo direct-main. Never open pull request.**
- Verify locally through a real Git hook, not only `bun test`: symlink a scratch `<prefix>/bin/gg` to this checkout's `gg` (the layout `install.sh` makes under `BIN_DIR` and `GG_HOME`; `gg` finds `checks/` and `snapshot.sh` through the resolved link), point a throwaway repository's hook at it, and drive a real `git commit` or `git push`. Most tests call `gg` directly, outside Git's hook environment, and the `gg` on `PATH` is the last released version.
- Put orchestration, file selection, Git range handling, result classification, and all presentation in the `gg` core executable.
- Put one review implementation in each executable `checks/*.sh` file. Do not add a registry or a second presentation path.
- Never author or modify per-repository configuration. Checks either need no configuration or honor a contracts file the repository already owns.
- Dogfood `agents-trace`: since changes land directly on `main` without a PR, after push run `agents-trace gist-create` and `agents-trace collect` for local audit evidence. `agents-trace pr-attach` does not apply to this repository.

## Check contract

Each check declares its file globs in one header line:

```bash
# gg-globs: *.py *.pyi
```

The core invokes a check only when at least one changed file matches. It provides `GG_ROOT`, `GG_INVOKE_DIR`, `GG_BASE`, `GG_RANGE`, `GG_LOCAL_REF`, `GG_FILES`, and `GG_MODE` as documented in `README.md`.

Checks emit only findings in `path:line: message` or `path: message` form. They must not print headings, banners, summaries, or blank lines. Exit `0` means the check ran, including when findings exist. Exit `2` means a required runner is unavailable and must include one short reason on stdout. Any other exit means the check itself errored.

Completed `gg` reviews exit `0` even with findings. Incomplete execution exits `1`; invalid usage exits `2`; check exit `4` means not applicable. `gg guard pre-push` retains blocking exit `1` for findings or unavailable protection, limited to secrets and large files.

## Documentation index

- `README.md` - installation, commands, roster, check protocol, and boundaries.
- `CONTEXT.md` - architecture, invariants, module map, and ADRs.
- `CHANGELOG.md` - release history and breaking changes.
- `CONTRIBUTING.md` - contribution workflow.
- `SECURITY.md` - vulnerability reporting.
