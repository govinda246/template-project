# ADR 0002: Default-deny guardrails for edits, mounts, and Git metadata

## Status

Accepted. Supersedes the "bind `.git` read-write" decision in ADR 0001; the
Agent Git policy and the human-commit requirement from ADR 0001 still apply.

## Context

A review found gaps between the documented controls and their behavior:

- VS Code approves any edit that matches no `chat.tools.edits.autoApprove`
  pattern, and a configured object replaces the built-in sensitive list. The
  previous allowlist therefore approved guardrail files such as `scripts/`.
- Plain terminal auto-approval keys are prefix matches, and built-in rules
  (`ls`, `cat`, `sed`, `git log`, ...) stay active unless disabled.
- A writable `.git` lets any sandboxed process create `.git/commondir`, which
  moves Git's configuration to an attacker-controlled directory. A later Git
  command outside the sandbox then runs `core.fsmonitor` from it. This was
  reproduced in a temporary repository.
- A writable project root lets a new `vite.config.js` take precedence over the
  protected `vite.config.ts`, or a new `.npmrc` inject options into npm.
- Dev Containers forwards host Git credentials into the container.

## Decision

- Edit auto-approval starts with `"**/*": false`, allows the content
  directories, then re-denies tool configuration and guardrail paths. The
  settings verifier simulates the matching instead of only comparing values.
- Terminal auto-approval uses anchored regular expressions and disables the
  built-in rules.
- The runners mount the project read-only and bind an explicit list of
  writable directories. One-shot runs cannot modify dependencies.
- `.git` is read-only unless `--git-write` is given. `.git/info` joins the
  paths that stay read-only in that mode.
- Forwarded credentials and repository-configured `core.fsmonitor` are
  disabled through command-scope Git environment variables.
- A root-owned integrity scanner reports planted indirections and
  configuration at container start and in CI.
- The egress proxy requires a matching TLS SNI and a public upstream address.

## Consequences

- Terminals can no longer write root-level files; use the editor.
- Committing inside the container requires the "git write" terminal profile.
- Authenticated Git operations, including private shared Agent repositories,
  are unavailable inside the container.
- `.devcontainer` is still writable by unsandboxed container processes and can
  run commands on the host at the next reopen or rebuild. Mounting it
  read-only was not adopted because `Initialize project` rewrites it.
- `.git/commondir` can still be created from a `--git-write` shell or another
  sandbox that allows `.git` writes; the scanner only detects it afterwards.
- CI runs the verifiers from the pull request itself. They catch mistakes, but
  a change under `scripts/` or `.github/` can weaken them, so it still needs
  Code Owner review.

## Alternatives considered

1. Extend the read-only denylist. Rejected: each new tool adds another
   configuration filename that the list would miss.
2. Remove `--git-write` and commit only on the host. Rejected: ADR 0001
   requires local commits.

## Reconsideration

Revisit when VS Code changes its approval matching, when authenticated Git or
linked worktrees become requirements, or when `Initialize project` can run
without writing `.devcontainer` from inside the container.
