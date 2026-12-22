/**
 * The executable name this package's CLI is installed under.
 *
 * `package.json`'s `bin` is the one declaration; this constant is what
 * user-facing messages interpolate, so a reader is never told to run the
 * upstream `dsh-ops` command, which resolves a different package. The docs
 * suite asserts the two agree, and the source keeps a single spelling so a
 * rename cannot leave half the advice behind.
 *
 * @module dsh-ops/cli-name
 */
export const CLI_NAME = 'dsh-ops-pure'
