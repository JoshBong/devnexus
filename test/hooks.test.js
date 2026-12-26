import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { installContractHook } from '../src/lib/hooks.js';

// A real workspace: a code repo and the vault beside it, each with its own bare remote.
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
let ws, api, vault;
const git = (cwd, ...args) => execFileSync('git', [...ID, ...args], { cwd, stdio: 'pipe', encoding: 'utf-8' });
const push = (cwd = api, ...args) => {
  const r = spawnSync('git', ['push', ...args], { cwd, encoding: 'utf-8' });
  return { ok: r.status === 0, out: r.stdout + r.stderr };
};
const commit = (cwd, file, text) => {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', file);
};
const refusePushes = (on) => {
  const hook = path.join(ws, 'api.git', 'hooks', 'pre-receive');
  if (on) fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  else fs.rmSync(hook);
};
// Someone else's clone, up to date with the remote
const teammate = () => {
  fs.rmSync(path.join(ws, 'other'), { recursive: true, force: true });
  git(ws, 'clone', '-q', path.join(ws, 'api.git'), 'other');
  return path.join(ws, 'other');
};
const editContract = (text) => fs.appendFileSync(path.join(vault, 'API_CONTRACTS.md'), `${text}\n`);

function repo(name, file, text) {
  const dir = path.join(ws, name);
  git(ws, 'init', '-q', '--bare', '-b', 'main', `${name}.git`);
  git(ws, 'init', '-q', '-b', 'main', name);
  git(dir, 'remote', 'add', 'origin', path.join(ws, `${name}.git`));
  commit(dir, file, text);
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  return dir;
}

describe('pre-push contract hook', () => {
  beforeEach(() => {
    ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devnexus-hook-'));
    vault = repo('my-vault', 'API_CONTRACTS.md', '# API Contracts\n');
    api = repo('api', 'src/api/user.js', 'v1\n');
    assert.deepEqual(installContractHook(api, 'my-vault'), { installed: true, updated: false });
  });
  afterEach(() => fs.rmSync(ws, { recursive: true, force: true }));

  it('blocks an API change when the contract did not change', () => {
    commit(api, 'src/api/user.js', 'v2\n');
    const r = push();
    assert.equal(r.ok, false);
    assert.match(r.out, /contract drift detected/);
  });

  it('lets it through once the vault contract is updated, committed there or not', () => {
    commit(api, 'src/api/user.js', 'v2\n');
    assert.equal(push().ok, false);
    editContract('GET /user returns v2');
    assert.equal(push().ok, true);

    commit(api, 'src/api/user.js', 'v3\n');
    commit(vault, 'API_CONTRACTS.md', '# v3\n');
    assert.equal(push().ok, true);
  });

  it('an update counts for one API push, not for the next one', () => {
    editContract('v2');
    commit(api, 'src/api/user.js', 'v2\n');
    assert.equal(push().ok, true);
    commit(api, 'src/api/user.js', 'v3\n');
    assert.equal(push().ok, false);
  });

  it('ignores pushes with no API files', () => {
    commit(api, 'README.md', 'hi\n');
    assert.equal(push().ok, true);
  });

  it('a push the remote rejected can be retried without editing the contract again', () => {
    const other = teammate();
    commit(other, 'src/api/theirs.js', 'x\n');
    git(other, 'push', '-q');

    editContract('v2');
    commit(api, 'src/api/user.js', 'v2\n');
    assert.match(push().out, /rejected/);
    git(api, 'pull', '-q', '--rebase');
    assert.equal(push().ok, true);
  });

  it('so can one the server refused, but not with more API changes added', () => {
    editContract('v2');
    commit(api, 'src/api/user.js', 'v2\n');
    refusePushes(true);
    assert.doesNotMatch(push().out, /contract drift/);
    refusePushes(false);
    commit(api, 'src/api/more.js', 'v1\n');
    assert.match(push().out, /contract drift/);
    git(api, 'reset', '-q', '--hard', 'HEAD~1');
    assert.equal(push().ok, true);
  });

  it('a squash-merged and deleted branch does not cover the next API change', () => {
    git(api, 'switch', '-qc', 'feat');
    editContract('v2');
    commit(api, 'src/api/user.js', 'v2\n');
    assert.equal(push(api, '-u', 'origin', 'feat').ok, true);

    const other = teammate(); // GitHub's "Squash and merge", then "Delete branch"
    git(other, 'merge', '-q', '--squash', 'origin/feat');
    git(other, 'commit', '-qm', 'feat (#1)');
    git(other, 'push', '-q', 'origin', 'main', ':feat');
    git(api, 'fetch', '-q', '--prune');

    commit(api, 'src/api/next.js', 'v1\n'); // carrying on from the old branch
    assert.match(push(api, '-u', 'origin', 'feat').out, /contract drift/);

    git(api, 'switch', '-q', 'main');
    git(api, 'pull', '-q');
    commit(api, 'src/api/next.js', 'v1\n'); // or from the updated main
    assert.match(push().out, /contract drift/);
    editContract('next');
    assert.equal(push().ok, true);
  });

  it('worktrees share the record, wherever they are', () => {
    for (const dir of [path.join(ws, 'api-wt'), path.join(api, '.worktrees', 'inside')]) {
      const branch = path.basename(dir);
      git(api, 'worktree', 'add', '-q', '-b', branch, dir);
      commit(dir, 'src/api/user.js', `${branch}\n`);
      assert.match(push(dir, '-u', 'origin', branch).out, /contract drift/);
      editContract(branch);
      assert.equal(push(dir, '-u', 'origin', branch).ok, true);
    }
    commit(api, 'src/api/user.js', 'v2\n'); // and the main checkout doesn't get to use that update again
    assert.match(push().out, /contract drift/);
  });

  it('merging does not need the contract again: a covered branch, or a teammate\'s work', () => {
    git(api, 'switch', '-qc', 'feat');
    editContract('v2');
    commit(api, 'src/api/user.js', 'v2\n');
    assert.equal(push(api, '-u', 'origin', 'feat').ok, true);

    const other = teammate();
    commit(other, 'src/api/theirs.js', 'x\n');
    git(other, 'push', '-q');
    git(api, 'fetch', '-q');
    git(api, 'merge', '-q', '-m', 'main into feat', 'origin/main');
    assert.equal(push().ok, true);

    git(api, 'switch', '-q', 'main');
    git(api, 'merge', '-q', '--no-ff', '-m', 'feat into main', 'feat');
    assert.equal(push().ok, true);
  });

  it('catches an API edit made inside a merge commit', () => {
    git(api, 'switch', '-qc', 'feat');
    commit(api, 'notes.md', 'x\n');
    git(api, 'switch', '-q', 'main');
    git(api, 'merge', '-q', '--no-ff', '--no-commit', 'feat');
    fs.writeFileSync(path.join(api, 'src/api/user.js'), 'slipped in\n');
    git(api, 'commit', '-qam', 'merge');
    assert.match(push().out, /contract drift/);
  });

  it('catches an API commit made on main before branching', () => {
    commit(api, 'src/api/user.js', 'v2\n');
    git(api, 'switch', '-qc', 'feat');
    assert.match(push(api, '-u', 'origin', 'feat').out, /contract drift/);
  });

  it('catches force pushes: over a commit never fetched, or one that drops an API change', () => {
    const other = teammate();
    commit(other, 'notes.md', 'x\n');
    git(other, 'push', '-q');
    commit(api, 'src/api/user.js', 'v2\n');
    assert.match(push(api, '--force').out, /contract drift/);

    editContract('v2');
    assert.equal(push(api, '--force').ok, true);
    git(api, 'reset', '-q', '--hard', 'HEAD~1');
    assert.match(push(api, '--force').out, /contract drift/);
  });

  it('checks a new branch too', () => {
    git(api, 'switch', '-qc', 'feat');
    commit(api, 'src/api/user.js', 'v2\n');
    assert.equal(push(api, '-u', 'origin', 'feat').ok, false);
    editContract('v2');
    assert.equal(push(api, '-u', 'origin', 'feat').ok, true);
  });

  it('blocks when there is no contract file at all', () => {
    fs.rmSync(path.join(vault, 'API_CONTRACTS.md'));
    commit(api, 'src/api/user.js', 'v2\n');
    assert.equal(push().ok, false);
  });

  it('upgrading an old hook starts from the contract as it is', () => {
    fs.rmSync(path.join(api, '.git', 'devnexus-contract'));
    assert.deepEqual(installContractHook(api, 'my-vault'), { installed: true, updated: true });
    commit(api, 'src/api/user.js', 'v2\n');
    assert.equal(push().ok, true);
    commit(api, 'src/api/user.js', 'v3\n');
    assert.equal(push().ok, false);
  });
});
