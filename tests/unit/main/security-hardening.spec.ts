/**
 * 渲染层全局安全面单元测试（src/main/security-hardening.ts）
 * 钉住三件事：权限白名单只放行配置声明的剪贴板两项；request/check 双通道同口径；
 * 任何 WebContents 上的 will-attach-webview 一律 preventDefault。
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'

/** Session 权限名为内联联合类型（electron.d.ts 无具名导出），取测试涉及子集 */
type Permission = 'clipboard-read' | 'clipboard-sanitized-write' | 'notifications' | 'media' | 'geolocation' | 'pointerLock'

type RequestHandler = (
  webContents: Electron.WebContents,
  permission: Permission,
  callback: (permissionGranted: boolean) => void
) => void
type CheckHandler = (webContents: Electron.WebContents | undefined, permission: Permission) => boolean
type WebContentsCreatedListener = (
  event: unknown,
  contents: { id: number; on: (channel: string, listener: (event: { preventDefault: () => void }) => void) => void }
) => void

const captured = vi.hoisted(() => ({
  request: undefined as unknown,
  check: undefined as unknown,
  webContentsCreated: undefined as unknown,
}))

vi.mock('electron', () => ({
  app: {
    on: vi.fn((channel: string, listener: unknown) => {
      if (channel === 'web-contents-created') captured.webContentsCreated = listener
    }),
  },
  session: {
    defaultSession: {
      setPermissionRequestHandler: vi.fn((handler: unknown) => { captured.request = handler }),
      setPermissionCheckHandler: vi.fn((handler: unknown) => { captured.check = handler }),
    },
  },
}))

vi.mock('../../../src/main/logger', () => ({
  writeLog: vi.fn(),
}))

import { installRendererHardening } from '../../../src/main/security-hardening.js'

beforeAll(() => {
  installRendererHardening()
})

function requestGranted(permission: Permission): boolean {
  let granted: boolean | undefined
  ;(captured.request as RequestHandler)({} as Electron.WebContents, permission, value => { granted = value })
  expect(granted).toBeTypeOf('boolean')
  return granted as boolean
}

describe('session 权限白名单', () => {
  it('安装后 request/check 双 handler 均已注册', () => {
    expect(captured.request).toBeTypeOf('function')
    expect(captured.check).toBeTypeOf('function')
  })

  it('剪贴板读写（渲染层真实消费面）放行', () => {
    expect(requestGranted('clipboard-read' as Permission)).toBe(true)
    expect(requestGranted('clipboard-sanitized-write' as Permission)).toBe(true)
  })

  it('未声明权限（通知/媒体/定位/指针锁定）一律拒绝', () => {
    for (const permission of ['notifications', 'media', 'geolocation', 'pointerLock'] as Permission[]) {
      expect(requestGranted(permission)).toBe(false)
    }
  })

  it('check 通道与 request 通道同口径', () => {
    const check = captured.check as CheckHandler
    expect(check(undefined, 'clipboard-sanitized-write' as Permission)).toBe(true)
    expect(check(undefined, 'media' as Permission)).toBe(false)
  })
})

describe('webview 挂载拦截', () => {
  it('web-contents-created 已注册，新建 WebContents 挂 will-attach-webview 且触发时 preventDefault', () => {
    expect(captured.webContentsCreated).toBeTypeOf('function')
    const listeners = new Map<string, (event: { preventDefault: () => void }) => void>()
    ;(captured.webContentsCreated as WebContentsCreatedListener)({}, {
      id: 1,
      on: (channel, listener) => listeners.set(channel, listener),
    })
    const attach = listeners.get('will-attach-webview')
    expect(attach).toBeTypeOf('function')
    const preventDefault = vi.fn()
    attach!({ preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })
})
