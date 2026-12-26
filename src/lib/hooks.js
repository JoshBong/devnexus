import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const HOOK_MARKER = '# devnexus: contract-drift-hook';
const GITNEXUS_HOOK_MARKER = '# devnexus: gitnexus-hook';
const GITNEXUS_POST_MERGE_MARKER = '# devnexus: gitnexus-post-merge-hook';

function gitNexusHookScript() {
  return `#!/usr/bin/env bash
${GITNEXUS_HOOK_MARKER}
# Rebuilds GitNexus knowledge graph after every commit.
# To disable: remove this file or delete these lines.
npx gitnexus analyze 2>/dev/null || true
`;
}

function gitNexusPostMergeScript() {
  return `#!/usr/bin/env bash
${GITNEXUS_POST_MERGE_MARKER}
# After a pull/merge: re-analyze the graph and flag large drift.
# To disable: remove this file or delete these lines.

META=.gitnexus/meta.json

read_nodes() {
  [ -f "$1" ] || { echo 0; return; }
  grep -oE '"nodes"[[:space:]]*:[[:space:]]*[0-9]+' "$1" 2>/dev/null \\
    | head -1 | grep -oE '[0-9]+' || echo 0
}

OLD=$(read_nodes "$META")

npx gitnexus analyze 2>/dev/null || true

NEW=$(read_nodes "$META")

if [ "$OLD" -gt 0 ] && [ "$NEW" -gt 0 ]; then
  if [ "$NEW" -ge "$OLD" ]; then DELTA=$((NEW - OLD)); else DELTA=$((OLD - NEW)); fi
  THRESHOLD=$((OLD / 10))
  [ "$THRESHOLD" -lt 20 ] && THRESHOLD=20
  if [ "$DELTA" -gt "$THRESHOLD" ]; then
    echo ""
    echo "devnexus: large graph change detected (\${OLD} → \${NEW} symbols)"
    echo "  Run 'devnexus index' to refresh vault docs for the next session."
    echo ""
  fi
fi
`;
}

// A change to any file under one of these directories (or a file with exactly that name) is an API change.
const API_DIRS = ['route', 'routes', 'router', 'routers', 'api', 'endpoint', 'endpoints', 'controller', 'controllers', 'schema', 'schemas'];
const API_PATHSPECS = API_DIRS.flatMap((d) => [`':(glob)**/${d}'`, `':(glob)**/${d}/**'`]).join(' ');

function hookScript(vaultName) {
  return `#!/usr/bin/env bash
${HOOK_MARKER}
# Blocks push when API-related files changed without updating API_CONTRACTS.md
# To skip: git push --no-verify

GIT_COMMON="$(git rev-parse --git-common-dir)" # the main checkout's .git, from any worktree
CONTRACTS_FILE="$(CDPATH= cd "$GIT_COMMON/../.." && pwd)/${vaultName}/API_CONTRACTS.md"
# First line: the contract's hash at the last push with new API changes (or when this hook was installed).
# Then one id per API commit already pushed with a contract update.
SEEN_FILE="$GIT_COMMON/devnexus-contract"
API=(${API_PATHSPECS})
ZERO="0000000000000000000000000000000000000000"

# commits on stdin -> an id for each one that touches the API. A rebase keeps the id; an edited change gets a new one.
api_ids() {
  git diff-tree --stdin --root -r -p -U0 --no-ext-diff -- "\${API[@]}" | git patch-id --stable |
    while read -r patch commit; do echo "$patch $(git show -s --format=%at "$commit")"; done
}
# merge commits on stdin -> an id for each one that changes the API itself, beyond what it merged
merge_ids() {
  while read -r commit; do
    edit=$(git diff-tree --cc --no-commit-id -r --no-ext-diff "$commit" -- "\${API[@]}")
    [ -n "$edit" ] && echo "$edit" | git hash-object --stdin
  done
}

API_CHANGED=""
IDS=""
while read -r local_ref local_sha remote_ref remote_sha; do
  [ "$local_sha" = "$ZERO" ] && continue
  BASE="$remote_sha"
  if ! git cat-file -e "$BASE" 2>/dev/null; then
    # A new branch, or a remote commit never fetched: start from the last commit any remote branch has
    BASE=$(git merge-base "$local_sha" $(git for-each-ref --format='%(objectname)' refs/remotes) 2>/dev/null)
  fi
  [ -n "$BASE" ] || continue
  FILES=$(git -c core.quotePath=false diff --name-only --no-renames "$BASE" "$local_sha" -- "\${API[@]}" 2>/dev/null)
  [ -n "$FILES" ] || continue
  API_CHANGED="$API_CHANGED$FILES"$'\\n'

  # Commits already on a remote (a teammate's, merged in from main) are not this push's to answer for.
  IDS="$IDS$(git rev-list --no-merges "$BASE..$local_sha" --not --remotes | api_ids)"$'\\n'
  IDS="$IDS$(git rev-list --merges "$BASE..$local_sha" --not --remotes | merge_ids)"$'\\n'
  # A force push can also take API commits away. One that a rebase put back under a new hash is not gone.
  KEPT=$(git rev-list --no-merges "$BASE..$local_sha" | api_ids)
  while read -r id; do
    [ -z "$id" ] || [[ "$KEPT" == *"$id"* ]] || IDS="\${IDS}dropped $id"$'\\n'
  done <<< "$(git rev-list --no-merges "$local_sha..$BASE" | api_ids)"
done

[ -n "$API_CHANGED" ] || exit 0

NEW=$(echo "$IDS" | grep . | sort -u)
[ -f "$SEEN_FILE" ] && NEW=$(echo "$NEW" | grep -vxFf "$SEEN_FILE")
# Nothing here that hasn't been through this check: a retry, a rebase, a local merge
[ -n "$NEW" ] || exit 0

# The contract lives in the vault, a repo of its own, so it never shows up in this push: look at the file itself.
contract_updated() {
  [ -f "$CONTRACTS_FILE" ] || return 1
  [ -f "$SEEN_FILE" ] || return 0 # installed by an older devnexus: nothing to compare with yet, so start from here
  read -r last_hash _ < "$SEEN_FILE"
  [ "$(git hash-object "$CONTRACTS_FILE")" != "$last_hash" ]
}

if ! contract_updated; then
  echo ""
  echo "devnexus: contract drift detected — push blocked"
  echo ""
  echo "API-related files changed:"
  echo "$API_CHANGED" | grep . | sort -u | sed 's/^/  /'
  echo ""
  echo "Update $CONTRACTS_FILE then push again."
  echo "If no contract changed: git push --no-verify"
  echo ""
  exit 1
fi

{
  git hash-object "$CONTRACTS_FILE"
  [ -f "$SEEN_FILE" ] && tail -n +2 "$SEEN_FILE"
  echo "$NEW"
} > "$SEEN_FILE.tmp" && mv "$SEEN_FILE.tmp" "$SEEN_FILE"
exit 0
`;
}

// Remember the contract as it is now, so the first API push has something to compare with.
function rememberContract(repoAbsDir, vaultName) {
  const contract = path.join(repoAbsDir, '..', vaultName, 'API_CONTRACTS.md');
  if (!fs.existsSync(contract)) return;
  const hash = execFileSync('git', ['hash-object', contract], { cwd: repoAbsDir, encoding: 'utf-8' }).trim();
  fs.writeFileSync(path.join(repoAbsDir, '.git', 'devnexus-contract'), `${hash}\n`);
}

export function installContractHook(repoAbsDir, vaultName) {
  const gitDir = path.join(repoAbsDir, '.git');
  if (!fs.existsSync(gitDir)) return { installed: false, reason: 'not a git repo' };

  const hooksDir = path.join(gitDir, 'hooks');
  if (!fs.existsSync(hooksDir)) {
    fs.mkdirSync(hooksDir, { recursive: true });
  }

  const hookPath = path.join(hooksDir, 'pre-push');
  const script = hookScript(vaultName);

  if (fs.existsSync(hookPath)) {
    const existing = fs.readFileSync(hookPath, 'utf-8');
    if (existing.includes(HOOK_MARKER)) {
      fs.writeFileSync(hookPath, script);
      fs.chmodSync(hookPath, '755');
      return { installed: true, updated: true };
    }
    return { installed: false, reason: 'pre-push hook already exists (not managed by devnexus)' };
  }

  fs.writeFileSync(hookPath, script);
  fs.chmodSync(hookPath, '755');
  rememberContract(repoAbsDir, vaultName);
  return { installed: true, updated: false };
}

export function installGitNexusHook(repoAbsDir) {
  const gitDir = path.join(repoAbsDir, '.git');
  if (!fs.existsSync(gitDir)) return { installed: false, reason: 'not a git repo' };

  const hooksDir = path.join(gitDir, 'hooks');
  if (!fs.existsSync(hooksDir)) {
    fs.mkdirSync(hooksDir, { recursive: true });
  }

  const hookPath = path.join(hooksDir, 'post-commit');
  const script = gitNexusHookScript();

  if (fs.existsSync(hookPath)) {
    const existing = fs.readFileSync(hookPath, 'utf-8');
    if (existing.includes(GITNEXUS_HOOK_MARKER)) {
      fs.writeFileSync(hookPath, script);
      fs.chmodSync(hookPath, '755');
      return { installed: true, updated: true };
    }
    return { installed: false, reason: 'post-commit hook already exists (not managed by devnexus)' };
  }

  fs.writeFileSync(hookPath, script);
  fs.chmodSync(hookPath, '755');
  return { installed: true, updated: false };
}

export function installGitNexusPostMergeHook(repoAbsDir) {
  const gitDir = path.join(repoAbsDir, '.git');
  if (!fs.existsSync(gitDir)) return { installed: false, reason: 'not a git repo' };

  const hooksDir = path.join(gitDir, 'hooks');
  if (!fs.existsSync(hooksDir)) {
    fs.mkdirSync(hooksDir, { recursive: true });
  }

  const hookPath = path.join(hooksDir, 'post-merge');
  const script = gitNexusPostMergeScript();

  if (fs.existsSync(hookPath)) {
    const existing = fs.readFileSync(hookPath, 'utf-8');
    if (existing.includes(GITNEXUS_POST_MERGE_MARKER)) {
      fs.writeFileSync(hookPath, script);
      fs.chmodSync(hookPath, '755');
      return { installed: true, updated: true };
    }
    return { installed: false, reason: 'post-merge hook already exists (not managed by devnexus)' };
  }

  fs.writeFileSync(hookPath, script);
  fs.chmodSync(hookPath, '755');
  return { installed: true, updated: false };
}
