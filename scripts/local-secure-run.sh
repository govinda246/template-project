#!/usr/bin/env bash
set -euo pipefail

# This runner is for WSL-based local development without Docker.
# Network access is denied by default; online access must be explicitly requested.

if [[ $# -lt 2 || ${1:-} != "--project-path" ]]; then
  echo "usage: local-secure-run.sh --project-path PATH [--offline|--online] COMMAND [ARG...]" >&2
  exit 64
fi

project_root="$2"
shift 2

if [[ ! -d "$project_root" ]]; then
  echo "local-secure-run: project path does not exist: $project_root" >&2
  exit 66
fi
project_root="$(cd -- "$project_root" && pwd -P)"
runner_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
path_prefix=/secure-template:/usr/local/bin
if [[ ! -f "$runner_root/git-policy" || ! -f "$runner_root/git-policy.mjs" ]]; then
  echo "local-secure-run: trusted Git policy files are missing from $runner_root" >&2
  exit 69
fi

network_args=(--unshare-net)
if [[ ${1:-} == "--offline" ]]; then
  shift
elif [[ ${1:-} == "--online" ]]; then
  network_args=()
  echo "local-secure-run: WARNING: network access is enabled without an egress allowlist" >&2
  shift
fi

git_write=false
interactive=false
while [[ ${1:-} == "--git-write" || ${1:-} == "--interactive" ]]; do
  if [[ $1 == "--git-write" ]]; then
    git_write=true
  else
    interactive=true
  fi
  shift
done

if [[ $# -eq 0 ]]; then
  echo "local-secure-run: command is required" >&2
  exit 64
fi

command_name="$(basename -- "$1")"
case "$command_name" in
  bwrap|docker|podman|sudo|su|mount|umount|pivot_root|unshare|nsenter|iptables|nft|ip|slirp4netns|ssh|scp|copilot|copilot-cli|github-copilot-cli)
    echo "local-secure-run: dangerous command '$command_name' is not permitted" >&2
    exit 126
    ;;
esac

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "local-secure-run: Node.js 26.x and npm 11.x must be installed in WSL." >&2
  echo "local-secure-run: Use the Dev Container when an isolated package runtime is required." >&2
  exit 69
fi

actual_node="$(node --version)"
actual_npm="$(npm --version)"
if [[ "$actual_node" != v26.* || "$actual_npm" != 11.* ]]; then
  echo "local-secure-run: expected Node.js 26.x and npm 11.x in WSL." >&2
  exit 65
fi

home_dir="${TMPDIR:-/tmp}/local-secure-home-${UID}"
cache_dir="$home_dir/.cache"
mkdir -p "$home_dir" "$cache_dir"
policy_dir="$home_dir/policy"
mkdir -p "$policy_dir"
cp "$runner_root/git-policy" "$policy_dir/git"
cp "$runner_root/git-policy.mjs" "$policy_dir/git-policy.mjs"
chmod 0755 "$policy_dir/git"
chmod 0644 "$policy_dir/git-policy.mjs"

# プロジェクトは原則読み取り専用。ここに列挙した場所だけを書き込み可能にする。
writable_dirs=(src test tests public docs dist tmp coverage)
if [[ "$interactive" == true ]]; then
  writable_dirs+=(node_modules)
else
  writable_dirs+=(node_modules/.vite node_modules/.vite-temp)
fi
for path in "${writable_dirs[@]}" node_modules; do
  if [[ -L "$project_root/$path" ]]; then
    echo "local-secure-run: writable path '$path' must not be a symlink" >&2
    exit 73
  fi
done
mkdir -p "$project_root/node_modules/.vite" "$project_root/node_modules/.vite-temp" \
  "$project_root/dist" "$project_root/tmp"

readonly_dirs=(
  /bin
  /etc
  /lib
  /lib64
  /opt
  /sbin
  /usr
)

args=(
  --die-with-parent
  --new-session
  --unshare-user
  --unshare-pid
  --unshare-ipc
  --unshare-uts
  --clearenv
  --proc /proc
  --dev /dev
  --tmpfs /tmp
  --tmpfs /run
)

for path in "${readonly_dirs[@]}"; do
  if [[ -e "$path" ]]; then
    args+=(--ro-bind "$path" "$path")
  fi
done

args+=(
  --tmpfs /home/local-sandbox
  --dir /home/local-sandbox/.cache
  --bind "$cache_dir" /home/local-sandbox/.cache
  --ro-bind "$project_root" /workspace
  --chdir /workspace
  --setenv HOME /home/local-sandbox
  --setenv USER "$USER"
  --setenv LOGNAME "$USER"
  --setenv SECURE_PROJECT_ROOT /workspace
  --setenv PATH "$path_prefix:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin"
  --setenv SHELL /bin/bash
  --setenv LANG C.UTF-8
  --setenv GIT_POLICY_MODULE /secure-template/git-policy.mjs
  --setenv NO_PROXY localhost,127.0.0.1
  --dir /secure-template
  --ro-bind "$policy_dir/git" /secure-template/git
  --ro-bind "$policy_dir/git-policy.mjs" /secure-template/git-policy.mjs
)

for path in "${writable_dirs[@]}"; do
  if [[ -d "$project_root/$path" ]]; then
    args+=(--bind "$project_root/$path" "/workspace/$path")
  fi
done

git_dir="$project_root/.git"
if [[ -L "$git_dir" || ( -e "$git_dir" && ! -d "$git_dir" ) ]]; then
  echo "local-secure-run: linked worktrees with a .git file are not supported" >&2
  exit 73
fi
if [[ -d "$git_dir" ]]; then
  git_dir_real="$(cd -- "$git_dir" && pwd -P)"
  if [[ "$git_dir_real" != "$git_dir" ]]; then
    echo "local-secure-run: .git must resolve inside the project root" >&2
    exit 73
  fi
  if [[ ! -f "$git_dir/config" || -L "$git_dir/config" ]]; then
    echo "local-secure-run: .git/config must be a regular file" >&2
    exit 73
  fi
  for path in config.worktree hooks info modules; do
    if [[ -L "$git_dir/$path" ]]; then
      echo "local-secure-run: .git/$path must not be a symlink" >&2
      exit 73
    fi
  done
  for path in commondir gitdir worktrees objects/info/alternates; do
    if [[ -e "$git_dir/$path" || -L "$git_dir/$path" ]]; then
      echo "local-secure-run: Git metadata indirection $path is not supported" >&2
      exit 73
    fi
  done
  if [[ "$git_write" == true ]]; then
    args+=(--bind "$git_dir" /workspace/.git)
    for path in config config.worktree hooks info modules; do
      source_path="$git_dir/$path"
      if [[ -e "$source_path" ]]; then
        args+=(--ro-bind "$source_path" "/workspace/.git/$path")
      else
        args+=(--tmpfs "/workspace/.git/$path" --remount-ro "/workspace/.git/$path")
      fi
    done
  else
    args+=(--setenv GIT_OPTIONAL_LOCKS 0)
  fi
fi

exec bwrap "${network_args[@]}" "${args[@]}" -- "$@"
