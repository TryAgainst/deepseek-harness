# @deepseek-ai/dsh-tool-git-commit

English | [中文](README.zh.md)

A model-facing git commit tool. An agent asks for a commit with a message (and optional paths); the tool stages and commits on the current branch, but only after two gates: an independent subagent reviews the staged diff, and a human approves the commit. It never merges or pushes, and it refuses to touch a protected branch — landing onto `master`/`main` stays a pull-request concern.

## Workflow

`git_commit(message, paths?)` runs in the caller agent's session workspace (`agent.session.header.cwd`):

1. **Guard the branch** — read `HEAD`; reject a protected branch (`master`/`main` by default) before anything is staged.
2. **Stage** — `git add` the named paths, or everything (`git add -A`) when no paths are given.
3. **Collect the diff** — `git status --porcelain` (to count files and prove something is staged) and `git diff --cached --no-color`, truncated to a bounded prefix for the review prompt only.
4. **AI review** — spawn a subagent over the staged diff that must return `{ verdict: 'APPROVE' | 'REVISE', findings?: string[] }`. Skipped silently when disabled or no provider is mounted; a `REVISE` aborts the commit.
5. **Human approval** — `ctx.approval.request(...)`. Fails closed when no approval service is mounted or the human rejects.
6. **Commit** — the message travels through `git commit -F -` stdin, so shell quoting never touches it.

The gates are ordered so the cheaper, deterministic branch guard runs first and the human is only asked after the AI has already passed the diff.

## Config

| Key | Meaning |
|---|---|
| `protectedBranches` | Branch names the tool refuses to commit onto, default `['master', 'main']`. |
| `enableAiReview` | Run the subagent review before the human approval, default `true`. |
| `reviewProvider` | `ctx.subagents` provider name for the review, default `spawn`. |
| `diffMaxBytes` | Upper bound in bytes on the staged diff sent to the reviewer, default `100000`. |

## Model Experience

### Tool schema

#### What the model sees

A single `git_commit` tool with `message` (required, conventional commit) and `paths` (optional). The description states the gate order and the tool's refusals: it never merges or pushes and never commits onto a protected branch.

#### Token effect

Fixed schema cost; one short tool definition.

#### KV Cache effect

Prefix-stable while the tool name, description, and schema are unchanged.

### Result

#### What the model sees

Success renders `committed <sha> on <branch> (<n> files)`. Every refusal — protected branch, blank message, empty index, AI `REVISE`, rejected/unavailable approval — becomes `Error: <message>`, so the model sees why the commit did not happen.

#### Token effect

The commit hash and summary stay in parent history until compaction; the staged diff is consumed by the review subagent, not the parent.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix.

## Known Limitations and Deferred Work

- **The review is advisory, not comprehensive** — the reviewer sees a byte-bounded prefix of the staged diff, so a very large change is reviewed on its head only; the human gate remains the final authority.
- **No merge, push, or branch switching** — the tool is deliberately commit-only; landing a branch is a pull-request concern outside the agent's reach.
- **The reviewer provider is fixed per instance** — changing the reviewer transport is a config change, not a model choice.
