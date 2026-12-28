import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

const SCRIPT = resolve(import.meta.dir, '../scripts/commit-dist.sh');
const FAKE_GH = resolve(import.meta.dir, 'support/fakeGh.ts');
const BRANCH = 'release-please--branches--main';

let root: string;
let repo: string;
let work: string;
let env: Record<string, string>;

function git(...args: string[]): string {
  const result = Bun.spawnSync(['git', '--git-dir', repo, ...args], { env });
  if (!result.success) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function write(path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(join(work, path)), { recursive: true });
  writeFileSync(join(work, path), content);
}

function commitWorkFiles(message: string): string {
  git('--work-tree', work, 'add', '--all', work);
  git('commit', '--quiet', '--message', message);
  return git('rev-parse', 'HEAD');
}

function branchHead(): string {
  return git('rev-parse', BRANCH);
}

function files(): string[] {
  return git('ls-tree', '-r', '--name-only', BRANCH).split('\n');
}

function run(overrides: Record<string, string> = {}) {
  const result = Bun.spawnSync(['bash', SCRIPT], {
    cwd: work,
    env: {
      ...env,
      GH_TOKEN: 'token',
      REPO: 'owner/repo',
      BRANCH,
      HEAD: branchHead(),
      ...overrides,
    },
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'commit-dist-'));
  repo = join(root, 'repo.git');
  work = join(root, 'work');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  mkdirSync(work);
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_GH}" "$@"\n`,
    { mode: 0o755 },
  );

  // Git hooks set GIT_* variables that point at this project's own repo. Drop
  // them, so running the tests from a hook cannot touch it.
  const inherited = Object.entries(process.env).filter(
    ([key, value]) => value !== undefined && !key.startsWith('GIT_'),
  ) as [string, string][];
  env = {
    ...Object.fromEntries(inherited),
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    FAKE_GH_REPO: repo,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };

  git('init', '--quiet', '--bare', `--initial-branch=${BRANCH}`);
  git('config', 'core.bare', 'false');
  git('config', 'core.worktree', work);
  write('src/index.ts', 'source\n');
  commitWorkFiles('initial');
  write('dist/index.js', 'bundle\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('commit-dist.sh', () => {
  it('adds dist/ in one commit and keeps the other files', () => {
    write('dist/nested/chunk.js', 'chunk\n');
    const before = branchHead();

    const { code, stdout } = run();

    expect(code).toBe(0);
    expect(stdout).toContain(`Committed dist/ to ${BRANCH} as ${branchHead()}`);
    expect(git('rev-parse', `${BRANCH}^`)).toBe(before);
    expect(git('log', '-1', '--format=%s', BRANCH)).toBe('build: bundle dist/');
    expect(files()).toEqual([
      'dist/index.js',
      'dist/nested/chunk.js',
      'src/index.ts',
    ]);
  });

  it('keeps the exact bytes of large binary files', () => {
    const bytes = new Uint8Array(3_000_000).map((_, i) => (i * 31) % 256);
    write('dist/index.js', bytes);

    expect(run().code).toBe(0);

    const committed = git('rev-parse', `${BRANCH}:dist/index.js`);
    expect(git('hash-object', join(work, 'dist/index.js'))).toBe(committed);
    expect(readFileSync(join(work, 'dist/index.js')).length).toBe(3_000_000);
  });

  it('removes files that are no longer built', () => {
    write('dist/old.js', 'old\n');
    expect(run().code).toBe(0);
    expect(files()).toContain('dist/old.js');

    rmSync(join(work, 'dist/old.js'));
    expect(run().code).toBe(0);

    expect(files()).toEqual(['dist/index.js', 'src/index.ts']);
  });

  it('makes no commit when dist/ is already up to date', () => {
    expect(run().code).toBe(0);
    const before = branchHead();

    const { code, stdout } = run();

    expect(code).toBe(0);
    expect(stdout).toContain('already up to date');
    expect(branchHead()).toBe(before);
  });

  it('fails and leaves the branch alone if it moved since the build', () => {
    const built = branchHead();
    write('src/index.ts', 'newer source\n');
    const moved = commitWorkFiles('newer');
    write('dist/index.js', 'bundle of the older source\n');

    const { code, stderr } = run({ HEAD: built });

    expect(code).not.toBe(0);
    expect(stderr).toContain('not a fast forward');
    expect(branchHead()).toBe(moved);
  });

  it.each(['missing', 'empty'])('fails when dist/index.js is %s', (state) => {
    rmSync(join(work, 'dist'), { recursive: true });
    if (state === 'empty') write('dist/index.js', '');
    const before = branchHead();

    const { code, stdout } = run();

    expect(code).toBe(1);
    expect(stdout).toContain('::error::No dist/index.js');
    expect(branchHead()).toBe(before);
  });

  it('stops when an API call fails', () => {
    const before = branchHead();

    const { code, stdout } = run({ REPO: 'owner/other' });

    expect(code).not.toBe(0);
    expect(stdout).not.toContain('Committed');
    expect(branchHead()).toBe(before);
  });

  it.each(['GH_TOKEN', 'REPO', 'BRANCH', 'HEAD'])('needs %s', (name) => {
    const { code, stderr } = run({ [name]: '' });

    expect(code).not.toBe(0);
    expect(stderr).toContain(name);
  });
});
