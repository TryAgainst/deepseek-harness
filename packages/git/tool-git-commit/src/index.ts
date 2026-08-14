/**
 * Model-facing git commit tool: stages and commits changes on a non-protected
 * branch, gated by an optional AI review (a subagent reading the staged diff)
 * and a mandatory human approval. It deliberately refuses to merge or to touch
 * a protected branch — landing onto `master`/`main` stays a pull-request
 * concern, never something an agent performs by itself.
 *
 * The tool consumes three capability seams, each optional where noted:
 * `ctx.shell` runs the git commands, `ctx.subagents` provides the AI review
 * (skipped when unavailable), and `ctx.approval` is the human gate (required —
 * a commit without an approval service fails closed).
 * @module @deepseek-ai/dsh-tool-git-commit
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ObjectJsonSchema, ToolResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { CallId } from '@deepseek-ai/dsh-llm'
import type { ShellRunResult } from '@deepseek-ai/dsh-shell'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-user-approval'

export const name = 'tool-git-commit'
export const inject = ['tools', 'shell']

/** Default branches an agent may never commit onto. */
const DEFAULT_PROTECTED_BRANCHES = ['master', 'main']

/** Subagent provider used for the AI review, defaulting to the in-process spawn provider. */
const DEFAULT_REVIEW_PROVIDER = 'spawn'

/** Upper bound on the staged diff handed to the AI reviewer. */
const DEFAULT_DIFF_MAX_BYTES = 100_000

/** Configuration for the git commit tool. */
export interface Config {
  /** Branch names the tool refuses to commit onto (default `master`, `main`). */
  protectedBranches?: string[]
  /** Whether to run the subagent AI review before the human approval (default true). */
  enableAiReview?: boolean
  /** `ctx.subagents` provider name for the AI review (default `spawn`). */
  reviewProvider?: string
  /** Upper bound in bytes on the staged diff sent to the AI reviewer. */
  diffMaxBytes?: number
}

/** Runtime configuration schema for the git commit tool plugin. */
export const Config: z<Config> = z.object({
  protectedBranches: z.array(z.string()).default(DEFAULT_PROTECTED_BRANCHES),
  enableAiReview: z.boolean().default(true),
  reviewProvider: z.string().default(DEFAULT_REVIEW_PROVIDER),
  diffMaxBytes: z.natural().min(1).default(DEFAULT_DIFF_MAX_BYTES),
})

/** Parsed tool args; execute validates value constraints absent from ParameterSchemaSpec. */
interface GitCommitArgs {
  message: string
  paths?: string[]
}

/** The structured output schema the AI reviewer is asked to satisfy. */
const REVIEW_OUTPUT_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['APPROVE', 'REVISE'] },
    findings: { type: 'array', items: { type: 'string' } },
  },
  required: ['verdict'],
}

/** Canonical successful result. */
interface GitCommitOutput {
  commit: string
  branch: string
  filesChanged: number
}

/** Escape one argument for a POSIX shell single-quoted token. */
function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`
}

/**
 * Run one git command in the given workdir and return its complete stdout, or
 * throw on a non-zero exit. `stdin`, when given, is written to the command's
 * stdin before it is closed.
 * @param ctx - Cordis context carrying the shell executor.
 * @param workdir - working directory the git command runs in.
 * @param signal - caller cancellation forwarded to the executor.
 * @param args - git argv after the `git` binary.
 * @param stdin - optional bytes written to the command's stdin.
 * @param stdoutMaxBytes - optional stdout capture budget for this call.
 * @returns the command's full stdout text.
 */
async function runGit(
  ctx: Context,
  workdir: string,
  signal: AbortSignal,
  args: string[],
  stdin?: string,
  stdoutMaxBytes?: number,
): Promise<string> {
  const command = ['git', ...args.map(shellQuote)].join(' ')
  const result: ShellRunResult = await ctx.shell.run(ctx.shell.resolve({
    command,
    workdir,
    signal,
    ...stdin !== undefined ? { stdin } : {},
    ...stdoutMaxBytes !== undefined ? { stdoutMaxBytes } : {},
  }))
  if (result.aborted) {
    const error = new Error('git command aborted')
    error.name = 'AbortError'
    throw error
  }
  if (result.exitCode !== 0) {
    const detail = result.stderr.text.trim() || result.stdout.text.trim()
    throw new Error(`git ${args[0]} failed: ${detail}`)
  }
  return result.stdout.text
}

/**
 * Read the current branch name. `git branch --show-current` resolves a normal
 * or unborn branch and prints nothing on a detached HEAD; the empty result is
 * mapped to `HEAD`, which is never a protected name, so the caller's
 * protected-branch check lets a detached checkout through to the ordinary
 * nothing-staged / commit path.
 * @returns the current branch name, trimmed (or `HEAD` when detached).
 */
async function currentBranch(ctx: Context, workdir: string, signal: AbortSignal): Promise<string> {
  const name = (await runGit(ctx, workdir, signal, ['branch', '--show-current'])).trim()
  return name.length > 0 ? name : 'HEAD'
}

/**
 * The staged diff, truncated to a bounded prefix so the AI review prompt stays
 * a fixed size. The commit itself never truncates — only the review view does.
 */
async function stagedDiff(ctx: Context, workdir: string, signal: AbortSignal, maxBytes: number): Promise<string> {
  const diff = await runGit(ctx, workdir, signal, ['diff', '--cached', '--no-color'], undefined, maxBytes)
  const truncated = Buffer.byteLength(diff, 'utf8') > maxBytes
  return truncated ? `${diff.slice(0, maxBytes)}\n[diff truncated to ${maxBytes} bytes]` : diff
}

/** Build the reviewer prompt around one staged diff. */
function reviewPrompt(diff: string): string {
  return 'You are an adversarial reviewer for a pending git commit. '
    + 'Read the staged diff below and identify concrete problems: bugs, security issues, '
    + 'secrets, incomplete changes, broken builds, or anything else that should block the commit. '
    + 'Be specific and concise.\n\n'
    + `<staged_diff>\n${diff}\n</staged_diff>\n\n`
    + 'If the changes are sound enough to commit, set `verdict` to "APPROVE". '
    + 'If they have material problems, set `verdict` to "REVISE" and put one finding per element of `findings`.'
}

/**
 * Run the optional AI review through a subagent. Returns `undefined` when the
 * review is disabled or no subagent provider is available (the human approval
 * remains the final gate), and throws when an available reviewer returns
 * REVISE or fails to produce a usable verdict.
 */
async function aiReview(
  ctx: Context,
  agent: Agent,
  signal: AbortSignal,
  diff: string,
  provider: string,
): Promise<void> {
  const subagents = ctx.get('subagents')
  if (subagents === undefined || subagents.getProvider(provider) === undefined) return
  const run = await subagents.start(provider, {
    prompt: [{ type: 'text', text: reviewPrompt(diff) }],
    parent: agent,
    signal,
    outputSchema: REVIEW_OUTPUT_SCHEMA,
  })
  try {
    const result = await run.result
    if (result.stopReason !== 'completed') {
      throw new Error(`AI review did not complete (${result.stopReason})`)
    }
    const verdict = result.structured as { verdict?: string; findings?: string[] } | undefined
    if (verdict === undefined || (verdict.verdict !== 'APPROVE' && verdict.verdict !== 'REVISE')) {
      throw new Error('AI review returned no usable verdict')
    }
    if (verdict.verdict === 'REVISE') {
      const findings = verdict.findings?.filter(finding => finding.trim().length > 0) ?? []
      throw new Error(`AI review requested changes${findings.length > 0 ? `: ${findings.join('; ')}` : ''}`)
    }
  } finally {
    await run.dispose()
  }
}

/**
 * Ask the human to approve the commit. Fails closed when no approval service
 * is mounted, so a commit is never performed without a human gate.
 */
async function humanApproval(
  ctx: Context,
  agent: Agent,
  callId: CallId,
  signal: AbortSignal,
  summary: string,
): Promise<void> {
  const approval = ctx.get('approval')
  if (approval === undefined) {
    throw new Error('git_commit requires an approval service to gate commits; none is mounted')
  }
  const outcome = await approval.request({
    agent,
    toolName: 'git_commit',
    callId,
    reason: summary,
    signal,
  })
  if (outcome !== 'allowed-once') {
    throw new Error(`commit not approved (${outcome})`)
  }
}

/** Validate hand-checked constraints the schema DSL cannot express. */
function validateArgs(args: GitCommitArgs): void {
  if (args.message.trim().length === 0) {
    throw new Error('invalid message: expected a non-empty commit message')
  }
  if (args.paths !== undefined && (args.paths.length === 0 || args.paths.some(path => path.trim().length === 0))) {
    throw new Error('invalid paths: expected one or more non-empty paths')
  }
}

const DESCRIPTION = 'Stage and commit changes on the current (non-protected) branch. '
  + 'The commit is gated by an AI review of the staged diff and a mandatory human approval. '
  + 'This tool never merges or pushes, and it refuses to commit onto a protected branch '
  + '(such as master or main) — landing there must go through a pull request.'

/** The caller agent, or a descriptive error when the call is not agent-bound. */
function requireAgent(exec: ToolRunContext): Agent {
  if (exec.agent === undefined) {
    throw new Error('git_commit requires a caller agent to resolve the workspace')
  }
  return exec.agent
}

/** The session's workspace directory, from the caller agent's durable header. */
function sessionWorkdir(exec: ToolRunContext): string {
  const cwd = requireAgent(exec).session.header.cwd
  if (cwd === undefined) {
    throw new Error('git_commit requires a session workspace (no cwd on the session header)')
  }
  return cwd
}

export function apply(ctx: Context, config: Config = {}): void {
  const protectedBranches = new Set(config.protectedBranches ?? DEFAULT_PROTECTED_BRANCHES)
  const enableAiReview = config.enableAiReview ?? true
  const reviewProvider = config.reviewProvider ?? DEFAULT_REVIEW_PROVIDER
  const diffMaxBytes = config.diffMaxBytes ?? DEFAULT_DIFF_MAX_BYTES

  ctx.tools.register(defineTool({
    name: 'git_commit',
    description: DESCRIPTION,
    parameters: {
      message: {
        type: 'string',
        required: true,
        description: 'The commit message, written as a conventional commit (type, scope, subject).',
      },
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional paths to stage; omit to stage all changes. Each path is relative to the workspace root.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          commit: { type: 'string', required: true },
          branch: { type: 'string', required: true },
          filesChanged: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `committed ${value.commit} on ${value.branch} (${value.filesChanged} file${value.filesChanged === 1 ? '' : 's'})`,
      }],
    },
    presentCall: args => ({
      card: 'generic',
      title: 'git commit',
      kind: 'execute',
      content: [{ type: 'text', text: args.message }],
    }),
    presentResult: (_args: unknown, result: ToolResult) => result.isError
      ? undefined
      : { card: 'generic', title: 'git commit', content: result.content },
    async execute(args: GitCommitArgs, exec) {
      validateArgs(args)
      const agent = requireAgent(exec)
      const workdir = sessionWorkdir(exec)
      const branch = await currentBranch(ctx, workdir, exec.signal)
      if (protectedBranches.has(branch)) {
        throw new Error(`refusing to commit onto protected branch "${branch}"; land through a pull request instead`)
      }
      if (args.paths !== undefined) {
        await runGit(ctx, workdir, exec.signal, ['add', '--', ...args.paths])
      } else {
        await runGit(ctx, workdir, exec.signal, ['add', '-A'])
      }
      // Count exactly the files about to be committed; `git status --porcelain`
      // would also list still-unstaged paths and overcount the commit.
      const staged = await runGit(ctx, workdir, exec.signal, ['diff', '--cached', '--name-only'])
      const filesChanged = staged.trim().split('\n').filter(line => line.length > 0).length
      if (filesChanged === 0) {
        throw new Error('nothing staged to commit')
      }
      if (enableAiReview) {
        const diff = await stagedDiff(ctx, workdir, exec.signal, diffMaxBytes)
        await aiReview(ctx, agent, exec.signal, diff, reviewProvider)
      }
      await humanApproval(ctx, agent, exec.callId, exec.signal, `commit ${filesChanged} file(s) on "${branch}": ${args.message}`)
      // The message travels through stdin, so shell quoting never touches it.
      await runGit(ctx, workdir, exec.signal, ['commit', '-F', '-'], args.message)
      const commit = (await runGit(ctx, workdir, exec.signal, ['rev-parse', 'HEAD'])).trim()
      const output: GitCommitOutput = { commit, branch, filesChanged }
      return output
    },
  }))
}
