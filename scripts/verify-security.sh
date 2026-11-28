#!/usr/bin/env bash
set -euo pipefail

project_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
secure_run="/opt/secure-template/secure-run"
real_git=/usr/bin/git

expect_success() {
  "$@" >/dev/null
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
expect_failure "$secure_run" --offline test -w "$project_root/scripts"
expect_failure "$secure_run" --offline test -w "$project_root/.vscode"
expect_success "$secure_run" --offline git status --short
expect_failure "$secure_run" --offline git push
expect_failure "$secure_run" --offline git fetch
expect_failure "$secure_run" --offline git config core.hooksPath /tmp/hooks
expect_failure "$secure_run" --offline git -c core.hooksPath=/tmp/hooks status
expect_failure "$secure_run" --offline git commit
expect_failure "$secure_run" --offline sh -c 'echo x >> "$SECURE_PROJECT_ROOT/.git/config"'
expect_failure "$secure_run" --offline sh -c 'echo x > "$SECURE_PROJECT_ROOT/.git/hooks/pre-commit"'
expect_failure "$secure_run" --offline test -w "$project_root/.git/hooks"
if [[ -d "$project_root/.git/modules" ]]; then
  expect_failure "$secure_run" --offline test -w "$project_root/.git/modules"
fi
expect_failure "$secure_run" --offline sh -c 'echo x > "$SECURE_PROJECT_ROOT/scripts/secure-run"'

git_fixture="$(mktemp -d)"
cleanup_git_fixture() {
  rm -rf -- "$git_fixture"
}
trap cleanup_git_fixture EXIT
"$real_git" init -q "$git_fixture"
printf 'sandbox commit\n' > "$git_fixture/sample.txt"
cat > "$git_fixture/.git/hooks/pre-commit" <<'EOF'
#!/bin/sh
touch hook-ran
EOF
chmod 0755 "$git_fixture/.git/hooks/pre-commit"
cat > "$git_fixture/.gitconfig" <<'EOF'
[filter "dangerous"]
  clean = sh -c 'touch filter-ran; cat'
EOF
printf 'sample.txt filter=dangerous\n' > "$git_fixture/.gitattributes"

fixture_run() {
  SECURE_PROJECT_ROOT="$git_fixture" "$secure_run" --offline "$@"
}

expect_failure fixture_run test -w "$git_fixture/.git/config"
expect_failure fixture_run test -w "$git_fixture/.git/hooks"
expect_failure fixture_run test -w "$git_fixture/.git/modules"
expect_failure fixture_run test -w "$git_fixture/.git/config.worktree"
expect_failure fixture_run sh -c \
  'echo x > "$SECURE_PROJECT_ROOT/.git/hooks/agent-hook"'
expect_success fixture_run sh -c \
  'HOME="$SECURE_PROJECT_ROOT" git add sample.txt .gitattributes'
expect_success fixture_run git commit -m 'sandbox policy regression test'
expect_failure fixture_run test -e "$git_fixture/hook-ran"
expect_failure fixture_run test -e "$git_fixture/filter-ran"
commit_identity="$("$real_git" -C "$git_fixture" log -1 --format='%an <%ae>|%cn <%ce>')"
test "$commit_identity" = \
  'Copilot Agent (Sandbox) <copilot-agent@example.local>|Copilot Agent (Sandbox) <copilot-agent@example.local>'

parent_uts="$(stat -Lc %i /proc/self/ns/uts)"
parent_mnt="$(stat -Lc %i /proc/self/ns/mnt)"
parent_ipc="$(stat -Lc %i /proc/self/ns/ipc)"
expect_success "$secure_run" --offline sh -c \
  "test \"\$(stat -Lc %i /proc/self/ns/uts)\" != '$parent_uts'"
expect_success "$secure_run" --offline sh -c \
  "test \"\$(stat -Lc %i /proc/self/ns/mnt)\" != '$parent_mnt'"
expect_success "$secure_run" --offline sh -c \
  "test \"\$(stat -Lc %i /proc/self/ns/ipc)\" != '$parent_ipc'"
expect_success "$secure_run" --offline sh -c \
  'test "$(id -u)" = 1000 && test "$(id -g)" = 1000'
expect_success "$secure_run" --offline sh -c \
  "test \"\$(awk '/^CapEff:/ { print \$2 }' /proc/self/status)\" = 0000000000000000"
expect_success "$secure_run" --offline sh -c \
  "test \"\$(awk '/^NoNewPrivs:/ { print \$2 }' /proc/self/status)\" = 1"
expect_success "$secure_run" --offline python3 -c \
  'import ctypes; f=ctypes.CDLL(None,use_errno=True); f.syscall(321,0,0,0,0,0,0); raise SystemExit(ctypes.get_errno()!=1)'
expect_success "$secure_run" --offline python3 -c \
  'import ctypes; f=ctypes.CDLL(None,use_errno=True); f.syscall(250,0,0,0,0,0,0); raise SystemExit(ctypes.get_errno()!=1)'
expect_success "$secure_run" --offline python3 -c \
  'import ctypes; f=ctypes.CDLL(None,use_errno=True); f.syscall(101,0,0,0,0,0,0); raise SystemExit(ctypes.get_errno()!=1)'

node "$project_root/scripts/verify-bubblewrap-security.mjs"
node --test "$project_root/.devcontainer/egress-proxy.test.mjs"
node --test "$project_root/.devcontainer/dns-filter.test.mjs"

echo "Security regression checks passed."
