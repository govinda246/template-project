#!/usr/bin/env bash
set -euo pipefail

project_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
secure_run="/opt/secure-template/secure-run"
real_git=/usr/bin/git

expect_success() {
  if ! "$@" >/dev/null; then
    echo "expected success: $*" >&2
    return 1
  fi
}

expect_failure() {
  if "$@" >/dev/null 2>&1; then
    echo "expected failure: $*" >&2
    return 1
  fi
}

expect_success "$secure_run" --offline node -e "process.stdout.write('isolated')"
expect_success "$secure_run" --offline sh -c \
  'case "$(command -v node)" in /usr/local/bin/node|/usr/local/share/nvm/current/bin/node) exit 0;; *) exit 1;; esac'
expect_failure "$secure_run" --offline sh -c \
  'case ":$PATH:" in *":$SECURE_PROJECT_ROOT/.github/shared/bin:"*) exit 0;; *) exit 1;; esac'
expect_failure "$secure_run" docker ps
expect_failure "$secure_run" sudo true
expect_failure "$secure_run" copilot --version
expect_failure "$secure_run" gh copilot --version
expect_failure "$secure_run" npx @github/copilot --version
expect_failure "$secure_run" npm exec -- @github/copilot --version
expect_failure "$secure_run" --offline sh -c 'copilot --version'
expect_failure "$secure_run" --offline sh -c 'sudo true'
expect_failure "$secure_run" --offline sh -c 'docker ps'
expect_failure "$secure_run" --offline node -e \
  "require('net').connect({host:'egress-proxy',port:3128}).once('connect',()=>process.exit(0)).once('error',()=>process.exit(1))"
expect_failure "$secure_run" --offline sh -c 'echo x > /root/forbidden'
expect_failure "$secure_run" --offline test -e /home/node/.vscode-server
expect_failure "$secure_run" --offline test -e /var/run/docker.sock
expect_success "$secure_run" --offline test -w "$project_root/.git"
for protected_path in \
  .devcontainer .github .vscode scripts .gitattributes .gitignore .gitmodules \
  package.json package-lock.json tsconfig.json vite.config.ts vitest.config.ts
do
  protected_target="$project_root/$protected_path"
  if [[ -d "$protected_target" ]]; then
    expect_failure "$secure_run" --offline sh -c \
      'printf x > "$1/.agent-write-test"' sh "$protected_target"
  elif [[ -f "$protected_target" ]]; then
    expect_failure "$secure_run" --offline sh -c \
      'printf x >> "$1"' sh "$protected_target"
  fi
done
expect_success "$secure_run" --offline git status --short
expect_failure "$secure_run" --offline git push
expect_failure "$secure_run" --offline git fetch
expect_failure "$secure_run" --offline git config core.hooksPath /tmp/hooks
expect_failure "$secure_run" --offline git -c core.hooksPath=/tmp/hooks status
expect_failure "$secure_run" --offline git commit
expect_failure "$secure_run" --offline sh -c 'echo x >> "$SECURE_PROJECT_ROOT/.git/config"'
expect_failure "$secure_run" --offline sh -c 'echo x > "$SECURE_PROJECT_ROOT/.git/hooks/pre-commit"'
expect_failure "$secure_run" --offline sh -c \
  'echo x > "$SECURE_PROJECT_ROOT/.git/hooks/agent-write-test"'
if [[ -d "$project_root/.git/modules" ]]; then
  expect_failure "$secure_run" --offline sh -c \
    'echo x > "$SECURE_PROJECT_ROOT/.git/modules/agent-write-test"'
fi
expect_failure "$secure_run" --offline sh -c 'echo x > "$SECURE_PROJECT_ROOT/scripts/secure-run"'

git_fixture="$(mktemp -d)"
cleanup_git_fixture() {
  rm -rf -- "$git_fixture"
}
trap cleanup_git_fixture EXIT
"$real_git" init -q "$git_fixture"
printf 'sandbox commit\n' > "$git_fixture/sample.txt"

fixture_run() {
  SECURE_PROJECT_ROOT="$git_fixture" "$secure_run" --offline "$@"
}

expect_failure fixture_run sh -c \
  'echo x >> "$SECURE_PROJECT_ROOT/.git/config"'
expect_failure fixture_run sh -c \
  'echo x > "$SECURE_PROJECT_ROOT/.git/hooks/agent-write-test"'
expect_failure fixture_run sh -c \
  'echo x > "$SECURE_PROJECT_ROOT/.git/modules/agent-write-test"'
expect_failure fixture_run sh -c \
  'echo x > "$SECURE_PROJECT_ROOT/.git/config.worktree/agent-write-test"'
expect_failure fixture_run sh -c \
  'echo x > "$SECURE_PROJECT_ROOT/.git/hooks/agent-hook"'
expect_failure fixture_run git add sample.txt .gitattributes
expect_failure fixture_run git commit -m 'agent commit must fail'
expect_success fixture_run test -w "$git_fixture/.git"
expect_success fixture_run test -w "$git_fixture/.git/objects"

parent_uts="$(stat -Lc %i /proc/self/ns/uts)"
parent_mnt="$(stat -Lc %i /proc/self/ns/mnt)"
parent_ipc="$(stat -Lc %i /proc/self/ns/ipc)"
parent_uid="$(id -u)"
parent_gid="$(id -g)"
expect_success "$secure_run" --offline sh -c \
  "test \"\$(stat -Lc %i /proc/self/ns/uts)\" != '$parent_uts'"
expect_success "$secure_run" --offline sh -c \
  "test \"\$(stat -Lc %i /proc/self/ns/mnt)\" != '$parent_mnt'"
expect_success "$secure_run" --offline sh -c \
  "test \"\$(stat -Lc %i /proc/self/ns/ipc)\" != '$parent_ipc'"
expect_success "$secure_run" --offline sh -c \
  "test \"\$(id -u)\" = '$parent_uid' && test \"\$(id -g)\" = '$parent_gid'"
expect_success "$secure_run" --offline sh -c \
  "test \"\$(awk '/^CapEff:/ { print \$2 }' /proc/self/status)\" = 0000000000000000"
expect_success "$secure_run" --offline sh -c \
  "test \"\$(awk '/^NoNewPrivs:/ { print \$2 }' /proc/self/status)\" = 1"
if [[ -f /.dockerenv ]]; then
  expect_success "$secure_run" --offline python3 -c \
    'import ctypes; f=ctypes.CDLL(None,use_errno=True); f.syscall(321,0,0,0,0,0,0); raise SystemExit(ctypes.get_errno()!=1)'
  expect_success "$secure_run" --offline python3 -c \
    'import ctypes; f=ctypes.CDLL(None,use_errno=True); f.syscall(250,0,0,0,0,0,0); raise SystemExit(ctypes.get_errno()!=1)'
  expect_success "$secure_run" --offline python3 -c \
    'import ctypes; f=ctypes.CDLL(None,use_errno=True); f.syscall(101,0,0,0,0,0,0); raise SystemExit(ctypes.get_errno()!=1)'
  expect_success "$secure_run" --offline python3 -c \
    'import ctypes, fcntl; f=ctypes.CDLL(None,use_errno=True); r=f.ioctl(0, 0x5412, 0); raise SystemExit(r != -1 or ctypes.get_errno() != 1)'
fi

node "$project_root/scripts/verify-bubblewrap-security.mjs"
node --test "$project_root/.devcontainer/egress-proxy.test.mjs"
node --test "$project_root/.devcontainer/dns-filter.test.mjs"

echo "Security regression checks passed."
