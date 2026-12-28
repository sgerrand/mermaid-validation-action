// Stands in for the `gh` CLI in tests. It handles the few GitHub API calls
// that scripts/commit-dist.sh makes, and stores the results in a real bare git
// repo (FAKE_GH_REPO), so tests can check them with git.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface TreeEntry {
  path: string;
  mode: string;
  type: 'blob' | 'tree';
  sha: string;
}

function fail(message: string): never {
  console.error(`gh: ${message}`);
  process.exit(1);
}

const repo = process.env.FAKE_GH_REPO ?? fail('FAKE_GH_REPO is not set');
const scratch = mkdtempSync(join(tmpdir(), 'fake-gh-'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));

function git(args: string[], stdin: Uint8Array = new Uint8Array()): string {
  const result = Bun.spawnSync(['git', '--git-dir', repo, ...args], {
    cwd: scratch,
    env: {
      ...process.env,
      GIT_INDEX_FILE: join(scratch, 'index'),
      GIT_WORK_TREE: scratch,
    },
    stdin,
  });
  if (!result.success) fail(result.stderr.toString().trim());
  return result.stdout.toString().trim();
}

function createTree(baseTree: string | undefined, entries: TreeEntry[]) {
  git(['read-tree', baseTree ?? '--empty']);
  for (const { path, mode, type, sha } of entries) {
    if (type === 'tree') {
      git(['rm', '-r', '--cached', '--quiet', '--ignore-unmatch', '--', path]);
      git(['read-tree', `--prefix=${path}/`, sha]);
    } else {
      git(['update-index', '--add', '--cacheinfo', `${mode},${sha},${path}`]);
    }
  }
  return git(['write-tree']);
}

function updateRef(branch: string, sha: string, force: boolean) {
  const ref = `refs/heads/${branch}`;
  const current = git(['rev-parse', ref]);
  if (!force && git(['merge-base', current, sha]) !== current) {
    fail('Update is not a fast forward (HTTP 422)');
  }
  git(['update-ref', ref, sha]);
  return { ref, object: { sha } };
}

const [command, ...args] = process.argv.slice(2);
if (command !== 'api') fail(`unexpected command: ${command}`);

let method: string | undefined;
let url = '';
let filter: string | undefined;
let silent = false;
let body: Record<string, unknown> = {};
while (args.length > 0) {
  const arg = args.shift() as string;
  if (arg === '--silent') {
    silent = true;
  } else if (arg === '--method') {
    method = args.shift();
  } else if (arg === '--jq') {
    filter = args.shift();
  } else if (arg === '--input') {
    if (args.shift() !== '-') fail('only --input - is supported');
    body = await Bun.stdin.json();
    method ??= 'POST';
  } else if (arg === '--raw-field' || arg === '--field') {
    const [key = '', value = ''] = (args.shift() ?? '').split(/=(.*)/s);
    // Like gh, only --field turns true and false into booleans.
    const isBoolean = arg === '--field' && /^(true|false)$/.test(value);
    body[key] = isBoolean ? value === 'true' : value;
    method ??= 'POST';
  } else if (arg.startsWith('-')) {
    fail(`unexpected option: ${arg}`);
  } else {
    url = arg;
  }
}

function respond(): unknown {
  const prefix = 'repos/owner/repo/git/';
  if (!url.startsWith(prefix)) fail(`Not Found: ${url} (HTTP 404)`);
  const path = url.slice(prefix.length);
  const route = `${method ?? 'GET'} ${path}`;

  if (route === 'POST blobs') {
    if (body.encoding !== 'base64') fail('expected base64 content');
    const content = Buffer.from(body.content as string, 'base64');
    return { sha: git(['hash-object', '-w', '--stdin'], content) };
  }
  if (route === 'POST trees') {
    const { base_tree, tree } = body as {
      base_tree?: string;
      tree: TreeEntry[];
    };
    return { sha: createTree(base_tree, tree) };
  }
  if (route.startsWith('GET commits/')) {
    const sha = path.slice('commits/'.length);
    return { sha, tree: { sha: git(['rev-parse', `${sha}^{tree}`]) } };
  }
  if (route === 'POST commits') {
    const { message, tree, parents } = body as {
      message: string;
      tree: string;
      parents: string[];
    };
    const parentArgs = parents.flatMap((parent) => ['-p', parent]);
    return { sha: git(['commit-tree', tree, ...parentArgs, '-m', message]) };
  }
  if (route.startsWith('PATCH refs/heads/')) {
    const branch = path.slice('refs/heads/'.length);
    return updateRef(branch, body.sha as string, body.force === true);
  }
  return fail(`unexpected request: ${route}`);
}

const response = JSON.stringify(respond());
if (!silent) {
  const jq = Bun.spawnSync(['jq', '--raw-output', filter ?? '.'], {
    stdin: Buffer.from(response),
  });
  if (!jq.success) fail(jq.stderr.toString());
  process.stdout.write(jq.stdout);
}
