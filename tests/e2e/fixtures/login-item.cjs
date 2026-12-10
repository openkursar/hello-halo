'use strict'

const { app } = require('electron')
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')

const file = process.env.HALO_E2E_LOGIN_ITEM
const read = () => JSON.parse(readFileSync(file, 'utf8'))

app.getLoginItemSettings = options => {
  const { enabled, registered = enabled } = read()
  const matchesExecutable = options?.path === `"${process.execPath}"`
  const windows = process.platform === 'win32'
  appendFileSync(`${file}.reads`, '\n')
  return {
    openAtLogin: windows ? registered : enabled,
    executableWillLaunchAtLogin: windows && matchesExecutable && enabled,
    status: enabled ? 'enabled' : 'not-registered',
    launchItems: windows && registered ? [{ name: app.getName(), path: process.execPath, args: [], scope: 'user', enabled }] : [],
    openAsHidden: false, wasOpenedAtLogin: false, wasOpenedAsHidden: false, restoreState: false,
  }
}

app.setLoginItemSettings = ({ openAtLogin }) => {
  const { writes } = read()
  writeFileSync(file, JSON.stringify({ enabled: openAtLogin, writes: [...writes, openAtLogin] }))
}
