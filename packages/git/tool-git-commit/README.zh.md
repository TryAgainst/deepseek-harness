# @deepseek-ai/dsh-tool-git-commit

[English](README.md) | 中文

一个面向模型的 git 提交工具。agent 用提交信息（以及可选的路径）请求一次提交；工具在当前分支上暂存并提交，但必须通过两道闸门：一个独立的 subagent 审查暂存的 diff，然后由人工批准。它从不合并或推送，并拒绝触碰保护分支——合入 `master`/`main` 始终是 pull request 的事。

## 工作流

`git_commit(message, paths?)` 在调用方 agent 的会话工作区（`agent.session.header.cwd`）中运行：

1. **守护分支**——读取 `HEAD`；在暂存任何内容之前拒绝保护分支（默认 `master`/`main`）。
2. **暂存**——对指定路径执行 `git add`，未给路径时暂存全部（`git add -A`）。
3. **收集 diff**——`git status --porcelain`（统计文件数并证明确有内容被暂存）以及 `git diff --cached --no-color`，仅为审查提示截断到有界前缀。
4. **AI 审查**——针对暂存 diff 派生一个 subagent，它必须返回 `{ verdict: 'APPROVE' | 'REVISE', findings?: string[] }`。禁用或未挂载 provider 时静默跳过；`REVISE` 会中止提交。
5. **人工批准**——`ctx.approval.request(...)`。未挂载 approval 服务或人工拒绝时按失败关闭。
6. **提交**——提交信息通过 `git commit -F -` 的 stdin 传递，因此 shell 引号永远不会碰它。

闸门按序排列：更廉价、确定性的分支守护最先运行，人工只有在 AI 已经通过 diff 之后才会被询问。

## Config

| 键 | 含义 |
|---|---|
| `protectedBranches` | 工具拒绝提交的分支名，默认 `['master', 'main']`。 |
| `enableAiReview` | 在人工批准之前运行 subagent 审查，默认 `true`。 |
| `reviewProvider` | 用于审查的 `ctx.subagents` provider 名，默认 `spawn`。 |
| `diffMaxBytes` | 发送给审查者的暂存 diff 的字节上限，默认 `100000`。 |

## Model Experience

### Tool schema

#### What the model sees

单个 `git_commit` 工具，带 `message`（必填，conventional commit）和 `paths`（可选）。描述说明了闸门顺序和工具的拒绝行为：它从不合并或推送，也从不提交到保护分支。

#### Token effect

固定的 schema 成本；一个简短的工具定义。

#### KV Cache effect

只要工具名、描述和 schema 不变，前缀即稳定。

### Result

#### What the model sees

成功渲染为 `committed <sha> on <branch> (<n> files)`。每一次拒绝——保护分支、空信息、空索引、AI `REVISE`、人工拒绝/不可用——都成为 `Error: <message>`，因此模型能看到提交为何没有发生。

#### Token effect

提交哈希与摘要保留在父历史中直到压缩；暂存 diff 由审查 subagent 消费，而非父 agent。

#### KV Cache effect

仅追加；新可见内容跟随可复用的请求前缀。

## Known Limitations and Deferred Work

- **审查是建议性的，并非面面俱到**——审查者只看到暂存 diff 的字节有界前缀，因此非常大的变更只审查其头部；人工闸门仍是最终权威。
- **不合并、不推送、不切换分支**——该工具刻意只做提交；落地一个分支是 agent 无法触及的 pull request 事务。
- **审查 provider 每个实例固定**——更换审查传输方式是配置变更，而非模型的选择。
