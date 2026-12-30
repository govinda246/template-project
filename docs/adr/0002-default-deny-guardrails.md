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
- Repository-configured `core.fsmonitor` is disabled through command-scope Git
  environment variables.
- Dev Containers keeps forwarding the host's HTTPS Git credentials so a human
  can push from VS Code Source Control. Blocking them was tried and reverted:
  it broke that workflow, and a process running arbitrary code could undo the
  environment override. The SSH agent is not forwarded.
- A root-owned integrity scanner reports planted indirections and
  configuration at container start and in CI.
- The egress proxy requires a matching TLS SNI and a public upstream address.

## Consequences

- Terminals can no longer write root-level files; use the editor.
- Committing from a container terminal requires the "git write" profile.
  VS Code Source Control runs outside the sandbox and can commit and push.
- Unsandboxed processes in the container, including extensions and the
  configuration files they load, can use the forwarded Git credentials.
  Protect `main` on GitHub against force pushes and deletion.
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

Revisit when VS Code changes its approval matching, when credential forwarding
can be limited to human actions, when linked worktrees become a requirement, or
when `Initialize project` can run without writing `.devcontainer` from inside
the container.
