# Agent Note: 一个由 AI 审查与人工批准双重门控的仅提交 git 工具

Status: implemented

[English](2026-08-14-git-commit-tool.md) | 中文

## Problem

写代码的 agent 会借助 `tool-bash` 运行 `git add` 和 `git commit`，于是一次提交只是众多 shell 命令中的一个：没有分支守护、没有审查、没有人工闸门，也没有任何东西阻止同一个 shell 去合并或推送。所请求的 `git_commit` 工具必须把提交变成一次显式的、受门控的操作——agent 可以在自己的分支上提交，但落地一个分支必须始终是它永远无法自行完成的 pull request 事务。

## Decision

新增 `@deepseek-ai/dsh-tool-git-commit`，一个面向模型、仅做提交的工具。`git_commit(message, paths?)` 从调用方 agent 的持久化头部解析会话工作区，然后执行六步：守护分支、暂存、收集 diff、AI 审查、人工批准、提交。

闸门按最廉价优先排序并一律按失败关闭：

- **分支守护。** 将 `git rev-parse --abbrev-ref HEAD` 与配置的保护分支（默认 `master`、`main`）比对；命中则在暂存任何内容之前拒绝。
- **AI 审查。** 启用且挂载了 `ctx.subagents` provider 时，一个 subagent 读取 `git diff --cached --no-color`（截断到有界前缀），并通过 `outputSchema` 返回 `{ verdict: 'APPROVE' | 'REVISE', findings?: string[] }`。`REVISE` 中止；缺失 provider 时静默跳过此闸门。
- **人工批准。** `ctx.approval.request(...)` 是最终的强制闸门；没有 approval 服务或结果非 `allowed-once` 都拒绝。提交信息通过 `git commit -F -` 的 stdin 传递，因此 shell 引号永远不会碰它。

该工具从不合并、推送或切换分支。三个 seam——`ctx.shell`、`ctx.subagents`、`ctx.approval`——都通过 `ctx.get` 消费，因此审查与批准闸门在缺失时降级为各自的失败关闭默认值，而不会把工具的挂载绑定到它们的存在上。

## Alternatives considered

**把审查与批准折叠进 bash 层的 git 包装器。** shell 包装器对 harness 不透明，也无法触达 `ctx.subagents` 或 `ctx.approval`；闸门将落在 harness 已经提供的每一项工具级保证（schema、取消、审计）之外。

**给工具一个 merge/push 模式。** 该特性的全部意义就在于让落地始终不在 agent 可及范围内；一个逃生舱会重新引入这道闸门本要消除的风险。

**让 AI 审查成为强制。** 没有 subagent provider 的部署（或 headless 部署）将完全失去提交能力。人工闸门才是恒定量；AI 审查是可用时增强它的尽力而为的第一道闸门。

**审查完整 diff 而不设上限。** 无界的提示是 token 与提示注入的负担。字节上限让审查提示保持固定大小，代价是只审查非常大变更的头部——人工闸门仍是最终权威。

## Consequences

- 提交现在是一次具名工具调用，带有固定契约与渲染（`committed <sha> on <branch> (<n> files)`）；每一次拒绝都以模型可以回应的独立 `Error` 呈现。
- agent 可以在特性分支上提交，但永远无法通过此工具落地保护分支、合并或推送。
- 暂存 diff 由审查 subagent 消费，而非父上下文；只有提交摘要留在父历史中。
- 该工具是三个 host 服务的纯粹消费者，不提供任何东西，因此无需 realm 即可挂载到 standard preset。
- 测试针对真实临时 git 仓库锚定成功路径，外加两条拒绝路径（保护分支、空信息）、AI `REVISE` 与审查缺失路径，以及失败关闭的批准路径（拒绝、无服务）。
