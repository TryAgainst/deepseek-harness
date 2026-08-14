# Agent Note: A commit-only git tool gated by AI review and human approval

Status: implemented

English | [中文](2026-08-14-git-commit-tool.zh.md)

## Problem

An agent that writes code reaches for `tool-bash` to run `git add` and `git commit`, so a commit is one shell command among many: no branch guard, no review, no human gate, and nothing stops the same shell from merging or pushing. The requested `git_commit` tool must make a commit an explicit, gated operation — an agent can commit onto its own branch, but landing a branch must stay a pull-request concern it can never perform itself.

## Decision

Add `@deepseek-ai/dsh-tool-git-commit`, a model-facing tool that is commit-only. `git_commit(message, paths?)` resolves the session workspace from the caller agent's durable header, then runs six steps: guard the branch, stage, collect the diff, AI review, human approval, commit.

The gates are ordered cheapest-first and fail closed:

- **Branch guard.** `git rev-parse --abbrev-ref HEAD` is compared against the configured protected branches (`master`, `main` by default); a match rejects before anything is staged.
- **AI review.** When enabled and a `ctx.subagents` provider is mounted, a subagent reads `git diff --cached --no-color` (truncated to a bounded prefix) and must return `{ verdict: 'APPROVE' | 'REVISE', findings?: string[] }` through `outputSchema`. `REVISE` aborts; a missing provider skips this gate silently.
- **Human approval.** `ctx.approval.request(...)` is the mandatory final gate; no approval service or a non-`allowed-once` outcome rejects. The message travels through `git commit -F -` stdin, so shell quoting never touches it.

The tool never merges, pushes, or switches branches. All three seams — `ctx.shell`, `ctx.subagents`, `ctx.approval` — are consumed through `ctx.get`, so the review and approval gates degrade to their fail-closed defaults when absent rather than binding the tool's mount to their presence.

## Alternatives considered

**Fold review and approval into a bash-level git wrapper.** A shell wrapper is opaque to the harness and cannot reach `ctx.subagents` or `ctx.approval`; the gates would live outside every tool-level guarantee (schema, cancellation, audit) the harness already provides.

**Give the tool a merge/push mode.** The whole point of the feature is that landing stays out of the agent's reach; an escape hatch reintroduces the risk the gate exists to remove.

**Make the AI review mandatory.** A deployment with no subagent provider (or a headless one) would then lose the ability to commit entirely. The human gate is the invariant; the AI review is a best-effort first gate that strengthens it when available.

**Review the full diff without a bound.** Unbounded prompts are a token and prompt-injection liability. A byte cap keeps the reviewer prompt fixed-size at the cost of reviewing only the head of a very large change — the human gate remains the final authority.

## Consequences

- A commit is now a named tool call with a fixed contract and a render (`committed <sha> on <branch> (<n> files)`); every refusal surfaces as a distinct `Error` the model can react to.
- Agents can commit onto feature branches but can never land a protected branch, merge, or push through this tool.
- The staged diff is consumed by the review subagent, not the parent context; only the commit summary stays in parent history.
- The tool is a pure consumer of three host services and provides nothing, so it mounts in the standard preset without a realm.
- Tests pin the success path against a real temporary git repository plus the two refusal paths (protected branch, blank message), the AI `REVISE` and review-absent paths, and the fail-closed approval paths (rejected, no service).
