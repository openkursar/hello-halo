import type { IpcMainInvokeEvent } from 'electron'
import { getMainWindow } from '../foundation/window.service'

export function isDesktopOwner(event: IpcMainInvokeEvent): boolean {
  const window = getMainWindow()
  return !!window && !window.isDestroyed() && event.sender === window.webContents &&
    !!event.senderFrame && event.senderFrame === event.sender.mainFrame
}
