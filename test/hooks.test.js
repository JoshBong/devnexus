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
    const other = path.join(ws, 'other');
    git(ws, 'clone', '-q', path.join(ws, 'api.git'), 'other');
    commit(other, 'notes.md', 'x\n');
    git(other, 'push', '-q');

    editContract('v2');
    commit(api, 'src/api/user.js', 'v2\n');
    assert.match(push().out, /rejected/);
    git(api, 'pull', '-q', '--rebase');
    assert.equal(push().ok, true);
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
