/**
 * floating-dock 单元测试
 * 覆盖契约：几何快照取 C().floatingDock、存储键前缀与 C().storageKeys 一致、
 * 按小说 ID 派生的位置/尺寸记忆键。
 */
import { describe, it, expect } from 'vitest'
import { C } from '@shared/app-config'
import { dockGeometry, dockPosStorageKey, dockSizeStorageKey } from '@/renderer/components/floating/floating-dock'

describe('floating-dock', () => {
  it('几何快照取自出厂 floatingDock 段（调用方 setup 期取一次）', () => {
    expect(dockGeometry()).toBe(C().floatingDock)
  })

  it('按小说 ID 派生位置/尺寸记忆键（前缀:ID，跨小说隔离）', () => {
    expect(dockPosStorageKey('n1')).toBe(`${C().storageKeys.dockPosPrefix}:n1`)
    expect(dockSizeStorageKey('n1')).toBe(`${C().storageKeys.dockSizePrefix}:n1`)
    // 不同小说 ID 派生互不相同的键（localStorage 共享下几何不互相覆盖的前提）
    expect(dockPosStorageKey('a')).not.toBe(dockPosStorageKey('b'))
    expect(dockSizeStorageKey('a')).not.toBe(dockSizeStorageKey('b'))
  })
})
