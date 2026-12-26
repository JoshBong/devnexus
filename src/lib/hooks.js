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

function hookScript(vaultName) {
  return `#!/usr/bin/env bash
${HOOK_MARKER}
# Blocks push when API-related files changed without updating API_CONTRACTS.md
# To skip: git push --no-verify

CONTRACTS_FILE="../${vaultName}/API_CONTRACTS.md"
# The contract as it was at the last API push from this clone (or when this hook was installed), and the commit pushed
LAST_FILE="$(git rev-parse --git-dir)/devnexus-contract"

# Collect changed files across all refs being pushed
CHANGED=""
TIP=""
while read local_ref local_sha remote_ref remote_sha; do
  if [ "$local_sha" = "0000000000000000000000000000000000000000" ]; then
    continue
  fi
  if [ "$remote_sha" = "0000000000000000000000000000000000000000" ]; then
    BASE=$(git merge-base "$local_sha" main 2>/dev/null || git merge-base "$local_sha" master 2>/dev/null || echo "")
  else
    BASE="$remote_sha"
  fi
  if [ -n "$BASE" ]; then
    FILES=$(git diff --name-only "$BASE" "$local_sha" 2>/dev/null)
    if [ -n "$FILES" ]; then
      CHANGED="$CHANGED $FILES"
      TIP="$local_sha"
    fi
  fi
done

if [ -z "$CHANGED" ]; then
  exit 0
fi

# Check for API-related file changes (directory-based matching)
API_CHANGED=$(echo "$CHANGED" | tr ' ' '\\n' | grep -E "(^|/)(routes?|routers?|api|endpoints?|controllers?|schemas?)(/|$)" | grep -v "^$" | sort -u)

if [ -z "$API_CHANGED" ]; then
  exit 0
fi

# The contract lives in the vault, a repo of its own, so it never shows up in this push.
# Look at the file itself: did it change since the last API push from here?
contract_updated() {
  [ -f "$CONTRACTS_FILE" ] || return 1
  [ -f "$LAST_FILE" ] || return 0 # installed by an older devnexus: nothing to compare with yet, so start from here
  read -r last_hash last_tip < "$LAST_FILE"
  [ "$(git hash-object "$CONTRACTS_FILE")" != "$last_hash" ] && return 0
  # Same contract, but that push never reached the remote (rejected, then retried): still the same change
  [ "$last_tip" != "none" ] && [ -z "$(git branch -r --contains "$last_tip" 2>/dev/null)" ]
}

if ! contract_updated; then
  echo ""
  echo "devnexus: contract drift detected — push blocked"
  echo ""
  echo "API-related files changed:"
  echo "$API_CHANGED" | sed 's/^/  /'
  echo ""
  echo "Update $CONTRACTS_FILE then push again."
  echo "If no contract changed: git push --no-verify"
  echo ""
  exit 1
fi

echo "$(git hash-object "$CONTRACTS_FILE") $TIP" > "$LAST_FILE"
exit 0
`;
}

// Remember the contract as it is now, so the first API push has something to compare with.
function rememberContract(repoAbsDir, vaultName) {
  const contract = path.join(repoAbsDir, '..', vaultName, 'API_CONTRACTS.md');
  if (!fs.existsSync(contract)) return;
  const hash = execFileSync('git', ['hash-object', contract], { cwd: repoAbsDir, encoding: 'utf-8' }).trim();
  fs.writeFileSync(path.join(repoAbsDir, '.git', 'devnexus-contract'), `${hash} none\n`);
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
