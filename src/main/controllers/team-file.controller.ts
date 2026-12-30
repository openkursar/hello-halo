import { execFile } from 'child_process'
import { promisify } from 'util'
import { dialog, shell, type BrowserWindow } from 'electron'
import type { TeamService } from '../apps/team'
import type { TeamFileRequest, TeamFileResult } from '../../shared/apps/team-types'

export async function handleTeamFile(service: Pick<TeamService, 'resolveLocalFile'>, parent: BrowserWindow | null, input: TeamFileRequest): Promise<TeamFileResult> {
  const reject = (reason: string, result: 'missing' | 'unavailable' = 'missing') => {
    const { teamId, epochId, appId, action } = input
    console.warn('[TeamFile] action refused', { teamId, epochId, appId, action, reason })
    return result
  }
  const file = await service.resolveLocalFile(input)
  if (typeof file === 'string') return input.action === 'inspect' ? file : reject(file)
  const canChoose = process.platform === 'darwin' && !file.revealOnly
  if (input.action === 'inspect') return { identity: file.identity, canChoose }
  if (file.identity !== input.identity) return reject('identity changed after menu')
  if (input.action === 'reveal') {
    shell.showItemInFolder(file.path)
    return 'done'
  }
  if (input.action !== 'choose' || !canChoose || !parent || parent.isDestroyed()) return reject('picker unavailable', 'unavailable')
  const selection = await dialog.showOpenDialog(parent, {
    defaultPath: '/Applications', properties: ['openFile'], filters: [{ name: 'Applications', extensions: ['app'] }],
  })
  if (selection.canceled) return 'done'
  const app = selection.filePaths[0]
  if (!app || !/\.app$/i.test(app)) return reject('invalid application selection', 'unavailable')
  const current = await service.resolveLocalFile(input)
  if (typeof current === 'string') return reject(`${current} after picker`)
  if (current.identity !== file.identity || current.revealOnly) return reject('target changed after picker')
  try {
    await promisify(execFile)('/usr/bin/open', ['-a', app, current.path])
    return 'done'
  } catch (error) {
    console.warn('[TeamFile] selected application failed', { teamId: input.teamId, epochId: input.epochId, code: (error as NodeJS.ErrnoException).code })
    return 'unavailable'
  }
}
