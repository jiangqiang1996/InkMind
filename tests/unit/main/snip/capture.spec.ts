import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { Display, NativeImage } from 'electron'

const { mockGetSources, mockGetMediaAccessStatus } = vi.hoisted(() => ({
  mockGetSources: vi.fn(),
  mockGetMediaAccessStatus: vi.fn(),
}))

vi.mock('electron', () => ({
  desktopCapturer: { getSources: (...args: unknown[]) => mockGetSources(...args) },
  systemPreferences: { getMediaAccessStatus: (...args: unknown[]) => mockGetMediaAccessStatus(...args) },
}))

import { SnipCaptureError, captureDisplay } from '../../../../src/main/snip/capture.js'

const display = {
  id: 42,
  bounds: { x: 0, y: 0, width: 800, height: 600 },
  scaleFactor: 2,
} as Display

function image(empty = false): NativeImage {
  return { isEmpty: () => empty } as NativeImage
}

function source(displayId: string, thumbnail: NativeImage = image()) {
  return { display_id: displayId, thumbnail }
}

beforeEach(() => {
  mockGetSources.mockReset()
  mockGetMediaAccessStatus.mockReset()
})

describe('captureDisplay', () => {
  it('Windows 按 display_id 匹配并请求物理像素尺寸', async () => {
    mockGetSources.mockResolvedValue([source('1'), source('42')])
    const result = await captureDisplay(display, 'win32')
    expect(result).toBeTruthy()
    expect(mockGetSources).toHaveBeenCalledWith({
      types: ['screen'],
      thumbnailSize: { width: 1600, height: 1200 },
    })
  })

  it('单屏且平台不回报 display_id 时按唯一源兜底', async () => {
    mockGetSources.mockResolvedValue([source('')])
    await expect(captureDisplay(display, 'win32')).resolves.toBeTruthy()
  })

  it('多屏无匹配时报 no-source；getSources 异常报 unknown', async () => {
    mockGetSources.mockResolvedValue([source('1'), source('2')])
    await expect(captureDisplay(display, 'win32')).rejects.toMatchObject({ failure: 'no-source' })
    mockGetSources.mockRejectedValue(new Error('boom'))
    await expect(captureDisplay(display, 'win32')).rejects.toMatchObject({ failure: 'unknown' })
    await expect(captureDisplay(display, 'win32')).rejects.toBeInstanceOf(SnipCaptureError)
  })

  it('空缩略图：macOS 归权限问题，其它平台归空图', async () => {
    mockGetSources.mockResolvedValue([source('42', image(true))])
    await expect(captureDisplay(display, 'win32')).rejects.toMatchObject({ failure: 'empty-image' })
    await expect(captureDisplay(display, 'darwin')).rejects.toMatchObject({ failure: 'permission' })
  })

  it('macOS 权限被拒绝/受限时不抓屏；查询异常归 unknown', async () => {
    mockGetMediaAccessStatus.mockReturnValue('denied')
    await expect(captureDisplay(display, 'darwin')).rejects.toMatchObject({ failure: 'permission' })
    expect(mockGetSources).not.toHaveBeenCalled()
    mockGetMediaAccessStatus.mockReturnValue('restricted')
    await expect(captureDisplay(display, 'darwin')).rejects.toMatchObject({ failure: 'permission' })
    mockGetMediaAccessStatus.mockImplementation(() => { throw new Error('status fail') })
    await expect(captureDisplay(display, 'darwin')).rejects.toMatchObject({ failure: 'unknown' })
  })

  it('macOS 权限已授予时继续抓屏', async () => {
    mockGetMediaAccessStatus.mockReturnValue('granted')
    mockGetSources.mockResolvedValue([source('42')])
    await expect(captureDisplay(display, 'darwin')).resolves.toBeTruthy()
  })

  it('物理尺寸至少为 1x1（异常缩放/零尺寸防御）', async () => {
    mockGetSources.mockResolvedValue([source('42')])
    await captureDisplay({
      id: 42,
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      scaleFactor: 1,
    } as Display, 'win32')
    expect(mockGetSources).toHaveBeenCalledWith({
      types: ['screen'],
      thumbnailSize: { width: 1, height: 1 },
    })
  })
})
