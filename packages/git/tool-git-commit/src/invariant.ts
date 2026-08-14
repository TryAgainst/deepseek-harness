/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-tool-git-commit`.
 * @module @deepseek-ai/dsh-tool-git-commit/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-tool-git-commit'

/** Cordis companion plugin name. */
export const name = 'tool-git-commit-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: the tool's gates (protected-branch check, AI review,
 * human approval) fail closed in `execute` rather than publishing an
 * independent snapshot a companion could cross-check.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */
