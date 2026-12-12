import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  build: vi.fn((...args: any[]) => ({ template: args[0], popup: vi.fn() })),
  showSaveDialog: vi.fn((..._args: any[]): any => undefined),
  getPath: vi.fn((..._args: any[]): string => 'C:\\Pictures'),
  writeFile: vi.fn((..._args: any[]): any => undefined),
  writeLog: vi.fn((..._args: any[]): void => undefined),
}))

vi.mock('electron', () => ({
  Menu: { buildFromTemplate: (...args: unknown[]) => h.build(...args) },
  dialog: { showSaveDialog: (...args: unknown[]) => h.showSaveDialog(...args) },
  app: { getPath: (...args: unknown[]) => h.getPath(...args) },
}))
vi.mock('node:fs/promises', () => ({ writeFile: (...args: unknown[]) => h.writeFile(...args) }))
vi.mock('../../../../src/main/logger.js', () => ({ writeLog: (...args: unknown[]) => h.writeLog(...args) }))

import { buildPinMenuTemplate, savePinPng, showPinMenu } from '../../../../src/main/snip/pin-menu.js'

const labels = { save: '另存为…', close: '关闭贴图' }
const win = {} as never

beforeEach(() => {
  h.build.mockClear()
  h.showSaveDialog.mockReset()
  h.getPath.mockClear()
  h.writeFile.mockReset()
  h.writeLog.mockClear()
})

describe('buildPinMenuTemplate', () => {
  it('固定顺序：另存为、分隔线、关闭；点击派发到动作', () => {
    const actions = { save: vi.fn(), close: vi.fn() }
    const template = buildPinMenuTemplate(labels, actions)
    expect(template).toHaveLength(3)
    expect(template[0]).toMatchObject({ label: labels.save })
    expect(template[1]).toMatchObject({ type: 'separator' })
    expect(template[2]).toMatchObject({ label: labels.close })
    ;(template[0] as { click: () => void }).click()
    ;(template[2] as { click: () => void }).click()
    expect(actions.save).toHaveBeenCalledOnce()
    expect(actions.close).toHaveBeenCalledOnce()
  })
})

describe('showPinMenu', () => {
  it('构建原生菜单并 popup 到贴图窗口', () => {
    const actions = { save: vi.fn(), close: vi.fn() }
    showPinMenu(win, labels, actions)
    expect(h.build).toHaveBeenCalledOnce()
    const menu = h.build.mock.results[0].value as { popup: ReturnType<typeof vi.fn> }
    expect(menu.popup).toHaveBeenCalledWith({ window: win })
  })
})

describe('savePinPng', () => {
  it('取消返回 null，不写盘', async () => {
    h.showSaveDialog.mockResolvedValue({ canceled: true, filePath: undefined })
    await expect(savePinPng(win, Buffer.from('png'))).resolves.toBeNull()
    expect(h.writeFile).not.toHaveBeenCalled()
  })

  it('无 filePath 视为取消', async () => {
    h.showSaveDialog.mockResolvedValue({ canceled: false, filePath: '' })
    await expect(savePinPng(win, Buffer.from('png'))).resolves.toBeNull()
  })

  it('成功写盘：默认图片目录 + 时间戳名；非 png 后缀改回 .png', async () => {
    h.showSaveDialog.mockResolvedValue({ canceled: false, filePath: 'C:\\out\\shot.jpg' })
    const png = Buffer.from('png')
    await expect(savePinPng(win, png)).resolves.toBe('C:\\out\\shot.png')
    expect(h.writeFile).toHaveBeenCalledWith('C:\\out\\shot.png', png)
    expect(h.getPath).toHaveBeenCalledWith('pictures')
    expect(h.showSaveDialog).toHaveBeenCalledWith(win, expect.objectContaining({
      title: expect.any(String),
      filters: [{ name: expect.any(String), extensions: ['png'] }],
    }))
    expect(h.writeLog).toHaveBeenCalledWith('info', 'main', expect.stringContaining('贴图已另存'))
  })

  it('写盘失败：记录日志并抛出（由调用方弹中文提示）', async () => {
    h.showSaveDialog.mockResolvedValue({ canceled: false, filePath: 'C:\\out\\shot.png' })
    h.writeFile.mockRejectedValue(new Error('disk full'))
    await expect(savePinPng(win, Buffer.from('png'))).rejects.toThrow('disk full')
    expect(h.writeLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('贴图另存失败'))
  })
})
