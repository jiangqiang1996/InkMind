/**
 * 主进程生命周期共享状态（src/main/lifecycle-state.ts）单测：
 * 退出位与托盘收窗位的读写，及测试钩子复位。消费方（index/window-manager/tray-manager）
 * 依赖这两个位做关窗拦截裁决，位语义必须在并发写后保持「最后写入胜出」。
 */
import { describe, it, expect } from 'vitest'
import {
  isAppQuitting,
  markAppQuitting,
  isTrayCloseToTray,
  setTrayCloseToTray,
  resetLifecycleStateForTests,
} from '../../../src/main/lifecycle-state.js'

describe('lifecycle-state', () => {
  it('初始态：未退出、托盘收窗关闭', () => {
    resetLifecycleStateForTests()
    expect(isAppQuitting()).toBe(false)
    expect(isTrayCloseToTray()).toBe(false)
  })

  it('markAppQuitting 置位后 isAppQuitting 为 true', () => {
    resetLifecycleStateForTests()
    markAppQuitting()
    expect(isAppQuitting()).toBe(true)
  })

  it('setTrayCloseToTray 最后写入胜出', () => {
    resetLifecycleStateForTests()
    setTrayCloseToTray(true)
    expect(isTrayCloseToTray()).toBe(true)
    setTrayCloseToTray(false)
    expect(isTrayCloseToTray()).toBe(false)
  })

  it('两个位互不影响', () => {
    resetLifecycleStateForTests()
    markAppQuitting()
    setTrayCloseToTray(true)
    expect(isAppQuitting()).toBe(true)
    expect(isTrayCloseToTray()).toBe(true)
    resetLifecycleStateForTests()
    expect(isAppQuitting()).toBe(false)
    expect(isTrayCloseToTray()).toBe(false)
  })
})
