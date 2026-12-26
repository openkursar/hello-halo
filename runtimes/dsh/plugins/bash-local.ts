import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'

export default class HaloBashExecutor extends LocalBashExecutor {
  override execute(spec: Parameters<LocalBashExecutor['execute']>[0]) {
    // dsh strips inherited tokens. Pass only the session grant to Bash, not to MCP subprocesses.
    const { HALO_API_TOKEN, HALO_API_URL, HALO_SPACE_ID } = process.env
    if (!HALO_API_TOKEN || !HALO_API_URL || !HALO_SPACE_ID) return super.execute(spec)
    return super.execute({ ...spec, env: { ...spec.env, HALO_API_TOKEN } })
  }
}
