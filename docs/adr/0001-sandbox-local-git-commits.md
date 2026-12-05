# ADR 0001: Sandbox-local Git commits

## Status

Accepted

## Context

The secure runners previously mounted the complete `.git` directory read-only.
This protected Git metadata, but prevented users from staging changes and
creating reviewable local commits in the sandbox.

The environment already permits changes to normal project files. Allowing
local commits therefore requires only a controlled expansion of writable
Git state, while preserving the boundaries for configuration, hooks,
submodules, credentials, Docker access, and network traffic.

## Decision

- Bind the `.git` directory read-write in `secure-run` and
  `local-secure-run.sh`.
- Overlay `.git/config`, `.git/config.worktree`, `.git/hooks`, and
  `.git/modules` as read-only. Existing paths are bound read-only; missing
  paths receive read-only temporary mounts.
- Reject linked worktrees, whose `.git` file points outside the visible
  workspace.
- Place a trusted Git policy ahead of `/usr/bin` in the sandbox PATH.
- Permit normal review operations (`status`, `diff`, `log`, `show`) and branch
  listing through the Agent-visible wrapper.
- Reject `add` and `commit` through the Agent-visible wrapper. A human may use
  the explicitly reviewed absolute `/usr/bin/git` workflow for a local commit.
- Reject remote, configuration, submodule, history-rewriting, unrestricted
  branch/checkout, signing, author override, and global configuration options.
- Set a descriptive sandbox author/committer identity and disable hooks,
  signing, and fsmonitor through the trusted Git environment.
- Keep `git add`, `git commit`, and `git push` out of Agent auto-approval.
- Keep the repository instruction that the Copilot Agent must not execute
  commits or pushes.

The Git policy is an accident-prevention layer, not a complete security
boundary. An interactive shell can still invoke `/usr/bin/git` or another
program, and the OS cannot distinguish a human-initiated Agent terminal
process from another process running as the same sandbox user. The primary
controls remain no Git credentials, no Docker socket, non-root execution,
namespace isolation, and the internal-only Docker network with an allowlisted
egress proxy.

## Consequences

- Human users can create persistent local commits without rebuilding the
  sandbox.
- Agent-visible PATH-based Git operations cannot stage or commit unless the
  Agent bypasses the trusted wrapper.
- Arbitrary processes with sandbox access can still damage refs, objects,
  the index, reflogs, or Git history because those locations are writable.
- The sandbox author name is descriptive and is not proof of identity.
- Existing host-side Git settings, source-controlled attributes, filters,
  and direct `/usr/bin/git` use require human review.
- Linked worktrees are unsupported until a separately reviewed mount model
  is implemented.

## Alternatives considered

1. Keep all `.git` metadata read-only.
   Rejected because it prevents local commits.
2. Keep `.git` read-only and commit through a copy-on-write history.
   Rejected because it requires a separate synchronization and merge model.
3. Rely only on a Git subcommand wrapper.
   Rejected because an interactive shell can bypass the wrapper.

## Reconsideration

Revisit this decision if signed commits, linked worktrees, Agent-authorized
commits, stronger repository-integrity guarantees, or authenticated Git
credentials become requirements.
