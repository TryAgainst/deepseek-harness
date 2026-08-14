import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type {
  ResolvedSubagentStartRequest,
  SubagentCapabilities,
  SubagentProvider,
  SubagentResult,
  SubagentRun,
} from '@deepseek-ai/dsh-subagent'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as ToolGitCommit from '@deepseek-ai/dsh-tool-git-commit'

const dirs: string[] = []
const spillDir = mkdtempSync(join(tmpdir(), 'dsh-tool-git-commit-spec-'))

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Initialize a real temporary git repository on the named starting branch. */
function initRepo(branch: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-git-commit-'))
  dirs.push(dir)
  execFileSync('git', ['init', '-q', '-b', branch], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  return dir
}

/** A fake agent whose session header carries the workspace cwd and has an open turn. */
function makeAgent(ctx: Context, cwd: string): Agent {
  const events: Array<{ type: string; data?: Record<string, unknown> }> = [{ type: 'turn/start' }]
  const id = SessionId('git-commit-session')
  return {
    id,
    ctx: ctx.plugin(() => {}).ctx,
    session: {
      id,
      header: { version: 0, id, createdAt: 0, cwd },
      events,
      append: (type: string, data: Record<string, unknown>) => {
        const event = { type, data }
        events.push(event)
        return event
      },
    },
  } as unknown as Agent
}

const REVIEW_CAPABILITIES: SubagentCapabilities = {
  outputSchema: true,
  depthLimit: false,
  toolFilter: false,
  persona: false,
}

/** A subagent provider that returns a fixed verdict without reading the diff. */
class StubReviewProvider implements SubagentProvider {
  readonly inheritsParentContext = false
  readonly capabilities = REVIEW_CAPABILITIES
  startCount = 0
  lastPrompt = ''

  constructor(readonly name: string, private readonly outcome: SubagentResult) {}

  async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    this.startCount += 1
    const first = request.prompt[0]
    this.lastPrompt = first !== undefined && first.type === 'text' ? first.text : ''
    return {
      id: SessionId(`review:${this.name}:${this.startCount}`),
      localAgent: undefined,
      result: Promise.resolve(this.outcome),
      async dispose() {},
    }
  }
}

function approve(): SubagentResult {
  return { output: [{ type: 'text', text: 'looks good' }], structured: { verdict: 'APPROVE' }, stopReason: 'completed' }
}

function revise(findings: string[]): SubagentResult {
  return { output: [{ type: 'text', text: 'needs work' }], structured: { verdict: 'REVISE', findings }, stopReason: 'completed' }
}

interface Harness {
  ctx: Context
  provider: StubReviewProvider
}

async function setup(
  provider: StubReviewProvider,
  withApproval: boolean,
  registerProvider = true,
): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(LocalSubprocessRuntime)
  ;(ctx.subprocess as LocalSubprocessRuntime).internals = { spillDir }
  await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000 })
  if (registerProvider) ctx.subagents.registerProvider(provider)
  if (withApproval) await ctx.plugin(ApprovalService)
  await ctx.plugin(ToolGitCommit)
  return { ctx, provider }
}

let callCounter = 0
function call(ctx: Context, args: unknown, agent: Agent) {
  return ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId(`git-commit-call-${++callCounter}`),
    name: 'git_commit',
    arguments: args,
    agent,
  })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

describe('git_commit tool', () => {
  it('commits staged changes after an approving review and human approval', async () => {
    const dir = initRepo('feature')
    writeFileSync(join(dir, 'a.txt'), 'hello\n')
    const provider = new StubReviewProvider('spawn', approve())
    const { ctx } = await setup(provider, true)
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))

    const result = await call(ctx, { message: 'feat: add a.txt' }, makeAgent(ctx, dir))
    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({ branch: 'feature', filesChanged: 1 })
    const commit = (result.value as { commit: string }).commit
    expect(commit).toMatch(/^[0-9a-f]{40}$/)
    expect(provider.startCount).toBe(1)
    expect(provider.lastPrompt).toContain('hello')

    const log = execFileSync('git', ['log', '--oneline', '-1'], { cwd: dir, encoding: 'utf8' })
    expect(log).toContain('feat: add a.txt')
  })

  it('commits only the explicitly named paths when given', async () => {
    const dir = initRepo('feature')
    writeFileSync(join(dir, 'a.txt'), 'a\n')
    writeFileSync(join(dir, 'b.txt'), 'b\n')
    const provider = new StubReviewProvider('spawn', approve())
    const { ctx } = await setup(provider, true)
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))

    const result = await call(ctx, { message: 'feat: add a.txt', paths: ['a.txt'] }, makeAgent(ctx, dir))
    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({ filesChanged: 1 })
    const changed = execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: dir, encoding: 'utf8' })
    expect(changed).toContain('a.txt')
    expect(changed).not.toContain('b.txt')
  })

  it('refuses to commit onto a protected branch', async () => {
    const dir = initRepo('master')
    writeFileSync(join(dir, 'a.txt'), 'hello\n')
    const provider = new StubReviewProvider('spawn', approve())
    const { ctx } = await setup(provider, true)

    const result = await call(ctx, { message: 'feat: x' }, makeAgent(ctx, dir))
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('protected branch "master"')
    expect(provider.startCount).toBe(0)
  })

  it('rejects a blank commit message before running git', async () => {
    const dir = initRepo('feature')
    writeFileSync(join(dir, 'a.txt'), 'hello\n')
    const provider = new StubReviewProvider('spawn', approve())
    const { ctx } = await setup(provider, true)

    const result = await call(ctx, { message: '   ' }, makeAgent(ctx, dir))
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('non-empty commit message')
    expect(provider.startCount).toBe(0)
  })

  it('blocks the commit when the AI review returns REVISE', async () => {
    const dir = initRepo('feature')
    writeFileSync(join(dir, 'a.txt'), 'hello\n')
    const provider = new StubReviewProvider('spawn', revise(['missing tests']))
    const { ctx } = await setup(provider, true)
    const prompted = vi.fn()
    ctx.on('approval/request', () => { prompted(); return Promise.resolve<ApprovalOutcome>('allowed-once') })

    const result = await call(ctx, { message: 'feat: add a.txt' }, makeAgent(ctx, dir))
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('requested changes')
    expect(text(result)).toContain('missing tests')
    expect(prompted).not.toHaveBeenCalled()
  })

  it('skips the AI review when no subagent provider is available', async () => {
    const dir = initRepo('feature')
    writeFileSync(join(dir, 'a.txt'), 'hello\n')
    const provider = new StubReviewProvider('spawn', approve())
    const { ctx } = await setup(provider, true, false)
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))

    const result = await call(ctx, { message: 'feat: add a.txt' }, makeAgent(ctx, dir))
    expect(result.isError).toBe(false)
    expect(provider.startCount).toBe(0)
  })

  it('blocks the commit when the human rejects approval', async () => {
    const dir = initRepo('feature')
    writeFileSync(join(dir, 'a.txt'), 'hello\n')
    const provider = new StubReviewProvider('spawn', approve())
    const { ctx } = await setup(provider, true)
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('rejected'))

    const result = await call(ctx, { message: 'feat: add a.txt' }, makeAgent(ctx, dir))
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('not approved')
    // Still staged, so nothing was committed.
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' })
    expect(status.trim()).not.toBe('')
  })

  it('fails closed when no approval service is mounted', async () => {
    const dir = initRepo('feature')
    writeFileSync(join(dir, 'a.txt'), 'hello\n')
    const provider = new StubReviewProvider('spawn', approve())
    const { ctx } = await setup(provider, false)

    const result = await call(ctx, { message: 'feat: add a.txt' }, makeAgent(ctx, dir))
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('approval service')
  })

  it('reports nothing staged when the worktree is clean', async () => {
    const dir = initRepo('feature')
    const provider = new StubReviewProvider('spawn', approve())
    const { ctx } = await setup(provider, true)
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))

    const result = await call(ctx, { message: 'feat: nothing' }, makeAgent(ctx, dir))
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('nothing staged')
  })
})
