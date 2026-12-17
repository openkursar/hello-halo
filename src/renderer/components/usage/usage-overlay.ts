export function backFromUsageOverlay(): number {
  const dialogs = document.querySelectorAll<HTMLDialogElement>('dialog[data-usage-dialog][open]')
  dialogs[dialogs.length - 1]?.close()
  return dialogs.length
}
