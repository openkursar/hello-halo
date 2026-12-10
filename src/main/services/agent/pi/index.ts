/**
 * pi agent engine adapter public surface.
 *
 * Halo consumes every engine as an implementation of the Claude Code session
 * protocol. pi speaks its own JSON record protocol to a child process running
 * `pi --mode rpc`, so this module exposes a CC-compatible facade and keeps
 * the pi vocabulary inside the subtree.
 */

export { createPiSdkModule } from './module'
export { PI_CAPABILITIES } from './capabilities'
export { resolvePiExecutable } from './resolve'
export type { PiSdkModule } from './types'
