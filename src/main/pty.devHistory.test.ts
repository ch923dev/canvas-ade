/**
 * `pty:spawn` in an UNPACKAGED instance, through the handler: a PowerShell board with no args gets
 * its PSReadLine history pointed at this instance's userData. Every other spawn test pins
 * `isPackaged: true`, so this is the one that proves pty.ts wires `app` into shellSpawnArgs.
 * Same harness as pty.workspace.test.ts: electron + node-pty mocked, so no real shell launches.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => {
  function makePort() {
    return { on() {}, start() {}, close() {}, postMessage() {} }
  }
  class MessageChannelMain {
    port1 = makePort()
    port2 = makePort()
  }
  return { MessageChannelMain, app: { isPackaged: false, getPath: () => 'C:\\p' } }
})

const { spawnSpy } = vi.hoisted(() => ({
  spawnSpy: vi.fn((_shell: string, _args: string[], _opts: unknown) => ({
    pid: 4242,
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    onData: vi.fn(),
    onExit: vi.fn()
  }))
}))
vi.mock('node-pty', () => ({ spawn: spawnSpy }))
vi.mock('./ipcGuard', () => ({ isForeignSender: vi.fn(() => false) }))
// Resolve to a Windows pwsh on every OS (the Linux CI leg has none to discover).
vi.mock('./ptyShells', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ptyShells')>()),
  resolveShell: vi.fn(() => 'C:\\Program Files\\PowerShell\\7\\pwsh.exe')
}))

import type { IpcMain, IpcMainInvokeEvent, BrowserWindow } from 'electron'
import { registerPtyHandlers } from './pty'

describe('pty:spawn — dev instance PowerShell history', () => {
  it('a pwsh board with no args saves its history under the userData folder', async () => {
    const handlers = new Map<string, (e: IpcMainInvokeEvent, ...a: unknown[]) => unknown>()
    const ipcMain = {
      handle: (ch: string, fn: (e: IpcMainInvokeEvent, ...a: unknown[]) => unknown) =>
        void handlers.set(ch, fn)
    } as unknown as IpcMain
    const win = { webContents: { postMessage: vi.fn() } } as unknown as BrowserWindow
    registerPtyHandlers(ipcMain, () => win)
    const event = { senderFrame: undefined } as unknown as IpcMainInvokeEvent

    await handlers.get('pty:spawn')!(event, { id: 'd1' })
    expect(spawnSpy).toHaveBeenCalledTimes(1)
    expect(spawnSpy.mock.calls[0][1]).toEqual([
      '-NoExit',
      '-Command',
      "Set-PSReadLineOption -HistorySavePath 'C:\\p\\pwsh-history.txt'"
    ])
    await handlers.get('pty:kill')!(event, 'd1')
  })
})
