import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, type SpawnSyncOptions } from 'node:child_process';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const GG = join(ROOT, 'gg');
const CHECKS = join(ROOT, 'checks');
const STRIPE_SECRET = ['sk', 'live', '4eC39HqLyjWDarjtT1zdp7dc'].join('_');
const repos: string[] = [];
// Staged reviews pool their index snapshots under the user cache; keep them out of the real one.
const CACHE = mkdtempSync(join(tmpdir(), 'gg-cache-'));

interface Result {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(command: string, args: string[] = [], options: SpawnSyncOptions = {}): Result {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  return {
    status: result.status,
    stdout: result.stdout?.toString() ?? '',
    stderr: result.stderr?.toString() ?? '',
  };
}

function combined(result: Result): string {
  return `${result.stdout}\n${result.stderr}`.trim();
}

function git(repo: string, ...args: string[]): Result {
  return run('git', args, { cwd: repo, env: testEnv() });
}

function testEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'gg test',
    GIT_AUTHOR_EMAIL: 'gg@example.test',
    GIT_COMMITTER_NAME: 'gg test',
    GIT_COMMITTER_EMAIL: 'gg@example.test',
    NO_COLOR: '1',
    XDG_CACHE_HOME: CACHE,
    GG_NO_UPDATE_CHECK: '1',
    ...extra,
  };
}

function newRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'gg-test-'));
  repos.push(repo);
  expect(git(repo, 'init', '-q', '-b', 'main').status).toBe(0);
  expect(git(repo, 'config', 'core.hooksPath', '/dev/null').status).toBe(0);
  return repo;
}

function write(repo: string, path: string, contents: string | Buffer): void {
  const target = join(repo, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function commit(repo: string, message = 'fixture'): string {
  expect(git(repo, 'add', '-A').status).toBe(0);
  const result = git(repo, 'commit', '-q', '-m', message);
  expect(result.status, combined(result)).toBe(0);
  return git(repo, 'rev-parse', 'HEAD').stdout.trim();
}

function gg(repo: string, args: string[] = [], options: SpawnSyncOptions = {}): Result {
  return run(GG, args, { cwd: repo, env: testEnv(), ...options });
}

function isolatedGg(checks: Record<string, string>): string {
  const harness = mkdtempSync(join(tmpdir(), 'gg-isolated-'));
  repos.push(harness);
  const executable = join(harness, 'gg');
  cpSync(GG, executable);
  cpSync(join(ROOT, 'snapshot.sh'), join(harness, 'snapshot.sh'));
  chmodSync(executable, 0o755);
  mkdirSync(join(harness, 'checks'));
  cpSync(join(CHECKS, 'runners'), join(harness, 'checks', 'runners'));
  for (const [name, contents] of Object.entries(checks)) {
    const check = join(harness, 'checks', name);
    writeFileSync(check, contents);
    chmodSync(check, 0o755);
  }
  return executable;
}

function commandExists(command: string): boolean {
  return run('/bin/sh', ['-c', `command -v ${command}`]).status === 0;
}

function directCheck(repo: string, name: string, files: string, extra: NodeJS.ProcessEnv = {}): Result {
  return run(join(CHECKS, `${name}.sh`), [], {
    cwd: repo,
    env: testEnv({ GG_ROOT: repo, GG_INVOKE_DIR: repo, GG_BASE: '', GG_RANGE: '', GG_LOCAL_REF: '', GG_MODE: 'paths', GG_FILES: files, ...extra }),
  });
}

function snapshot(repo: string, directory = repo): string[] {
  const entries: string[] = [];
  for (const name of readdirSync(directory)) {
    if (name === '.git') continue;
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      for (const child of snapshot(repo, path)) entries.push(`${name}/${child}`);
    } else {
      entries.push(name);
    }
  }
  return entries.sort();
}

// A case-insensitive filesystem (default APFS) cannot hold two index paths that
// differ only in case. Tests that need that collision skip where it cannot occur.
function filesystemFoldsCase(): boolean {
  const probe = mkdtempSync(join(tmpdir(), 'gg-case-'));
  try {
    writeFileSync(join(probe, 'CASE'), '');
    return existsSync(join(probe, 'case'));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}
const FOLDS_CASE = filesystemFoldsCase();

// Commits `LOA.bin` and `loa.bin` with different bytes. Git can index both;
// a case-folding filesystem can hold only one of them.
function caseCollidingRepo(): string {
  const repo = newRepo();
  write(repo, 'a.x', 'base');
  write(repo, 'res/LOA.bin', 'upper');
  expect(git(repo, 'add', '-A').status).toBe(0);
  const lower = run('git', ['hash-object', '-w', '--stdin'], { cwd: repo, env: testEnv(), input: 'lower' }).stdout.trim();
  expect(git(repo, 'update-index', '--add', '--cacheinfo', `100644,${lower},res/loa.bin`).status).toBe(0);
  expect(git(repo, 'commit', '-q', '-m', 'colliding').status).toBe(0);
  expect(git(repo, 'ls-files', 'res').stdout).toBe('res/LOA.bin\nres/loa.bin\n');
  return repo;
}

afterEach(() => {
  for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true });
});
afterAll(() => rmSync(CACHE, { recursive: true, force: true }));

describe('advisory and repository safety contracts', () => {
  test('advisory review reports a finding but exits zero', () => {
    const repo = newRepo();
    write(repo, 'base.txt', 'base\n');
    commit(repo);
    write(repo, 'large.bin', Buffer.alloc(6 * 1024 * 1024));
    git(repo, 'add', 'large.bin');

    const result = gg(repo, ['large.bin']);

    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).toContain('large.bin');
    expect(result.stdout).toContain('large-files');
  });

  test('review leaves files, index, worktree, and local hooksPath unchanged', () => {
    const repo = newRepo();
    write(repo, 'clean.py', 'value = 1\n');
    commit(repo);
    const beforeFiles = snapshot(repo);
    const beforeHooks = git(repo, 'config', '--local', '--get', 'core.hooksPath').stdout;

    const result = gg(repo, ['clean.py']);

    expect(result.status, combined(result)).toBe(0);
    expect(snapshot(repo)).toEqual(beforeFiles);
    expect(git(repo, 'status', '--porcelain').stdout).toBe('');
    expect(git(repo, 'config', '--local', '--get', 'core.hooksPath').stdout).toBe(beforeHooks);
  });
});

describe('file-set and base selection', () => {
  test('explicit untracked paths reach checks from root and nested cwd without ignored files', () => {
    const repo = newRepo();
    write(repo, '.gitignore', 'ignored.tsx\nnode_modules/\n');
    commit(repo);
    write(repo, 'app/requests.test.tsx', 'export const request = 1;\n');
    write(repo, 'app/ignored.tsx', 'ignored\n');
    write(repo, 'app/node_modules/vendor.tsx', 'vendor\n');
    const cli = isolatedGg({
      'selected.sh': '#!/bin/bash\n# gg-globs: *.tsx\nprintf "%s\\n" "$GG_FILES"\n',
    });
    for (const cwd of [repo, join(repo, 'app')]) {
      const prefix = cwd === repo ? 'app/' : '';
      const result = run(cli, [`${prefix}requests.test.tsx`, `${prefix}ignored.tsx`, `${prefix}node_modules`], { cwd, env: testEnv() });
      expect(result.status, combined(result)).toBe(0);
      expect(result.stdout).toContain('app/requests.test.tsx');
      expect(result.stdout).not.toContain('ignored.tsx');
      expect(result.stdout).not.toContain('vendor.tsx');
    }
  });
  test.skipIf(!commandExists('uvx'))('staged, since, and path modes select different files', () => {
    const repo = newRepo();
    write(repo, 'since.py', 'value = 1\n');
    write(repo, 'path.py', 'value = 1\n');
    const base = commit(repo, 'base');
    write(repo, 'since.py', 'print(missing_since)\n');
    commit(repo, 'range change');
    write(repo, 'staged.py', 'print(missing_staged)\n');
    git(repo, 'add', 'staged.py');
    write(repo, 'path.py', 'print(missing_path)\n');

    const staged = gg(repo, ['--staged']);
    const since = gg(repo, ['--since', base]);
    const paths = gg(repo, ['path.py']);

    expect(staged.stdout).toContain('staged.py');
    expect(staged.stdout).not.toContain('missing_since');
    expect(since.stdout).toContain('since.py');
    expect(since.stdout).toContain('staged.py');
    expect(since.stdout).toContain('path.py');
    expect(paths.stdout).toContain('path.py');
    expect(paths.stdout).not.toContain('staged.py');
  });

  test('staged pathspecs are Git-scoped relative to the invocation directory', () => {
    const repo = newRepo();
    write(repo, 'base.txt', 'base\n');
    commit(repo);
    write(repo, 'apps/hoa/inside.txt', 'inside\n');
    write(repo, 'apps/other/outside.txt', 'outside\n');
    expect(git(repo, 'add', 'apps/hoa/inside.txt', 'apps/other/outside.txt').status).toBe(0);
    const capture = join(repo, 'captured-files');
    const executable = isolatedGg({
      'capture.sh': '#!/usr/bin/env bash\n# gg-globs: *\nprintf \'%s\' "$GG_FILES" >"$GG_CAPTURE"\n',
    });

    const scoped = run(executable, ['--staged', '--', '.'], {
      cwd: join(repo, 'apps/hoa'),
      env: testEnv({ GG_CAPTURE: capture }),
    });

    expect(scoped.status, combined(scoped)).toBe(0);
    expect(readFileSync(capture, 'utf8')).toBe('apps/hoa/inside.txt');

    const unfiltered = run(executable, ['--staged'], {
      cwd: repo,
      env: testEnv({ GG_CAPTURE: capture }),
    });

    expect(unfiltered.status, combined(unfiltered)).toBe(0);
    expect(readFileSync(capture, 'utf8')).toBe('apps/hoa/inside.txt\napps/other/outside.txt');
  });

  test('separator forms reject missing pathspecs and unseparated trailing arguments', () => {
    const repo = newRepo();
    const malformed = [
      { args: ['--staged', '--'], message: '--staged requires at least one pathspec after --' },
      { args: ['--staged', 'apps/hoa'], message: '--staged pathspecs must follow --' },
      { args: ['guard', 'pre-push', '--'], message: 'guard pre-push requires at least one pathspec after --' },
      { args: ['guard', 'pre-push', 'apps/hoa'], message: 'guard pre-push pathspecs must follow --' },
    ];

    for (const { args, message } of malformed) {
      const result = gg(repo, args);
      expect(result.status, combined(result)).toBe(2);
      expect(result.stderr).toContain(message);
    }
  });

  test('origin/HEAD symbolic ref wins base resolution', () => {
    const repo = newRepo();
    write(repo, 'one.txt', 'one\n');
    commit(repo, 'one');
    write(repo, 'two.txt', 'two\n');
    const second = commit(repo, 'two');
    expect(git(repo, 'update-ref', 'refs/remotes/origin/main', second).status).toBe(0);
    expect(git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main').status).toBe(0);
    write(repo, 'three.txt', 'three\n');
    commit(repo, 'three');

    const result = gg(repo);

    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).toContain('branch vs origin/main');
    expect(result.stdout).toContain('(1 file)');
  });

  test('HEAD~1 is fallback when no remote exists', () => {
    const repo = newRepo();
    write(repo, 'one.txt', 'one\n');
    commit(repo, 'one');
    write(repo, 'two.txt', 'two\n');
    commit(repo, 'two');

    const result = gg(repo);

    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).toContain('branch vs HEAD~1');
    expect(result.stdout).toContain('(1 file)');
  });

  test('single-commit repository with no base exits cleanly', () => {
    const repo = newRepo();
    write(repo, 'only.txt', 'only\n');
    commit(repo);

    const result = gg(repo);

    expect(result.status, combined(result)).toBe(1);
    expect(combined(result)).toContain('no base ref could be resolved');
  });
});

describe('dispatch and check protocol', () => {
  test('non-matching checks are not invoked and render no section', () => {
    const repo = newRepo();
    write(repo, 'README.txt', 'text only\n');
    commit(repo);

    const result = gg(repo, ['README.txt']);

    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).not.toContain('python-bugs');
    expect(result.stdout).not.toContain('dead-code');
    expect(result.stdout).not.toContain('complexity');
    expect(result.stdout).not.toContain('architecture');
    expect(result.stdout).not.toContain('\njs-health\n');
  });

  test('exit 2 is rendered as skipped with reason while other nonzero is error', () => {
    const repo = newRepo();
    write(repo, 'sample.x', 'x\n');
    commit(repo);
    const harness = mkdtempSync(join(tmpdir(), 'gg-protocol-'));
    repos.push(harness);
    cpSync(GG, join(harness, 'gg'));
    chmodSync(join(harness, 'gg'), 0o755);
    mkdirSync(join(harness, 'checks'));
    writeFileSync(join(harness, 'checks', 'a-skip.sh'), '#!/usr/bin/env bash\n# gg-globs: *.x\necho "runner intentionally absent"\nexit 2\n');
    writeFileSync(join(harness, 'checks', 'b-error.sh'), '#!/usr/bin/env bash\n# gg-globs: *.x\necho "analysis crashed"\nexit 7\n');

    const result = run(join(harness, 'gg'), ['sample.x'], { cwd: repo, env: testEnv() });

    expect(result.status, combined(result)).toBe(1);
    expect(result.stdout).toContain('a-skip\n  (skipped: runner intentionally absent)');
    expect(result.stdout).toContain('b-error\n  (error: analysis crashed)');
    expect(result.stdout).not.toContain('skipped: analysis crashed');
  });

  test('missing external runners degrade to explicit skips', () => {
    const repo = newRepo();
    write(repo, 'app.py', 'print(missing)\n');
    write(repo, 'app.ts', 'const x = 1;\n');
    commit(repo);
    const bin = mkdtempSync(join(tmpdir(), 'gg-path-'));
    repos.push(bin);
    for (const tool of ['git', 'bash', 'sed', 'sort', 'find', 'wc', 'tr', 'dirname', 'realpath', 'timeout', 'mktemp', 'cat', 'rm', 'tail']) {
      const source = run('/bin/sh', ['-c', `command -v ${tool}`]).stdout.trim();
      if (source) Bun.spawnSync(['ln', '-s', source, join(bin, tool)]);
    }

    const result = gg(repo, ['app.py', 'app.ts'], { env: testEnv({ PATH: bin, GG_TOOLS_DIR: join(repo, 'absent-tools') }) });

    expect(result.status, combined(result)).toBe(1);
    expect(result.stdout).toContain('run gg setup');
    expect(result.stdout).toContain('node is required');
    expect(result.stdout).toContain('gitleaks is not available');
    expect(result.stdout).not.toContain('(error:');
  });
});

describe('blocking guard and secrets regression coverage', () => {
  test.skipIf(!commandExists('gitleaks'))('pre-push parses the space-separated ref line and blocks a live secret', () => {
    const repo = newRepo();
    write(repo, 'safe.txt', 'safe\n');
    const base = commit(repo, 'safe');
    write(repo, 'secret.ts', `export const token = '${STRIPE_SECRET}';\n`);
    const head = commit(repo, 'secret');
    const line = `refs/heads/main ${head} refs/heads/main ${base}\n`;

    const result = gg(repo, ['guard', 'pre-push'], { input: line });

    expect(result.status, combined(result)).not.toBe(0);
    expect(result.stdout).toContain('secret.ts');
  });


  test.skipIf(!commandExists('gitleaks'))('secrets check finds a known leak and stays silent for a clean range', () => {
    const repo = newRepo();
    write(repo, 'base.txt', 'safe\n');
    const base = commit(repo, 'base');
    write(repo, 'secret.ts', `export const token = '${STRIPE_SECRET}';\n`);
    const leakHead = commit(repo, 'leak');

    const leak = directCheck(repo, 'secrets', 'secret.ts', { GG_BASE: base, GG_RANGE: `${base}..${leakHead}`, GG_MODE: 'range' });
    expect(leak.status, combined(leak)).toBe(0);
    expect(leak.stdout).toContain('secret.ts');

    write(repo, 'clean.ts', 'export const answer = 42;\n');
    const cleanHead = commit(repo, 'clean');
    const clean = directCheck(repo, 'secrets', 'clean.ts', { GG_BASE: leakHead, GG_RANGE: `${leakHead}..${cleanHead}`, GG_MODE: 'range' });
    expect(clean.status, combined(clean)).toBe(0);
    expect(clean.stdout).toBe('');
  });

  test.skipIf(!commandExists('gitleaks'))('offline partial-clone range preserves remote boundaries and deleted unpublished secrets', () => {
    const upstream = newRepo();
    write(upstream, 'published.ts', `export const token = '${STRIPE_SECRET}';\n`);
    const published = commit(upstream, 'published');
    expect(git(upstream, 'checkout', '-q', '-b', 'unrelated').status).toBe(0);
    write(upstream, 'unrelated.txt', 'blob outside the scan range\n');
    commit(upstream, 'unrelated');
    const missingBlob = git(upstream, 'rev-parse', 'HEAD:unrelated.txt').stdout.trim();
    expect(git(upstream, 'checkout', '-q', 'main').status).toBe(0);
    expect(git(upstream, 'config', 'uploadpack.allowFilter', 'true').status).toBe(0);

    const repo = newRepo();
    const partial = join(repo, 'partial');
    const clone = git(repo, 'clone', '-q', '--filter=blob:none', '--no-checkout', `file://${upstream}`, partial);
    expect(clone.status, combined(clone)).toBe(0);
    expect(git(partial, 'config', 'core.hooksPath', '/dev/null').status).toBe(0);
    expect(git(partial, 'checkout', '-q', 'main').status).toBe(0);
    expect(git(partial, 'rev-list', '--objects', '--all', '--missing=print').stdout).toContain(`?${missingBlob}`);
    // Published objects needed by the scan are local; unrelated promised blobs
    // stay unavailable. A transport clone would try to repack those blobs too.
    expect(git(partial, 'remote', 'set-url', 'origin', join(repo, 'offline.git')).status).toBe(0);
    write(partial, 'clean.txt', 'safe unpublished work\n');
    const cleanHead = commit(partial, 'clean');
    const clean = directCheck(partial, 'secrets', 'clean.txt', {
      GG_BASE: published, GG_RANGE: `${cleanHead} --not --remotes`, GG_MODE: 'range',
    });
    expect(clean.status, combined(clean)).toBe(0);
    expect(clean.stdout).toBe('');

    write(partial, 'unpublished.ts', `export const token = '${STRIPE_SECRET}';\n`);
    commit(partial, 'unpublished sentinel');
    rmSync(join(partial, 'unpublished.ts'));
    const head = commit(partial, 'delete unpublished sentinel');
    const leak = directCheck(partial, 'secrets', 'clean.txt', {
      GG_BASE: published, GG_RANGE: `${head} --not --remotes`, GG_MODE: 'range',
    });
    expect(leak.status, combined(leak)).toBe(0);
    expect(leak.stdout).toContain('unpublished.ts');
    expect(leak.stdout.split('\n').some((line) => line.startsWith('published.ts:'))).toBe(false);
    expect(leak.stdout).not.toContain(STRIPE_SECRET);
    expect(git(partial, 'rev-parse', 'refs/remotes/origin/main').stdout.trim()).toBe(published);
    expect(git(partial, 'rev-list', '--objects', '--all', '--missing=print').stdout).toContain(`?${missingBlob}`);
  });

  test.skipIf(!commandExists('gitleaks'))('partial-clone range hydrates a promised blob needed by the scan', () => {
    const upstream = newRepo();
    write(upstream, 'base.txt', 'published clean base\n');
    const published = commit(upstream, 'published');
    write(upstream, 'unpublished.ts', `export const token = '${STRIPE_SECRET}';\n`);
    const unpublished = commit(upstream, 'unpublished sentinel');
    expect(git(upstream, 'config', 'uploadpack.allowFilter', 'true').status).toBe(0);

    const repo = newRepo();
    const partial = join(repo, 'partial-needed');
    const clone = git(repo, 'clone', '-q', '--filter=blob:none', '--no-checkout', `file://${upstream}`, partial);
    expect(clone.status, combined(clone)).toBe(0);
    expect(git(partial, 'branch', 'topic', unpublished).status).toBe(0);
    expect(git(partial, 'update-ref', 'refs/remotes/origin/main', published).status).toBe(0);
    const missingBlob = git(upstream, 'rev-parse', `${unpublished}:unpublished.ts`).stdout.trim();
    expect(git(partial, 'rev-list', '--objects', 'topic', '--missing=print').stdout).toContain(`?${missingBlob}`);

    const leak = directCheck(partial, 'secrets', '', {
      GG_RANGE: `${unpublished} --not --remotes`,
      GG_MODE: 'range',
    });
    expect(leak.status, combined(leak)).toBe(0);
    expect(leak.stdout).toContain('unpublished.ts');
    expect(leak.stdout).not.toContain(STRIPE_SECRET);
  });

  test.skipIf(!commandExists('gitleaks'))('first push of a new branch is scanned, not skipped', () => {
    // Regression: a new branch sends an all-zero remote sha. The guard used to
    // fall back to a resolved base ref, and in a fresh repository no base
    // resolves at all - so the very first push of a repository skipped the
    // secret scan entirely and published the leak. The range for a new branch
    // is everything no remote already has, not a diff against some base.
    const repo = newRepo();
    write(repo, 'secret.ts', `export const token = '${STRIPE_SECRET}';\n`);
    const head = commit(repo, 'initial');
    const zeros = '0'.repeat(40);
    const line = `refs/heads/main ${head} refs/heads/main ${zeros}\n`;

    const result = gg(repo, ['guard', 'pre-push'], { input: line });

    expect(result.status, combined(result)).not.toBe(0);
    expect(result.stdout).toContain('secret.ts');
    expect(combined(result)).not.toContain('no base ref could be resolved');
  });

  test('a clean new branch still runs the guard rather than skipping it', () => {
    const repo = newRepo();
    write(repo, 'safe.txt', 'safe\n');
    const head = commit(repo, 'initial');
    const zeros = '0'.repeat(40);

    const result = gg(repo, ['guard', 'pre-push'], { input: `refs/heads/main ${head} refs/heads/main ${zeros}\n` });

    expect(result.status, combined(result)).toBe(0);
    // Proves the ref was actually examined. An early `continue` would also exit
    // 0, which is exactly how the original hole stayed invisible.
    expect(result.stdout).toContain('guard pre-push');
  });

  test.skipIf(!commandExists('gitleaks'))('merging an upstream branch forward does not scan upstream commits', () => {
    // Regression: the existing-branch range was `$remote_sha..$local_sha`, which is
    // everything the push adds to THAT branch. Merging origin/main forward therefore
    // dragged every upstream commit into the scan, and a finding in someone else's
    // already-merged file blocked the push. The only escape is --no-verify, which
    // disables the real secret check too - a guard that trains people to bypass it.
    const repo = newRepo();
    write(repo, 'safe.txt', 'safe\n');
    const root = commit(repo, 'initial');
    expect(git(repo, 'update-ref', 'refs/remotes/origin/main', root).status).toBe(0);

    // Upstream lands a commit carrying a secret, and it is already published.
    expect(git(repo, 'checkout', '-q', '-b', 'upstream').status).toBe(0);
    write(repo, 'theirs.ts', `export const token = '${STRIPE_SECRET}';\n`);
    const upstream = commit(repo, 'upstream secret');
    expect(git(repo, 'update-ref', 'refs/remotes/origin/main', upstream).status).toBe(0);

    // Our branch, pushed once, then merges upstream forward and adds its own clean
    // file. The own file matters: it keeps the scan non-empty, so the header proves
    // the ref was really examined while the upstream secret was excluded. A pure
    // merge with no own changes contributes no files at all and is skipped silently,
    // which would make this assertion vacuous.
    expect(git(repo, 'checkout', '-q', '-b', 'mine', root).status).toBe(0);
    write(repo, 'mine.txt', 'mine\n');
    const mineFirst = commit(repo, 'mine');
    expect(git(repo, 'update-ref', 'refs/remotes/origin/mine', mineFirst).status).toBe(0);
    expect(git(repo, 'merge', '--no-edit', 'upstream').status).toBe(0);
    write(repo, 'ours-clean.txt', 'no secrets here\n');
    const merged = commit(repo, 'mine after merge');

    const line = `refs/heads/mine ${merged} refs/heads/mine ${mineFirst}\n`;
    const result = gg(repo, ['guard', 'pre-push'], { input: line });

    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).not.toContain('theirs.ts');
    // Proves the ref was examined rather than skipped, which would also exit 0.
    expect(result.stdout).toContain('guard pre-push');
  });

  test.skipIf(!commandExists('gitleaks'))('a secret in our own commit still blocks after a forward merge', () => {
    // The counterpart: narrowing the range must not stop scanning what we wrote.
    const repo = newRepo();
    write(repo, 'safe.txt', 'safe\n');
    const root = commit(repo, 'initial');
    expect(git(repo, 'update-ref', 'refs/remotes/origin/main', root).status).toBe(0);
    expect(git(repo, 'checkout', '-q', '-b', 'upstream').status).toBe(0);
    write(repo, 'theirs.txt', 'upstream change\n');
    const upstream = commit(repo, 'upstream');
    expect(git(repo, 'update-ref', 'refs/remotes/origin/main', upstream).status).toBe(0);

    expect(git(repo, 'checkout', '-q', '-b', 'mine', root).status).toBe(0);
    write(repo, 'mine.txt', 'mine\n');
    const mineFirst = commit(repo, 'mine');
    expect(git(repo, 'update-ref', 'refs/remotes/origin/mine', mineFirst).status).toBe(0);
    expect(git(repo, 'merge', '--no-edit', 'upstream').status).toBe(0);
    write(repo, 'ours.ts', `export const token = '${STRIPE_SECRET}';\n`);
    const withSecret = commit(repo, 'our secret');

    const line = `refs/heads/mine ${withSecret} refs/heads/mine ${mineFirst}\n`;
    const result = gg(repo, ['guard', 'pre-push'], { input: line });

    expect(result.status, combined(result)).not.toBe(0);
    expect(result.stdout).toContain('ours.ts');
  });
});

  test('pre-push pathspecs scope exact check files while the old form stays unfiltered', () => {
    const repo = newRepo();
    write(repo, 'apps/hoa/inside.txt', 'base\n');
    write(repo, 'apps/other/outside.txt', 'base\n');
    const base = commit(repo, 'base');
    write(repo, 'apps/hoa/inside.txt', 'changed\n');
    write(repo, 'apps/other/outside.txt', 'changed\n');
    const head = commit(repo, 'mixed change');
    const capture = join(repo, 'captured-files');
    const executable = isolatedGg({
      'secrets.sh': [
        '#!/usr/bin/env bash',
        '# gg-globs: *',
        'printf \'%s\' "$GG_FILES" >"$GG_CAPTURE"',
        'case "$GG_FILES" in',
        '  *outside.txt*) printf \'outside path blocked\\n\' ;;',
        'esac',
        '',
      ].join('\n'),
    });
    const input = `refs/heads/main ${head} refs/heads/main ${base}\n`;

    const scoped = run(executable, ['guard', 'pre-push', '--', '.'], {
      cwd: join(repo, 'apps/hoa'),
      env: testEnv({ GG_CAPTURE: capture }),
      input,
    });

    expect(scoped.status, combined(scoped)).toBe(0);
    expect(readFileSync(capture, 'utf8')).toBe('apps/hoa/inside.txt');

    const unfiltered = run(executable, ['guard', 'pre-push'], {
      cwd: repo,
      env: testEnv({ GG_CAPTURE: capture }),
      input,
    });

    expect(unfiltered.status, combined(unfiltered)).toBe(1);
    expect(readFileSync(capture, 'utf8')).toBe('apps/hoa/inside.txt\napps/other/outside.txt');
  });

  test.skipIf(!commandExists('gitleaks'))('scoped guard ignores non-HOA secret history and blocks deleted HOA secret history', () => {
    const repo = newRepo();
    write(repo, 'apps/hoa/safe.txt', 'base\n');
    const base = commit(repo, 'base');
    write(repo, 'apps/hoa/safe.txt', 'changed\n');
    write(repo, 'apps/other/secret.ts', `export const token = '${STRIPE_SECRET}';\n`);
    commit(repo, 'outside secret');
    rmSync(join(repo, 'apps/other/secret.ts'));
    const outsideHead = commit(repo, 'delete outside secret');

    const outside = gg(repo, ['guard', 'pre-push', '--', 'apps/hoa'], {
      input: `refs/heads/main ${outsideHead} refs/heads/main ${base}\n`,
    });

    expect(outside.status, combined(outside)).toBe(0);
    expect(outside.stdout).toContain('guard pre-push');

    const hoaSecret = "apps/hoa/secrét [prod]'s.ts";
    write(repo, hoaSecret, `export const token = '${STRIPE_SECRET}';\n`);
    commit(repo, 'HOA secret');
    rmSync(join(repo, hoaSecret));
    const hoaHead = commit(repo, 'delete HOA secret');

    const hoa = gg(repo, ['guard', 'pre-push', '--', 'apps/hoa'], {
      input: `refs/heads/main ${hoaHead} refs/heads/main ${outsideHead}\n`,
    });

    expect(hoa.status, combined(hoa)).toBe(1);
    expect(hoa.stdout).toContain(hoaSecret);
  });

  test.skipIf(!commandExists('gitleaks'))('scoped guard blocks a secret in a file name Git would quote', () => {
    // Git C-quotes `"` and `\` in plain --name-only output; gitleaks reports the
    // real name, so a quoted scope entry silently filtered the finding out.
    const repo = newRepo();
    write(repo, 'apps/hoa/safe.txt', 'base\n');
    const base = commit(repo, 'base');
    expect(git(repo, 'update-ref', 'refs/remotes/origin/main', base).status).toBe(0);
    const quoted = 'apps/hoa/a"b\\c.ts';
    write(repo, quoted, `export const token = '${STRIPE_SECRET}';\n`);
    const head = commit(repo, 'HOA secret in a quoted name');

    const result = gg(repo, ['guard', 'pre-push', '--', 'apps/hoa'], {
      input: `refs/heads/main ${head} refs/heads/main ${base}\n`,
    });

    expect(result.status, combined(result)).toBe(1);
    expect(result.stdout).toContain(`${quoted}:1:`);
  });

  test.skipIf(!commandExists('gitleaks'))('scoped guard fails closed when a file name contains a newline', () => {
    const repo = newRepo();
    write(repo, 'apps/hoa/safe.txt', 'base\n');
    const base = commit(repo, 'base');
    expect(git(repo, 'update-ref', 'refs/remotes/origin/main', base).status).toBe(0);
    write(repo, 'apps/hoa/new\nline.ts', `export const token = '${STRIPE_SECRET}';\n`);
    const head = commit(repo, 'HOA secret in a newline name');

    const result = gg(repo, ['guard', 'pre-push', '--', 'apps/hoa'], {
      input: `refs/heads/main ${head} refs/heads/main ${base}\n`,
    });

    expect(result.status, combined(result)).toBe(1);
    expect(result.stderr).toContain('cannot review a file whose name contains a newline');
  });

  // A repository whose pre-push hook calls gg through the installed layout: a
  // bin/gg symlink that gg resolves back to its checkout. The clean base is
  // already pushed, so the remote's head proves whether a later push landed.
  function hookedRepo(guard: string): { repo: string; remote: string; base: string } {
    const prefix = mkdtempSync(join(tmpdir(), 'gg-prefix-'));
    repos.push(prefix);
    mkdirSync(join(prefix, 'bin'));
    symlinkSync(GG, join(prefix, 'bin', 'gg'));
    mkdirSync(join(prefix, 'hooks'));
    writeFileSync(join(prefix, 'hooks', 'pre-push'), `#!/bin/bash\nexec "${join(prefix, 'bin', 'gg')}" ${guard}\n`);
    chmodSync(join(prefix, 'hooks', 'pre-push'), 0o755);
    const remote = mkdtempSync(join(tmpdir(), 'gg-remote-'));
    repos.push(remote);
    expect(git(remote, 'init', '-q', '--bare').status).toBe(0);

    const repo = newRepo();
    expect(git(repo, 'config', 'core.hooksPath', join(prefix, 'hooks')).status).toBe(0);
    expect(git(repo, 'remote', 'add', 'origin', remote).status).toBe(0);
    write(repo, 'apps/hoa/safe.txt', 'base\n');
    const base = commit(repo, 'base');
    const clean = git(repo, 'push', '-q', 'origin', 'main');
    expect(clean.status, combined(clean)).toBe(0);
    expect(git(remote, 'rev-parse', 'refs/heads/main').stdout.trim()).toBe(base);
    return { repo, remote, base };
  }

  test.skipIf(!commandExists('gitleaks'))('Django migration dependency tuples pass the secrets check and a real pre-push hook', () => {
    const { repo, remote } = hookedRepo('guard pre-push');
    const name = ['0784', 'dues', 'verification', 'decision'].join('_');
    const files = ['apps/hoa/api/migrations/0785_next.py', 'migrations/0785_next.py'];
    const tuples = `    ('api', '${name}'),\n\t("api", "${name}") \t\n`;
    for (const path of files) write(repo, path, tuples);

    const checked = directCheck(repo, 'secrets', files.join('\n'));
    expect(checked.status, combined(checked)).toBe(0);
    expect(checked.stdout).toBe('');
    const head = commit(repo, 'Django dependencies');
    const pushed = git(repo, 'push', 'origin', 'main');
    expect(pushed.status, combined(pushed)).toBe(0);
    expect(git(remote, 'rev-parse', 'refs/heads/main').stdout.trim()).toBe(head);
  });

  test.skipIf(!commandExists('gitleaks')).each([
    'apps/hoa/api/dependencies.py',
    'apps/hoa/api/notmigrations/0785_next.py',
    'apps/hoa/api/migrations/0785_next.txt',
    'apps/hoa/api/migrations/0785_next.py.txt',
  ])('Django migration dependency tuple stays flagged at non-migration path %s', (path) => {
    const repo = newRepo();
    const name = ['0784', 'dues', 'verification', 'decision'].join('_');
    write(repo, path, `    ('api', '${name}'),\n`);

    const checked = directCheck(repo, 'secrets', path);
    expect(checked.status, combined(checked)).toBe(0);
    expect(checked.stdout).toContain(`${path}:1: generic-api-key`);
  });

  test.skipIf(!commandExists('gitleaks')).each([
    'assignment',
    'appended comment',
    'prepended assignment',
  ])('Django migrations retain generic-api-key detection for %s', (kind) => {
    const repo = newRepo();
    const path = 'apps/hoa/api/migrations/0785_next.py';
    const key = ['w7Kp2', 'Nz9Qx', '4Vr6B', 's8Tj3', 'Yh5Mf', 'Ua1Lc'].join('');
    const name = ['0784', 'dues', 'verification', 'decision'].join('_');
    const tuple = `    ('api', '${name}'),`;
    const line = kind === 'assignment' ? `API_KEY = "${key}"`
      : kind === 'appended comment' ? `${tuple} # api_key=${key}`
      : `api_key="${key}"; ${tuple}`;
    write(repo, path, `${line}\n`);

    const checked = directCheck(repo, 'secrets', path);
    expect(checked.status, combined(checked)).toBe(0);
    expect(checked.stdout).toContain(`${path}:1: generic-api-key`);
  });

  test.skipIf(!commandExists('gitleaks'))('Django migrations still block a real pre-push hook on an API key', () => {
    const { repo, remote, base } = hookedRepo('guard pre-push');
    const path = 'apps/hoa/api/migrations/0785_next.py';
    const key = ['w7Kp2', 'Nz9Qx', '4Vr6B', 's8Tj3', 'Yh5Mf', 'Ua1Lc'].join('');
    write(repo, path, `API_KEY = "${key}"\n`);
    commit(repo, 'API key in migration');

    const blocked = git(repo, 'push', 'origin', 'main');
    expect(blocked.status, combined(blocked)).not.toBe(0);
    expect(combined(blocked)).toContain(`${path}:1: generic-api-key`);
    expect(git(remote, 'rev-parse', 'refs/heads/main').stdout.trim()).toBe(base);
  });

  test.skipIf(!commandExists('gitleaks'))('a real git push through an installed-layout hook blocks a quoted-name secret', () => {
    const { repo, remote, base } = hookedRepo('guard pre-push -- apps/hoa');
    const quoted = 'apps/hoa/a"b\\c.ts';
    write(repo, quoted, `export const token = '${STRIPE_SECRET}';\n`);
    commit(repo, 'HOA secret in a quoted name');
    const blocked = git(repo, 'push', 'origin', 'main');

    expect(blocked.status, combined(blocked)).not.toBe(0);
    expect(combined(blocked)).toContain(`${quoted}:1:`);
    expect(git(remote, 'rev-parse', 'refs/heads/main').stdout.trim()).toBe(base);
  });

  test('a real git push refuses a file named only by newlines instead of skipping the guard', () => {
    // Splitting NUL-separated names on newlines left nothing selected, and an
    // empty selection skips both publication checks.
    const { repo, remote, base } = hookedRepo('guard pre-push');
    write(repo, '\n', `export const token = '${STRIPE_SECRET}';\n`);
    commit(repo, 'secret in a file named by a newline');
    const blocked = git(repo, 'push', 'origin', 'main');

    expect(blocked.status, combined(blocked)).not.toBe(0);
    expect(combined(blocked)).toContain('cannot review a file whose name contains a newline');
    expect(git(remote, 'rev-parse', 'refs/heads/main').stdout.trim()).toBe(base);
  });

  test.skipIf(!commandExists('gitleaks'))('a real scoped git push blocks a secret written over a symlink', () => {
    // A symlink replaced by a regular file is a type change (T), which an
    // ACMR selection left outside the scoped findings filter.
    const { repo, remote } = hookedRepo('guard pre-push -- apps/hoa');
    symlinkSync('safe.txt', join(repo, 'apps/hoa/config.ts'));
    const linked = commit(repo, 'HOA symlink');
    expect(git(repo, 'push', '-q', 'origin', 'main').status).toBe(0);
    rmSync(join(repo, 'apps/hoa/config.ts'));
    write(repo, 'apps/hoa/config.ts', `export const token = '${STRIPE_SECRET}';\n`);
    commit(repo, 'secret over the symlink');
    const blocked = git(repo, 'push', 'origin', 'main');

    expect(blocked.status, combined(blocked)).not.toBe(0);
    expect(combined(blocked)).toContain('apps/hoa/config.ts:1:');
    expect(git(remote, 'rev-parse', 'refs/heads/main').stdout.trim()).toBe(linked);
  });

  test.skipIf(!commandExists('gitleaks'))('scoped guard does not rescan unchanged HOA secrets from the remote boundary', () => {
    const repo = newRepo();
    write(repo, 'apps/hoa/published-secret.ts', `export const token = '${STRIPE_SECRET}';\n`);
    const base = commit(repo, 'published secret');
    expect(git(repo, 'update-ref', 'refs/remotes/origin/main', base).status).toBe(0);
    write(
      repo,
      'apps/hoa/published-secret.ts',
      `export const token = '${STRIPE_SECRET}';\nexport const safeChange = true;\n`,
    );
    write(repo, 'apps/hoa/safe.txt', 'new safe work\n');
    const head = commit(repo, 'safe HOA change');

    const result = gg(repo, ['guard', 'pre-push', '--', 'apps/hoa'], {
      input: `refs/heads/main ${head} refs/heads/main ${base}\n`,
    });

    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).toContain('guard pre-push');
    expect(result.stdout).not.toContain('published-secret.ts');
  });

  test.skipIf(!commandExists('gitleaks'))('unrelated annotated tags do not abort a clean scoped guard', () => {
    const repo = newRepo();
    write(repo, 'docs/unrelated.txt', 'tagged elsewhere\n');
    const base = commit(repo, 'unrelated base');
    expect(git(repo, 'tag', '-a', 'unrelated', '-m', 'unrelated tag', base).status).toBe(0);
    expect(git(repo, 'update-ref', 'refs/remotes/origin/main', base).status).toBe(0);
    write(repo, 'apps/hoa/safe.txt', 'safe\n');
    const head = commit(repo, 'safe HOA change');
    const refsBefore = git(repo, 'show-ref').stdout;
    const indexBefore = readFileSync(join(repo, '.git/index'));

    const result = gg(repo, ['guard', 'pre-push', '--', 'apps/hoa'], {
      input: `refs/heads/main ${head} refs/heads/main ${base}\n`,
      env: testEnv({ GIT_DIR: join(repo, '.git'), GIT_WORK_TREE: repo, GIT_INDEX_FILE: join(repo, '.git/index') }),
    });

    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).toContain('guard pre-push');
    expect(git(repo, 'show-ref').stdout).toBe(refsBefore);
    expect(readFileSync(join(repo, '.git/index'))).toEqual(indexBefore);
  });

  test.skipIf(!commandExists('gitleaks'))('pushing an annotated tag scans the selected history it publishes', () => {
    const repo = newRepo();
    write(repo, 'apps/hoa/safe.txt', 'base\n');
    const base = commit(repo, 'base');
    expect(git(repo, 'update-ref', 'refs/remotes/origin/main', base).status).toBe(0);
    write(repo, 'apps/hoa/tagged-secret.ts', `export const token = '${STRIPE_SECRET}';\n`);
    commit(repo, 'tagged secret');
    expect(git(repo, 'commit', '--allow-empty', '-q', '-m', 'tag wrapper').status).toBe(0);
    expect(git(repo, 'tag', '-a', 'release', '-m', 'release').status).toBe(0);
    const tag = git(repo, 'rev-parse', 'refs/tags/release').stdout.trim();
    const zeros = '0'.repeat(40);

    const result = gg(repo, ['guard', 'pre-push', '--', 'apps/hoa'], {
      input: `refs/tags/release ${tag} refs/tags/release ${zeros}\n`,
    });

    expect(result.status, combined(result)).toBe(1);
    expect(result.stdout).toContain('apps/hoa/tagged-secret.ts');
  });

  test.skipIf(!commandExists('gitleaks'))('scoped guard scans deleted HOA secret history pushed from HEAD', () => {
    const repo = newRepo();
    write(repo, 'apps/hoa/safe.txt', 'base\n');
    const base = commit(repo, 'base');
    write(repo, 'apps/hoa/secret.ts', `export const token = '${STRIPE_SECRET}';\n`);
    commit(repo, 'HOA secret');
    rmSync(join(repo, 'apps/hoa/secret.ts'));
    const head = commit(repo, 'delete HOA secret');

    const result = gg(repo, ['guard', 'pre-push', '--', 'apps/hoa'], {
      input: `HEAD ${head} refs/heads/feature ${base}\n`,
    });

    expect(result.status, combined(result)).toBe(1);
    expect(result.stdout).toContain('apps/hoa/secret.ts');
  });

  test.skipIf(!commandExists('gitleaks'))('scoped guard scans the object Git supplied, not where the local ref points now', () => {
    const repo = newRepo();
    write(repo, 'apps/hoa/safe.txt', 'base\n');
    const base = commit(repo, 'base');
    write(repo, 'apps/hoa/secret.ts', `export const token = '${STRIPE_SECRET}';\n`);
    commit(repo, 'unpushed HOA secret');

    const result = gg(repo, ['guard', 'pre-push', '--', 'apps/hoa'], {
      input: `HEAD ${base} refs/heads/feature ${'0'.repeat(40)}\n`,
    });

    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).toContain('guard pre-push');
    expect(result.stdout).not.toContain('secret.ts');
  });

  test.skipIf(!commandExists('gitleaks'))('scoped guard scans raw object names and expressions pushed as local refs', () => {
    const repo = newRepo();
    write(repo, 'apps/hoa/safe.txt', 'base\n');
    const base = commit(repo, 'base');
    expect(git(repo, 'update-ref', 'refs/remotes/origin/main', base).status).toBe(0);
    write(repo, 'apps/hoa/secret.ts', `export const token = '${STRIPE_SECRET}';\n`);
    const head = commit(repo, 'HOA secret');

    // `git push origin <sha>:refs/heads/feature` names the source exactly as typed.
    for (const localRef of [head, 'HEAD~0']) {
      const result = gg(repo, ['guard', 'pre-push', '--', 'apps/hoa'], {
        input: `${localRef} ${head} refs/heads/feature ${'0'.repeat(40)}\n`,
      });

      expect(result.status, combined(result)).toBe(1);
      expect(result.stdout).toContain('apps/hoa/secret.ts:1:');
      expect(result.stdout).not.toContain('(error:');
    }
  });

  test.skipIf(!commandExists('gitleaks'))('offline partial clone scopes a push without fetching history outside the range', () => {
    // Exporting a changed file's whole history needed every historical blob of
    // it: a partial clone fetched each one, or failed offline, before scanning
    // a one-commit push.
    const upstream = newRepo();
    write(upstream, 'apps/hoa/config.ts', 'export const version = 1;\n');
    commit(upstream, 'old HOA history');
    write(upstream, 'apps/hoa/config.ts', 'export const version = 2;\n');
    const published = commit(upstream, 'published HOA head');
    const oldBlob = git(upstream, 'rev-parse', `${published}~1:apps/hoa/config.ts`).stdout.trim();
    expect(git(upstream, 'config', 'uploadpack.allowFilter', 'true').status).toBe(0);

    const repo = newRepo();
    const partial = join(repo, 'partial');
    const clone = git(repo, 'clone', '-q', '--filter=blob:none', `file://${upstream}`, partial);
    expect(clone.status, combined(clone)).toBe(0);
    expect(git(partial, 'config', 'core.hooksPath', '/dev/null').status).toBe(0);
    expect(git(partial, 'remote', 'set-url', 'origin', join(repo, 'offline.git')).status).toBe(0);
    expect(git(partial, 'rev-list', '--objects', '--all', '--missing=print').stdout).toContain(`?${oldBlob}`);
    write(partial, 'apps/hoa/config.ts', `export const version = 2;\nexport const token = '${STRIPE_SECRET}';\n`);
    const head = commit(partial, 'HOA secret');

    const result = gg(partial, ['guard', 'pre-push', '--', 'apps/hoa'], {
      input: `refs/heads/main ${head} refs/heads/main ${published}\n`,
    });

    expect(result.status, combined(result)).toBe(1);
    expect(result.stdout).toContain('apps/hoa/config.ts:2:');
    expect(result.stdout).not.toContain('(error:');
  });

  test('scoped guard ignores non-HOA large-file history and blocks deleted HOA large-file history', () => {
    const repo = newRepo();
    write(repo, 'apps/hoa/safe.txt', 'base\n');
    const base = commit(repo, 'base');
    write(repo, 'apps/hoa/safe.txt', 'changed\n');
    write(repo, 'apps/other/large.bin', Buffer.alloc(6 * 1024 * 1024));
    commit(repo, 'outside large file');
    rmSync(join(repo, 'apps/other/large.bin'));
    const outsideHead = commit(repo, 'delete outside large file');

    const outside = gg(repo, ['guard', 'pre-push', '--', 'apps/hoa'], {
      input: `refs/heads/main ${outsideHead} refs/heads/main ${base}\n`,
    });

    expect(outside.status, combined(outside)).toBe(0);
    expect(outside.stdout).toContain('guard pre-push');

    write(repo, 'apps/hoa/large.bin', Buffer.alloc(6 * 1024 * 1024));
    commit(repo, 'HOA large file');
    rmSync(join(repo, 'apps/hoa/large.bin'));
    const hoaHead = commit(repo, 'delete HOA large file');

    const hoa = gg(repo, ['guard', 'pre-push', '--', 'apps/hoa'], {
      input: `refs/heads/main ${hoaHead} refs/heads/main ${outsideHead}\n`,
    });

    expect(hoa.status, combined(hoa)).toBe(1);
    expect(hoa.stdout).toContain('apps/hoa/large.bin');
  });

describe('Python check regressions', () => {
  test.skipIf(!commandExists('uvx'))('python-bugs reports F821 but accepts Sphinx injected tags', () => {
    const repo = newRepo();
    write(repo, 'broken.py', 'print(undefined_name)\n');
    write(repo, 'conf.py', "if tags.has('docs'):\n    project = 'docs'\n");

    const broken = directCheck(repo, 'python-bugs', 'broken.py');
    const sphinx = directCheck(repo, 'python-bugs', 'conf.py');

    expect(broken.status, combined(broken)).toBe(0);
    expect(broken.stdout).toContain('F821');
    expect(broken.stdout).toContain('broken.py');
    expect(sphinx.status, combined(sphinx)).toBe(0);
    expect(sphinx.stdout).toBe('');
  });

  test.skipIf(!commandExists('uvx'))('dead-code handles two changed Python paths and reports a real unused function', () => {
    const repo = newRepo();
    write(repo, 'unused.py', 'def genuinely_unused():\n    return 1\n');
    write(repo, 'used.py', 'def used():\n    return 2\n\nprint(used())\n');
    git(repo, 'add', '-A');

    const result = directCheck(repo, 'dead-code', 'unused.py\nused.py');

    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).toContain('unused.py');
    expect(result.stdout).toContain('genuinely_unused');
    expect(result.stderr).not.toContain('newline in string');
  });

  test('dead-code reuses module analysis without freezing whole-program references or filenames', () => {
    const repo = newRepo();
    const support = mkdtempSync(join(tmpdir(), 'gg-vulture-cache-test-'));
    repos.push(support);
    const trace = join(support, 'scans');
    const cache = join(support, 'cache');
    write(support, 'sitecustomize.py', `import os
from pathlib import Path
from vulture.core import Vulture
original_scan = Vulture.scan
def traced_scan(self, code, filename=""):
    with open(os.environ["GG_TEST_SCAN_LOG"], "a") as log:
        log.write(Path(filename).name + "\\n")
    return original_scan(self, code, filename)
Vulture.scan = traced_scan
`);
    const env = { PYTHONPATH: support, GG_TEST_SCAN_LOG: trace, XDG_CACHE_HOME: cache };
    const check = (root = repo, extra = {}) => {
      writeFileSync(trace, '');
      const result = directCheck(root, 'dead-code', 'selected.py', { ...env, ...extra });
      expect(result.status, combined(result)).toBe(0);
      return { ...result, scans: readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).sort() };
    };
    const selected = 'def cross_file_live():\n    return 1\n\ndef selected_unused():\n    return 2\n';
    const caller = 'from selected import cross_file_live\nprint(cross_file_live())\n';
    write(repo, 'selected.py', selected);
    write(repo, 'caller.py', caller);
    const cold = check();
    expect(cold.stdout).toContain('selected_unused');
    expect(cold.stdout).not.toContain('cross_file_live');
    expect(cold.scans).toEqual(['caller.py', 'selected.py']);
    const warm = check();
    expect(warm.stdout).toBe(cold.stdout);
    expect(warm.scans).toEqual([]);

    // Neither size nor mtime can stand in for the current caller's bytes.
    const previous = statSync(join(repo, 'caller.py'));
    write(repo, 'caller.py', `${'#'.repeat(Buffer.byteLength(caller) - 1)}\n`);
    utimesSync(join(repo, 'caller.py'), previous.atime, previous.mtime);
    const changed = check();
    expect(changed.stdout).toContain('cross_file_live');
    expect(changed.scans).toEqual(['caller.py']);
    write(repo, 'added.py', caller);
    const added = check();
    expect(added.stdout).not.toContain('cross_file_live');
    expect(added.scans).toEqual(['added.py']);
    rmSync(join(repo, 'added.py'));
    const removed = check();
    expect(removed.stdout).toContain('cross_file_live');
    expect(removed.scans).toEqual([]);

    // Identical indexed content in another checkout must report its own paths.
    const other = newRepo();
    write(other, 'selected.py', selected);
    write(other, 'caller.py', caller);
    const reused = check(other);
    expect(reused.scans).toEqual([]);
    expect(reused.stdout).toBe(cold.stdout);
    write(other, 'pyproject.toml', '[tool.vulture]\nignore_names = ["selected_unused"]\n');
    const configured = check(other);
    expect(configured.stdout).toBe('');
    expect(configured.scans).toEqual(['caller.py', 'selected.py']);
    write(other, 'pyproject.toml', '[tool.vulture]\nmin_confidence = 100\n');
    const confidence = check(other);
    expect(confidence.stdout).toBe('');
    expect(confidence.scans).toEqual([]);
    write(other, 'pyproject.toml', '[tool.vulture]\nexclude = ["caller.py"]\n');
    const excluded = check(other);
    expect(excluded.stdout).toContain('cross_file_live');
    expect(excluded.stdout).toContain('selected_unused');
    expect(excluded.scans).toEqual([]);
    const context = newRepo();
    const testLike = 'def test_context_sensitive():\n    return 1\n';
    write(context, 'selected.py', testLike);
    expect(check(context).stdout).toContain('test_context_sensitive');
    const nested = join(context, 'tests', 'checkout');
    write(nested, 'selected.py', testLike);
    expect(git(nested, 'init', '-q').status).toBe(0);
    const testContext = check(nested);
    expect(testContext.stdout).toBe('');
    expect(testContext.scans).toEqual(['selected.py']);

    write(repo, 'broken.py', 'def broken(:\n');
    for (let i = 0; i < 2; i++) {
      const invalid = directCheck(repo, 'dead-code', 'selected.py', env);
      expect(invalid.status).toBe(3);
      expect(invalid.stderr).toContain('invalid syntax');
      expect(invalid.stdout).toContain('cross_file_live');
    }
    rmSync(join(repo, 'broken.py'));
    writeFileSync(join(cache, 'gg', 'vulture.noindex', 'analysis.sqlite3'), 'invalid database');
    const corrupt = check();
    expect(corrupt.stdout).toBe(removed.stdout);
    expect(corrupt.scans).toEqual(['caller.py', 'selected.py']);
    const unwritable = check(repo, { XDG_CACHE_HOME: trace });
    expect(unwritable.stdout).toBe(removed.stdout);
    expect(unwritable.scans).toEqual(['caller.py', 'selected.py']);
  }, 15000);

  test('dead-code exceeds ARG_MAX while retaining whole-program references and selected-only findings', () => {
    const repo = newRepo();
    const argMax = Number(run('getconf', ['ARG_MAX']).stdout.trim());
    expect(argMax).toBeGreaterThan(0);
    write(repo, 'selected.py', 'def cross_file_live():\n    return 1\n\ndef selected_unused():\n    return 2\n');
    write(repo, 'caller.py', 'from selected import cross_file_live\nprint(cross_file_live())\ndef unrelated_unused():\n    return 3\n');
    write(repo, '.gitignore', 'ignored/\n');
    write(repo, 'ignored/use.py', 'selected_unused()\n');
    write(repo, 'node_modules/use.py', 'selected_unused()\n');
    const directory = 'p'.repeat(200);
    let pathBytes = 0;
    for (let i = 0; pathBytes <= argMax; i++) {
      const path = `${directory}/${String(i).padStart(6, '0')}_${'f'.repeat(180)}.py`;
      write(repo, path, '# padding\n');
      pathBytes += Buffer.byteLength(path) + 1;
    }
    const result = directCheck(repo, 'dead-code', 'selected.py');
    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).toContain('selected_unused');
    expect(result.stdout).not.toContain('cross_file_live');
    expect(result.stdout).not.toContain('unrelated_unused');
    expect(result.stderr).not.toContain('Argument list too long');
  }, 30000);

  test('dead-code sees the whole program in a sparse checkout', () => {
    const repo = newRepo();
    write(repo, 'apps/a/selected.py', 'def called_from_b():\n    return 1\n\ndef called_from_template():\n    return 2\n\ndef unused():\n    return 3\n');
    write(repo, 'apps/b/caller.py', Buffer.from('# coding: latin-1\nfrom selected import called_from_b\nprint(called_from_b(), "\xe9")\ndef unrelated_unused():\n    return 4\n', 'latin1'));
    write(repo, 'apps/b/cookiecutter.json', '{"project":"fixture"}\n');
    write(repo, 'apps/b/{{ project }}/module.py', 'from {{ module }} import app\n');
    symlinkSync('../b/caller.py', join(repo, 'apps/b/link.py'));
    commit(repo);
    const full = directCheck(repo, 'dead-code', 'apps/a/selected.py');
    expect(full.status, combined(full)).toBe(0);
    expect(full.stdout).toContain("unused function 'unused'");
    expect(full.stdout).toContain('called_from_template');
    expect(full.stdout).not.toContain('called_from_b');

    expect(git(repo, 'sparse-checkout', 'set', 'apps/a').status).toBe(0);
    expect(existsSync(join(repo, 'apps/b'))).toBe(false);
    const sparse = directCheck(repo, 'dead-code', 'apps/a/selected.py');
    expect(sparse.status, combined(sparse)).toBe(0);
    expect(sparse.stdout).toBe(full.stdout);
    expect(existsSync(join(repo, 'apps/b'))).toBe(false);

    // Broken code outside the checkout still makes the analysis incomplete.
    expect(git(repo, 'sparse-checkout', 'disable').status).toBe(0);
    write(repo, 'apps/b/broken.py', 'def broken(:\n');
    commit(repo, 'broken');
    expect(git(repo, 'sparse-checkout', 'set', 'apps/a').status).toBe(0);
    const broken = directCheck(repo, 'dead-code', 'apps/a/selected.py');
    expect(broken.status).toBe(3);
    expect(broken.stderr).toContain('apps/b/broken.py');
  }, 15000);

  test('dead-code never downloads files a sparse partial clone left out', () => {
    const upstream = newRepo();
    write(upstream, 'apps/a/selected.py', 'def unused():\n    return 1\n');
    write(upstream, 'apps/b/caller.py', 'print(2)\n');
    commit(upstream);
    expect(git(upstream, 'config', 'uploadpack.allowFilter', 'true').status).toBe(0);
    const missingBlob = git(upstream, 'rev-parse', 'HEAD:apps/b/caller.py').stdout.trim();
    const partial = join(upstream, 'partial');
    const clone = git(upstream, 'clone', '-q', '--filter=blob:none', '--sparse', `file://${upstream}`, partial);
    expect(clone.status, combined(clone)).toBe(0);
    expect(git(partial, 'sparse-checkout', 'set', 'apps/a').status).toBe(0);
    const missing = () => git(partial, 'rev-list', '--objects', '--all', '--missing=print').stdout;
    expect(missing()).toContain(`?${missingBlob}`);

    const result = directCheck(partial, 'dead-code', 'apps/a/selected.py');
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('apps/b/caller.py is not checked out and its content is not in this clone');
    expect(missing()).toContain(`?${missingBlob}`);
  });

  test('dead-code ignores a tracked file deleted from the working tree', () => {
    const repo = newRepo();
    write(repo, 'selected.py', 'def once_live():\n    return 1\n');
    write(repo, 'caller.py', 'from selected import once_live\nprint(once_live())\n');
    commit(repo);
    rmSync(join(repo, 'caller.py'));
    const result = directCheck(repo, 'dead-code', 'selected.py');
    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).toContain('once_live');
  });

  test('dead-code preserves invalid-input failure when other files contain findings', () => {
    const repo = newRepo();
    write(repo, 'ordinary/{{ typo }}/invalid.py', 'from {{ module }} import value\n');
    write(repo, 'unused.py', 'def also_unused():\n    return 1\n');
    write(repo, 'unrelated.py', 'def unrelated_unused():\n    return 2\n');
    const result = directCheck(repo, 'dead-code', 'unused.py');
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('invalid syntax');
    expect(result.stderr).toContain('ordinary/{{ typo }}/invalid.py');
    expect(result.stdout).toContain('also_unused');
    expect(result.stdout).not.toContain('unrelated_unused');
  });

  test('dead-code analyzes valid type comments and Python around declared cell magics', () => {
    const repo = newRepo();
    write(repo, 'typed.py', 'from typing import TypedDict\nclass Action(TypedDict):\n    # type: Actions\n    type: str\ndef live_from_typed():\n    return 1\ndef live_from_hex():\n    return 2\ndef typed_unused():\n    return 3\n');
    write(repo, 'caller.py', 'from typed import live_from_typed\nprint(live_from_typed())\n');
    write(repo, 'cookiecutter/cookiecutter.json', '{"project":"fixture"}\n');
    write(repo, 'cookiecutter/{{ project }}/module.py', 'from {{ module }} import app\n');
    write(repo, 'hex-cell.py', '# Hex Python cell template\n!uv pip install package\nfrom typed import live_from_hex\nprint(live_from_hex())\n');
    const result = directCheck(repo, 'dead-code', 'typed.py');
    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).toContain('typed_unused');
    expect(result.stdout).not.toContain('live_from_typed');
    expect(result.stdout).not.toContain('live_from_hex');
    expect(result.stderr).not.toContain('invalid syntax');
    expect(result.stderr).not.toContain('expected an indented block');
  });

  test('dead-code is not applicable when repository Python paths are only declared templates', () => {
    const repo = newRepo();
    write(repo, 'cookiecutter/cookiecutter.json', '{"project":"fixture"}\n');
    write(repo, 'cookiecutter/{{ project }}/module.py', 'from {{ module }} import app\n');
    const result = directCheck(repo, 'dead-code', 'cookiecutter/{{ project }}/module.py');
    expect(result.status, combined(result)).toBe(4);
  });

  test.skipIf(!commandExists('uvx'))('complexity ignores new functions but reports increased existing complexity', () => {
    const repo = newRepo();
    write(repo, 'existing.py', 'def classify(x):\n    return x\n');
    const base = commit(repo, 'base');
    write(repo, 'new_complex.py', 'def fresh(a, b, c):\n    if a:\n        if b:\n            if c:\n                return 1\n    return 0\n');
    write(repo, 'existing.py', `def classify(x):\n${Array.from({ length: 12 }, (_, i) => `    ${i === 0 ? 'if' : 'elif'} x == ${i}:\n        return ${i}\n`).join('')}    return -1\n`);

    const result = directCheck(repo, 'complexity', 'new_complex.py\nexisting.py', { GG_BASE: base, GG_MODE: 'branch' });

    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).toContain('existing.py');
    expect(result.stdout).toContain('classify');
    expect(result.stdout).not.toContain('new_complex.py');
    expect(result.stdout).not.toContain('fresh');
  });

  test.skipIf(!commandExists('uvx'))('architecture skips without contracts and creates no configuration', () => {
    const repo = newRepo();
    write(repo, 'app.py', 'value = 1\n');
    const before = snapshot(repo);

    const result = directCheck(repo, 'architecture', 'app.py');

    expect(result.status, combined(result)).toBe(4);
    expect(result.stdout).toContain('contract');
    expect(snapshot(repo)).toEqual(before);
    expect(existsSync(join(repo, '.importlinter'))).toBe(false);
  });
});

describe('metadata visible through supported behavior', () => {
  test('all shipped checks are dispatchable and gg reports a version', () => {
    const missing = readdirSync(CHECKS)
      .filter((name) => name.endsWith('.sh'))
      .filter((name) => !/^# gg-globs:/m.test(readFileSync(join(CHECKS, name), 'utf8')));
    const version = gg(ROOT, ['--version']);

    expect(missing).toEqual([]);
    expect(version.status, combined(version)).toBe(0);
    expect(version.stdout).toMatch(/^gg \d+\.\d+\.\d+ \([a-f0-9]+\)\n$/);
  });
});

describe('interpreter portability', () => {
  // Regression: CI caught what local testing could not. Every script parsed
  // under Homebrew bash 5 while `mapfile` and an empty `case` arm made three
  // checks unparseable under the bash 3.2 that macOS ships and always will.
  // A stock Mac is the oldest interpreter a user can land on, so it is the one
  // the suite must assert against.
  const SYSTEM_BASH = '/bin/bash';

  test.skipIf(!existsSync(SYSTEM_BASH))('every shipped script parses under the system bash', () => {
    const scripts = [
      join(ROOT, 'gg'),
      join(ROOT, 'install.sh'),
      ...readdirSync(CHECKS).filter((f) => f.endsWith('.sh')).map((f) => join(CHECKS, f)),
    ];

    for (const script of scripts) {
      const result = run(SYSTEM_BASH, ['-n', script]);
      expect(result.status, `${script}: ${combined(result)}`).toBe(0);
    }
  });

  // Parsing is not enough. `mapfile` is a bash 4 BUILTIN, so a script using it
  // parses cleanly under 3.2 and fails only when the line executes. This test
  // therefore drives real findings out of the Python checks under /bin/bash;
  // asserting on the finding text is what forces the mapfile lines to run.
  test.skipIf(!existsSync(SYSTEM_BASH) || !commandExists('uvx'))('Python checks produce findings under the system bash', () => {
    const repo = newRepo();
    write(repo, 'app.py', 'def handler(event):\n    return event\n');
    write(repo, 'util.py', 'def helper(x):\n    return x\n');
    commit(repo, 'base');
    write(repo, 'app.py', 'def handler(event):\n    return undefined_thing(event)\n');
    write(repo, 'util.py', 'def helper(x):\n    return x\n\ndef genuinely_unused(y):\n    return y\n');
    commit(repo, 'work');

    const result = run(SYSTEM_BASH, [GG], { cwd: repo, env: testEnv() });

    expect(result.status, combined(result)).toBe(0);
    // python-bugs and dead-code both read GG_FILES through what used to be
    // mapfile; a bash-4-only builtin here surfaces as a check error, not a find.
    expect(result.stdout, combined(result)).toContain('F821');
    expect(result.stdout, combined(result)).toContain('genuinely_unused');
    expect(combined(result)).not.toContain('mapfile');
  });
});

describe('anti-slop check', () => {
  const hasNpm = commandExists('npx') && commandExists('npm');

  test.skipIf(!hasNpm)('reports vendored anti-slop violations scoped to the changed file, exiting zero', () => {
    const repo = newRepo();
    write(repo, 'clean.ts', 'export function ok(name: string): string {\n  return name;\n}\n');
    commit(repo, 'base');
    write(repo, 'slop.ts', 'export function save(value: object) {}\nexport function handle(input: unknown) {\n  return input;\n}\n');
    commit(repo, 'work');

    const result = directCheck(repo, 'anti-slop', 'slop.ts\nclean.ts');

    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).toContain('slop.ts:1: ');
    expect(result.stdout).toContain('[anti-slop/no-object-parameters]');
    expect(result.stdout).toContain('[anti-slop/no-unknown-parameters]');
    // The finding is scoped to the file that carries it; the clean file is silent.
    expect(result.stdout).not.toContain('clean.ts');
  });

  test.skipIf(!hasNpm)('ignores the repository Oxlint config, preserving a repo-independent verdict', () => {
    const repo = newRepo();
    // A repository config that tries to silence an anti-slop rule and add its own
    // must change nothing: gg lints with its own config and --disable-nested-config.
    write(repo, '.oxlintrc.json', JSON.stringify({
      rules: { 'anti-slop/no-object-parameters': 'off', 'no-console': 'error' },
    }));
    write(repo, 'slop.ts', 'export function save(value: object) {}\nconsole.log("noise");\n');
    commit(repo, 'base');

    const result = directCheck(repo, 'anti-slop', 'slop.ts');

    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).toContain('[anti-slop/no-object-parameters]');
    expect(result.stdout).not.toContain('no-console');
  });

  test.skipIf(!hasNpm)('is silent and exits zero when the changed files carry no slop', () => {
    const repo = newRepo();
    write(repo, 'good.ts', 'export function greet(name: string): string {\n  return `hi ${name}`;\n}\n');
    commit(repo, 'base');

    const result = directCheck(repo, 'anti-slop', 'good.ts');

    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout.trim()).toBe('');
  });
});

describe('scoped JavaScript health', () => {
  const engine = existsSync(join(process.env.GG_TOOLS_DIR ?? join(process.env.HOME!, '.local/share/gg-tools'), 'js/node_modules/.bin/fallow'));
  function review(repo: string, args: string[]) {
    const executable = isolatedGg({ 'js-health.sh': readFileSync(join(CHECKS, 'js-health.sh'), 'utf8') });
    return run(executable, args, { cwd: repo, env: testEnv() });
  }
  function project(repo: string) {
    write(repo, 'package.json', '{"name":"fixture","type":"module","main":"index.js"}\n');
    write(repo, 'index.js', 'console.log("entry");\n');
    commit(repo);
  }
  test.skipIf(!engine)('selected paths report unchanged files without unrelated findings', () => {
    const repo = newRepo();
    project(repo);
    write(repo, 'selected.js', 'export const unused = 1;\n');
    write(repo, 'unrelated.js', 'export const unrelated = 2;\n');
    commit(repo);
    const result = review(repo, ['selected.js']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('selected.js:');
    expect(result.stdout).not.toContain('unrelated.js');
    expect(result.stdout).not.toContain('skipped');
  });
  test.skipIf(!engine)('nested package metadata does not truncate the enclosing entry graph', () => {
    const repo = newRepo();
    write(repo, 'package.json', '{"name":"fixture","type":"module","main":"index.js"}\n');
    write(repo, 'index.js', 'import { live } from "./lib/util.js";\nconsole.log(live());\n');
    write(repo, 'lib/package.json', '{"type":"module"}\n');
    write(repo, 'lib/util.js', 'export function live() { return 1; }\n');
    commit(repo);
    const result = review(repo, ['lib/util.js']);
    expect(result.status, combined(result)).toBe(0);
    expect(result.stdout).not.toContain('unused-file');
    expect(result.stdout).not.toContain('unused-export:live');
  });
  test.skipIf(!engine)('selected paths use their nested workspace entry graph', () => {
    const repo = newRepo();
    write(repo, 'unrelated/package.json', '{"name":"unrelated","type":"module","main":"index.js"}\n');
    write(repo, 'unrelated/index.js', 'console.log("unrelated");\n');
    write(repo, 'unrelated/selected.js', 'export const unused = 1;\n');
    write(repo, 'nested/package.json', '{"name":"nested","private":true,"workspaces":["apps/*"]}\n');
    write(repo, 'nested/apps/admin/package.json', '{"name":"admin","type":"module","main":"src/main.ts"}\n');
    write(repo, 'nested/apps/admin/src/live.ts', 'export function calledFromEntry(): number { return 1; }\n');
    write(repo, 'nested/apps/admin/src/main.ts', 'import { calledFromEntry } from "./live";\nconsole.log(calledFromEntry());\n');
    const base = commit(repo);
    write(repo, 'nested/apps/admin/src/live.ts', 'export function calledFromEntry(): number { return 2; }\n');
    commit(repo, 'change live implementation');
    for (const result of [
      review(repo, ['unrelated/selected.js', 'nested/apps/admin/src/live.ts']),
      review(repo, ['--since', base]),
    ]) {
      expect(result.status, combined(result)).toBe(0);
      expect(result.stdout).not.toContain('nested/apps/admin/src/live.ts: unused-file');
      expect(result.stdout).not.toContain('unused-export:calledFromEntry');
    }
    const scoped = review(repo, ['unrelated/selected.js', 'nested/apps/admin/src/live.ts']);
    expect(scoped.stdout).toContain('unrelated/selected.js: unused-file');
  });
  test.skipIf(!engine)('colon paths retain exact attribution and branch mode still audits', () => {
    const repo = newRepo();
    project(repo);
    write(repo, 'foo.js', 'console.log("used");\n');
    write(repo, 'foo.js:bar.js', 'export const unused = 1;\n');
    write(repo, 'index.js', 'import "./foo.js";\n');
    commit(repo);
    const scoped = review(repo, ['foo.js', 'foo.js:bar.js']);
    expect(scoped.stdout).toContain('foo.js:bar.js: unused-file');
    expect(scoped.stdout).not.toContain('foo.js: unused-file');
    const branch = review(repo, ['--since', 'HEAD~1']);
    expect(branch.stdout).not.toContain('skipped');
    expect(branch.stdout).not.toContain('(error:');
    expect(branch.stdout).toContain('foo.js:bar.js');
  });
  test.skipIf(!engine)('staged review uses the full index and ignores worktree repairs', () => {
    const repo = newRepo();
    project(repo);
    write(repo, 'old.js', 'export const used = 1;\n');
    write(repo, 'index.js', 'import { used } from "./old.js"; console.log(used);\n');
    commit(repo);
    git(repo, 'mv', 'old.js', 'renamed.js');
    write(repo, 'index.js', 'import { used } from "./renamed.js"; console.log(used);\n');
    write(repo, 'new.js', 'export const unused = 2;\n');
    git(repo, 'add', '-A');
    write(repo, 'index.js', 'import { unused } from "./new.js"; console.log(unused);\n');
    write(repo, 'unrelated.js', 'export const unrelated = 3;\n');
    rmSync(join(repo, 'new.js'));
    const before = git(repo, 'diff', '--binary', 'HEAD').stdout;
    const indexBefore = git(repo, 'diff', '--cached', '--binary').stdout;
    const filesBefore = snapshot(repo);
    const result = review(repo, ['--staged']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('new.js:');
    expect(result.stdout).not.toContain('renamed.js:');
    expect(result.stdout).not.toContain('unrelated.js:');
    expect(result.stdout).not.toContain('skipped');
    expect(git(repo, 'diff', '--binary', 'HEAD').stdout).toBe(before);
    expect(git(repo, 'diff', '--cached', '--binary').stdout).toBe(indexBefore);
    expect(snapshot(repo)).toEqual(filesBefore);
  });
});

describe('CLI reliability', () => {
  test('JSON preserves findings and distinguishes skipped and errored checks', () => {
    const repo = newRepo(); write(repo, 'a.x', 'x'); commit(repo);
    const cli = isolatedGg({
      'a.sh': '#!/bin/bash\n# gg-globs: *\nprintf \'a.x:1: "quoted"\\n\'\n',
      'b.sh': '#!/bin/bash\n# gg-globs: *\necho unavailable; exit 2\n',
      'c.sh': '#!/bin/bash\n# gg-globs: *\necho broken; exit 3\n',
    });
    const r = run(cli, ['--json', 'a.x'], { cwd: repo, env: testEnv() });
    expect(r.status).toBe(1);
    const report = JSON.parse(r.stdout);
    expect(report.checks.map((x: {status: string}) => x.status)).toEqual(['completed', 'skipped', 'error']);
    expect(report.checks[0].findings).toEqual(['a.x:1: "quoted"']);
    expect(report.summary.coverage_complete).toBe(false);
    expect(report.summary.findings).toBe(1);
  });
  test('every staged check receives indexed source and unchanged import context', () => {
    const repo = newRepo(); write(repo, 'a.x', 'base'); write(repo, 'context.x', 'context'); commit(repo);
    write(repo, 'a.x', 'staged'); git(repo, 'add', 'a.x'); write(repo, 'a.x', 'unstaged');
    const indexBefore = readFileSync(join(repo, '.git/index'));
    const cli = isolatedGg({ 'probe.sh': '#!/bin/bash\n# gg-globs: *\nprintf "a.x: %s %s\\n" "$(cat a.x)" "$(cat context.x)"\n' });
    const r = run(cli, ['--staged', '--json'], {
      cwd: repo,
      env: testEnv({ GIT_DIR: join(repo, '.git'), GIT_WORK_TREE: repo, GIT_INDEX_FILE: join(repo, '.git/index') }),
    });
    expect(JSON.parse(r.stdout).checks[0].findings).toEqual(['a.x: staged context']);
    expect(readFileSync(join(repo, 'a.x'), 'utf8')).toBe('unstaged');
    expect(readFileSync(join(repo, '.git/index'))).toEqual(indexBefore);
  });
  test('timeout terminates the runner and reports incomplete coverage', () => {
    const repo = newRepo(); write(repo, 'a.x', 'x'); commit(repo);
    const cli = isolatedGg({ 'slow.sh': '#!/bin/bash\n# gg-globs: *\nsleep 30 &\necho $! > "$PID_FILE"\nwait\n' });
    const pidFile = join(repo, 'pid');
    const started = Date.now();
    const r = run(cli, ['--json', '--timeout', '1', 'a.x'], { cwd: repo, env: testEnv({ PID_FILE: pidFile }) });
    expect(r.status).toBe(1);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(JSON.parse(r.stdout).checks[0].status).toBe('error');
    expect(JSON.parse(r.stdout).checks[0].reason).toContain('exceeded 1 seconds');
    const pid = readFileSync(pidFile, 'utf8').trim();
    expect(run('ps', ['-p', pid, '-o', 'stat=']).stdout.trim().replace(/^Z.*$/, '')).toBe('');
  });
  test('SIGINT stops child work and releases the staged snapshot', async () => {
    const repo = newRepo(); write(repo, 'a.x', 'base'); commit(repo); write(repo, 'a.x', 'staged'); git(repo, 'add', '.');
    const cli = isolatedGg({ 'slow.sh': '#!/bin/bash\n# gg-globs: *\nprintf "%s\\n" "$GG_ROOT" > "$ROOT_FILE"\nsleep 30 &\necho $! > "$PID_FILE"\nwait\n' });
    const pidFile=join(repo,'pid'), rootFile=join(repo,'root');
    const child=spawn(cli,['--staged'],{cwd:repo,env:testEnv({PID_FILE:pidFile,ROOT_FILE:rootFile}),stdio:'ignore'});
    const exited = new Promise<number | null>(resolve=>child.once('exit',resolve));
    for(let i=0;i<100 && !existsSync(pidFile);i++) await Bun.sleep(20);
    expect(existsSync(pidFile)).toBe(true);
    child.kill('SIGINT');
    const status=await Promise.race([exited,Bun.sleep(4000).then(()=>{child.kill('SIGKILL');return -1;})]);
    expect(status).toBe(130);
    expect(existsSync(readFileSync(rootFile,'utf8').trim())).toBe(false);
    expect(run('ps',['-p',readFileSync(pidFile,'utf8').trim(),'-o','stat=']).stdout.trim().replace(/^Z.*$/, '')).toBe('');
  });
});

describe('CLI presentation and snapshot boundaries', () => {
  test('a reused staged snapshot holds exactly the current index and rewrites only changed bytes', () => {
    const repo=newRepo(); const cache=mkdtempSync(join(tmpdir(),'gg-pool-')); repos.push(cache);
    write(repo,'a.x','base'); write(repo,'keep.x','keep'); write(repo,'gone.x','gone'); write(repo,'Case.x','case'); commit(repo);
    write(repo,'a.x','one'); git(repo,'add','a.x');
    // Reports every file the snapshot holds, then leaves debris a later review must not see.
    const cli=isolatedGg({'tree.sh':'#!/bin/bash\n# gg-globs: *\nfind . -path ./.git -prune -o -type f -print | sed "s|^\\./||" | LC_ALL=C sort | while IFS= read -r f; do printf "%s: %s\\n" "$f" "$(cat "$f")"; done\ntouch debris.x\n'});
    const review=()=>{
      const r=run(cli,['--staged','--json'],{cwd:repo,env:testEnv({XDG_CACHE_HOME:cache})});
      expect(r.status,r.stderr).toBe(0);
      return JSON.parse(r.stdout).checks[0].findings;
    };
    expect(review()).toEqual(['Case.x: case','a.x: one','gone.x: gone','keep.x: keep']);
    const pool=join(cache,'gg/snapshots.noindex'); const [key]=readdirSync(pool);
    const pooled=()=>readdirSync(join(pool,key)).map(name=>join(pool,key,name));
    expect(pooled()).toHaveLength(1);
    const old=new Date('2001-01-01T00:00:00Z');
    utimesSync(join(pooled()[0],'keep.x'),old,old);
    write(repo,'a.x','two'); write(repo,'new.x','new');
    expect(git(repo,'rm','-q','gone.x').status).toBe(0);
    expect(git(repo,'mv','Case.x','case.x').status).toBe(0);
    expect(git(repo,'add','a.x','new.x').status).toBe(0);
    expect(review()).toEqual(['a.x: two','case.x: case','keep.x: keep','new.x: new']);
    expect(pooled()).toHaveLength(1);
    // Unchanged bytes were reconciled in place, not written again.
    expect(statSync(join(pooled()[0],'keep.x')).mtime).toEqual(old);
  });
  test('staged bytes ignore checkout filters and snapshot failures stay structured', () => {
    const repo=newRepo(); write(repo,'a.x','base'); write(repo,'.gitattributes','*.x filter=poison'); commit(repo);
    git(repo,'config','filter.poison.smudge','printf changed');
    write(repo,'a.x','indexed'); git(repo,'add','a.x');
    const cli=isolatedGg({'probe.sh':'#!/bin/bash\n# gg-globs: *.x\nprintf "a.x: %s\\n" "$(cat a.x)"\n'});
    const good=run(cli,['--staged','--json'],{cwd:repo,env:testEnv()});
    expect(JSON.parse(good.stdout).checks[0].findings).toEqual(['a.x: indexed']);
    writeFileSync(join(dirname(cli),'snapshot.sh'),'#!/bin/bash\nexit 1\n');
    const failed=run(cli,['--staged','--json'],{cwd:repo,env:testEnv()});
    expect(failed.status).toBe(1);
    expect(JSON.parse(failed.stdout).checks[0].status).toBe('error');
    expect(JSON.parse(failed.stdout).summary.coverage_complete).toBe(false);
  });
  test('snapshot failure reason reaches the check error', () => {
    const repo=newRepo(); write(repo,'a.x','base'); commit(repo);
    write(repo,'a.x','indexed'); git(repo,'add','a.x');
    const cli=isolatedGg({'probe.sh':'#!/bin/bash\n# gg-globs: *.x\ncat a.x\n'});
    writeFileSync(join(dirname(cli),'snapshot.sh'),'#!/bin/bash\necho "fatal: first" >&2\necho "error: unable to write a.x" >&2\nexit 1\n');
    const failed=run(cli,['--staged','--json'],{cwd:repo,env:testEnv()});
    expect(failed.status).toBe(1);
    expect(JSON.parse(failed.stdout).checks[0].reason).toBe('cannot materialize the Git index: fatal: first | error: unable to write a.x');
    writeFileSync(join(dirname(cli),'snapshot.sh'),'#!/bin/bash\nexit 5\n');
    const silent=run(cli,['--staged','--json'],{cwd:repo,env:testEnv()});
    expect(JSON.parse(silent.stdout).checks[0].reason).toBe('cannot materialize the Git index: snapshot exited with status 5');
  });
  test.skipIf(!FOLDS_CASE)('staged review survives branches whose names differ only by case', () => {
    // The monorepo held noam/HOA-7338-… packed and noam/hoa-7338-… loose. The
    // snapshot's clone copied both branches, and deleting them in one transaction
    // locked one path twice on a case-folding filesystem: every staged review
    // failed before any check ran.
    const repo=newRepo(); write(repo,'a.x','base'); const head=commit(repo);
    expect(git(repo,'update-ref','refs/heads/noam/HOA-1',head).status).toBe(0);
    expect(git(repo,'pack-refs','--all').status).toBe(0);
    expect(git(repo,'update-ref','refs/heads/noam/hoa-1',head).status).toBe(0);
    expect(git(repo,'for-each-ref','--format=%(refname)','refs/heads/noam').stdout.trim().split('\n')).toHaveLength(2);
    write(repo,'a.x','indexed'); git(repo,'add','a.x');
    const cli=isolatedGg({'probe.sh':'#!/bin/bash\n# gg-globs: *.x\nprintf "a.x: %s\\n" "$(cat a.x)"\n'});
    const result=run(cli,['--staged','--json'],{cwd:repo,env:testEnv()});
    expect(result.status,result.stdout).toBe(0);
    expect(JSON.parse(result.stdout).checks).toEqual([{name:'probe',status:'completed',findings:['a.x: indexed']}]);
  });
  test('a snapshot lock conflict names the failing command, the lock, and its holder', async () => {
    const repo=newRepo(); const cache=mkdtempSync(join(tmpdir(),'gg-pool-')); repos.push(cache);
    write(repo,'a.x','base'); commit(repo); write(repo,'a.x','indexed'); git(repo,'add','a.x');
    const cli=isolatedGg({'probe.sh':'#!/bin/bash\n# gg-globs: *.x\ncat a.x\n'});
    const review=()=>run(cli,['--staged','--json'],{cwd:repo,env:testEnv({XDG_CACHE_HOME:cache})});
    expect(review().status).toBe(0);
    const pool=join(cache,'gg/snapshots.noindex'); const [key]=readdirSync(pool); const [ready]=readdirSync(join(pool,key));
    const lock=join(pool,key,ready,'.git/HEAD.lock');
    const holder=spawn('/bin/bash',['-c','exec 3>"$1"; echo held; exec sleep 30','holder',lock],{stdio:['ignore','pipe','ignore']});
    try {
      await new Promise(resolve=>holder.stdout!.once('data',resolve));
      const failed=review();
      expect(failed.status).toBe(1);
      const reason:string=JSON.parse(failed.stdout).checks[0].reason;
      expect(reason).toContain(`Unable to create '`);
      expect(reason).toMatch(/snapshot\.sh:\d+: `"\$\{snapshot_git\[@\]\}" update-ref --no-deref HEAD "\$head"` exited 128/);
      if (commandExists('lsof')) expect(reason).toContain(`HEAD.lock: held by ${holder.pid} `);
      else expect(reason).toContain('HEAD.lock: holder unknown: lsof is unavailable');
    } finally {
      holder.kill('SIGKILL');
    }
  });
  test.skipIf(!FOLDS_CASE)('pre-commit staged review in a linked worktree survives case-colliding index paths', () => {
    // Reproduces the monorepo failure: its index holds LOA.pdf and loa.pdf, so the
    // snapshot checkout aborted and every staged check errored, in every checkout.
    const repo=caseCollidingRepo();
    const worktree=join(mkdtempSync(join(tmpdir(),'gg-linked-')),'wt');
    repos.push(dirname(worktree));
    expect(git(repo,'worktree','add','-q','-b','feature',worktree).status).toBe(0);
    expect(readFileSync(join(worktree,'.git'),'utf8')).toStartWith('gitdir: ');
    write(worktree,'a.x','indexed');
    expect(git(worktree,'add','a.x').status).toBe(0);
    write(worktree,'a.x','unstaged repair');
    const cli=isolatedGg({'probe.sh':'#!/bin/bash\n# gg-globs: *.x\nprintf "a.x: %s\\n" "$(cat a.x)"\n'});
    const hooks=join(dirname(cli),'hooks'); const out=join(dirname(cli),'hook');
    mkdirSync(hooks);
    // Git runs this with the hook environment it exports for a linked worktree:
    // GIT_DIR and an absolute GIT_INDEX_FILE under <main>/.git/worktrees/<name>.
    writeFileSync(join(hooks,'pre-commit'),`#!/bin/bash\n[[ "$GIT_INDEX_FILE" == */worktrees/* ]] || exit 9\nstatus=0\n"${cli}" --staged --json >"${out}.json" 2>"${out}.err" || status=$?\necho "$status" >"${out}.status"\n`);
    chmodSync(join(hooks,'pre-commit'),0o755);
    const committed=git(worktree,'-c',`core.hooksPath=${hooks}`,'commit','-q','-m','staged');
    expect(committed.status,combined(committed)).toBe(0);
    const report=JSON.parse(readFileSync(`${out}.json`,'utf8'));
    expect(readFileSync(`${out}.status`,'utf8').trim(),readFileSync(`${out}.err`,'utf8')).toBe('0');
    expect(report.checks).toEqual([{name:'probe',status:'completed',findings:['a.x: indexed']}]);
    expect(report.summary.coverage_complete).toBe(true);
    // The path the filesystem could not hold is stated, never silently dropped.
    expect(readFileSync(`${out}.err`,'utf8')).toContain('cannot hold 1 indexed path(s) beside a same-named path on this filesystem: res/LOA.bin');
  });
  test.skipIf(!FOLDS_CASE)('staged path the snapshot cannot hold is a check error, not a review of other bytes', () => {
    const repo=caseCollidingRepo();
    const upper=run('git',['hash-object','-w','--stdin'],{cwd:repo,env:testEnv(),input:'upper staged'}).stdout.trim();
    expect(git(repo,'update-index','--cacheinfo',`100644,${upper},res/LOA.bin`).status).toBe(0);
    write(repo,'a.x','indexed'); git(repo,'add','a.x');
    const cli=isolatedGg({
      'bytes.sh':'#!/bin/bash\n# gg-globs: *.bin\nwhile IFS= read -r f; do printf "%s: %s\\n" "$f" "$(cat "$f")"; done <<< "$GG_FILES"\n',
      'probe.sh':'#!/bin/bash\n# gg-globs: *.x\nprintf "a.x: %s\\n" "$(cat a.x)"\n',
    });
    const result=run(cli,['--staged','--json'],{cwd:repo,env:testEnv()});
    expect(result.status).toBe(1);
    const report=JSON.parse(result.stdout);
    expect(report.checks[0]).toEqual({name:'bytes',status:'error',reason:'cannot review res/LOA.bin: the staged snapshot holds another indexed path with the same name on this filesystem'});
    expect(report.checks[1]).toEqual({name:'probe',status:'completed',findings:['a.x: indexed']});
    expect(report.summary.coverage_complete).toBe(false);
    // The entry the filesystem does hold is reviewed with its own staged bytes.
    expect(git(repo,'reset','-q','--','res/LOA.bin').status).toBe(0);
    const lower=run('git',['hash-object','-w','--stdin'],{cwd:repo,env:testEnv(),input:'lower staged'}).stdout.trim();
    expect(git(repo,'update-index','--cacheinfo',`100644,${lower},res/loa.bin`).status).toBe(0);
    const held=run(cli,['--staged','--json'],{cwd:repo,env:testEnv()});
    expect(held.status,held.stderr).toBe(0);
    expect(JSON.parse(held.stdout).checks[0]).toEqual({name:'bytes',status:'completed',findings:['res/loa.bin: lower staged']});
  });
  test('update notice reaches noninteractive stderr and JSON without corrupting stdout', () => {
    const repo=newRepo(); write(repo,'a.x','x'); commit(repo);
    const cli=isolatedGg({'ok.sh':'#!/bin/bash\n# gg-globs: *\nexit 0\n'});
    writeFileSync(join(dirname(cli),'update-check.sh'), '#!/bin/bash\nprintf \'%s\\n\' \'{"status":"available","command":"gg self-update"}\'\n');
    const human=run(cli,['a.x'],{cwd:repo,env:testEnv({CI:''})});
    expect(human.stderr).toContain('update available; run gg self-update');
    const machine=run(cli,['--json','a.x'],{cwd:repo,env:testEnv({CI:''})});
    expect(JSON.parse(machine.stdout).update.command).toBe('gg self-update');
    const ci=run(cli,['--json','a.x'],{cwd:repo,env:testEnv({CI:'true'})});
    expect(JSON.parse(ci.stdout).update.status).toBe('unknown');
  });
  test('NO_COLOR disables actual terminal formatting', () => {
    const repo=newRepo(); write(repo,'a.x','x'); commit(repo);
    const cli=isolatedGg({'hit.sh':'#!/bin/bash\n# gg-globs: *\necho "a.x: finding"\n'});
    const colored=run('script',['-q','/dev/null',cli,'a.x'],{cwd:repo,env:testEnv({NO_COLOR:''})});
    expect(colored.stdout).toContain('\x1b[');
    const plain=run('script',['-q','/dev/null',cli,'a.x'],{cwd:repo,env:testEnv({NO_COLOR:'1'})});
    expect(plain.stdout).not.toContain('\x1b[');
    expect(plain.stdout).toContain('a.x: finding');
  });
});

 test('not applicable checks do not hide execution failures or count as incomplete', () => {
   const repo = newRepo(); write(repo, 'a.x', 'x'); commit(repo);
   const cli = isolatedGg({ 'na.sh': '#!/bin/bash\n# gg-globs: *\necho no-contract; exit 4\n' });
   const result = run(cli, ['--json', 'a.x'], { cwd: repo, env: testEnv() });
   expect(result.status).toBe(0);
   const report = JSON.parse(result.stdout);
   expect(report.checks[0].status).toBe('not_applicable');
   expect(report.summary.not_applicable).toBe(1);
   expect(report.summary.coverage_complete).toBe(true);
 });

 test('agent output bounds findings, preserves totals and offers full data', () => {
   const repo=newRepo(); write(repo,'a.x','x'); commit(repo);
   const cli=isolatedGg({'many.sh':'#!/bin/bash\n# gg-globs: *\ni=0; while [ "$i" -lt 105 ]; do echo "a.x: finding $i"; i=$((i+1)); done\n'});
   const result=run(cli,['--json','a.x'],{cwd:repo,env:testEnv()});
   expect(result.status).toBe(0);
   const report=JSON.parse(result.stdout);
   expect(report.summary.findings).toBe(105);
   expect(report.checks[0].findings).toHaveLength(100);
   expect(report.checks[0].omitted).toBe(5);
   const full=run(cli,['--json','--full','a.x'],{cwd:repo,env:testEnv()});
   expect(JSON.parse(full.stdout).checks[0].findings).toHaveLength(105);
   const invalid=run(cli,['--timeout','bad','--json'],{cwd:repo,env:testEnv()});
   expect(invalid.status).toBe(2);
   expect(run(cli,['a.x','--invented'],{cwd:repo,env:testEnv()}).status).toBe(2);
   expect(JSON.parse(invalid.stdout).error.code).toBe('usage');
   for (const command of ['setup','self-update','guard']) {
     const help=run(cli,['--full',command,'--help'],{cwd:repo,env:testEnv()});
     expect(help.status).toBe(0);
     expect(help.stdout).toContain('Usage: gg '+command);
   }
   writeFileSync(join(dirname(cli),'checks/many.sh'),'#!/bin/bash\n# gg-globs: *\nprintf "%02000d\\n" 0\n');
   const long=run(cli,['--json','a.x'],{cwd:repo,env:testEnv()});
   expect(JSON.parse(long.stdout).checks[0].findings[0]).toContain('truncated, 2000 chars');
   const longFull=run(cli,['--json','--full','a.x'],{cwd:repo,env:testEnv()});
   expect(JSON.parse(longFull.stdout).checks[0].findings[0]).toHaveLength(2000);
 });

 test('structured operations, live header and nested help use real CLI boundaries', () => {
   const repo=newRepo(); write(repo,'a.x','x'); commit(repo);
   const cli=isolatedGg({'ok.sh':'#!/bin/bash\n# gg-globs: *\nexit 0\n'});
   writeFileSync(join(dirname(cli),'setup.sh'),'#!/bin/bash\necho setup-detail >&2\nexit 7\n');
   const failed=run(cli,['--json','setup'],{cwd:repo,env:testEnv()});
   expect(failed.status).toBe(1);
   expect(JSON.parse(failed.stdout).error.code).toBe('setup');
   expect(failed.stderr).toContain('setup-detail');
   writeFileSync(join(dirname(cli),'install.sh'),'#!/bin/bash\necho network-detail >&2\nexit 9\n');
   const update=run(cli,['--json','self-update'],{cwd:repo,env:testEnv()});
   expect(update.status).toBe(1);
   expect(JSON.parse(update.stdout).error.code).toBe('self-update');
   writeFileSync(join(dirname(cli),'install.sh'),'#!/bin/bash\nexit 0\n');
   expect(JSON.parse(run(cli,['--json','self-update'],{cwd:repo,env:testEnv()}).stdout).help).toEqual(['gg setup']);
   const header=run(cli,['--json','a.x'],{cwd:repo,env:testEnv()});
   expect(JSON.parse(header.stdout).bin).toBe(run('realpath',[cli]).stdout.trim());
   expect(JSON.parse(header.stdout).description).toContain('Review Git changes');
   expect(JSON.parse(header.stdout).help[0]).toContain('repository test suite');
   const nested=run(cli,['guard','pre-push','--help'],{cwd:repo,env:testEnv()});
   expect(nested.status).toBe(0);
   expect(nested.stdout).toContain('Usage: gg guard pre-push');
 });
