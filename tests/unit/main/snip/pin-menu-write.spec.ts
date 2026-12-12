import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../../helpers/cleanup'

const h = vi.hoisted(() => ({
  showSaveDialog: vi.fn(),
  writeLog: vi.fn(),
}))

vi.mock('electron', () => ({
  Menu: { buildFromTemplate: vi.fn() },
  app: { getPath: () => 'C:\\Pictures' },
  dialog: { showSaveDialog: (...args: unknown[]) => h.showSaveDialog(...args) },
}))
vi.mock('../../../../src/main/logger.js', () => ({ writeLog: (...args: unknown[]) => h.writeLog(...args) }))

import { savePinPng } from '../../../../src/main/snip/pin-menu.js'

const tempDirs: string[] = []

afterEach(async () => {
  h.showSaveDialog.mockReset()
  h.writeLog.mockReset()
  for (const dir of tempDirs.splice(0)) await rmWithRetry(dir).catch(() => undefined)
})

describe('savePinPng · 真实文件写盘', () => {
  it('用户手写 .jpg 后缀时按 PNG 内容写成 .png，并完整写出缓冲区', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inkmind-snip-save-'))
    tempDirs.push(dir)
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    h.showSaveDialog.mockResolvedValue({ canceled: false, filePath: join(dir, 'shot.jpg') })

    await expect(savePinPng({} as never, png)).resolves.toBe(join(dir, 'shot.png'))
    await expect(readFile(join(dir, 'shot.png'))).resolves.toEqual(png)
  })
})
