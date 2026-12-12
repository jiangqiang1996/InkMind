// 供应商限流闸（并发池的第三道防线）
//
// 依赖边决定「谁能跑」，路径锁决定「同一目标谁先跑」，限流闸决定「同一供应商一次放几个」：
// 命中 429 / 配额耗尽即按 provider 降并发并退避，连续成功若干次后缓慢回升一个档。
//
// 纯状态机（无 IO、无 Electron 依赖），便于单元测试覆盖四类迁移：
//   初始（minConcurrency）→ 降并发（退避中）→ 回升 → 触顶（maxConcurrency）
import { C } from '../../shared/app-config.js'

/** 闸配置形状（出厂真源 constants.pipeline.providerGate；构造入参仅为测试注入用，模块内私有） */
interface ProviderGateConfig {
  minConcurrency: number
  maxConcurrency: number
  rateLimitBackoffMs: number
  recoverAfterSuccesses: number
  rateLimitMarkers: readonly string[]
}

interface ProviderSlot {
  concurrency: number
  /** 退避到该时刻之前一律拒绝放行（毫秒时间戳） */
  blockedUntil: number
  /** 距回升还差几次成功 */
  successStreak: number
  /** 在途单元数（放行时 +1，释放时 -1） */
  inFlight: number
}

/** 限流特征串匹配（错误消息 / 工具结果摘要同口径） */
export function looksRateLimited(text: string, markers: readonly string[]): boolean {
  const lower = text.toLowerCase()
  return markers.some(marker => {
    const normalized = marker.toLowerCase()
    if (/^\d+$/.test(normalized)) return new RegExp(`(?:^|[^A-Za-z0-9_./-])${normalized}(?:$|[^A-Za-z0-9_./-])`).test(lower)
    return lower.includes(normalized)
  })
}

/**
 * 每 provider 的自适应并发闸。`acquire` 返回是否放行（不放行时调用方退避 `backoffMs` 后重试）；
 * 单元终态一律经 `release` 归还名额（成功与失败同口径，避免闸位泄漏）。
 */
export class ProviderGate {
  private readonly slots = new Map<string, ProviderSlot>()

  private readonly config: ProviderGateConfig

  constructor(config: ProviderGateConfig = C().pipeline.providerGate) {
    const positive = (value: number): boolean => Number.isInteger(value) && value > 0
    if (!positive(config.minConcurrency) || !positive(config.maxConcurrency)
      || config.minConcurrency > config.maxConcurrency
      || !Number.isFinite(config.rateLimitBackoffMs) || config.rateLimitBackoffMs < 0
      || !positive(config.recoverAfterSuccesses)
      || !Array.isArray(config.rateLimitMarkers) || config.rateLimitMarkers.some(marker => typeof marker !== 'string' || marker.length === 0)) {
      throw new Error('供应商并发闸配置无效')
    }
    this.config = config
  }

  /** 放行判定；`now` 注入便于测试推进时钟（退避窗口按毫秒时间戳比较）。 */
  acquire(providerId: string, now: number): boolean {
    const slot = this.slotOf(providerId)
    if (slot.blockedUntil > now) return false
    if (slot.inFlight >= slot.concurrency) return false
    slot.inFlight += 1
    return true
  }

  /**
   * 归还名额（成功路径累计回升计数）。
   * 回升从下限起步：并发档初始即 minConcurrency，若在等于下限时就不累计，
   * 闸会永远停在下限、并发池形同串行——故此处只按上限封顶。
   */
  release(providerId: string, succeeded: boolean): void {
    const slot = this.slotOf(providerId)
    if (slot.inFlight > 0) slot.inFlight -= 1
    if (!succeeded) {
      slot.successStreak = 0
      return
    }
    if (slot.concurrency >= this.config.maxConcurrency) {
      slot.successStreak = 0
      return
    }
    slot.successStreak += 1
    if (slot.successStreak < this.config.recoverAfterSuccesses) return
    slot.successStreak = 0
    slot.concurrency += 1
  }

  /** 命中限流：降并发（不低于下限）并进入退避窗口 */
  penalize(providerId: string, now: number): void {
    const slot = this.slotOf(providerId)
    slot.concurrency = Math.max(this.config.minConcurrency, slot.concurrency - 1)
    slot.successStreak = 0
    slot.blockedUntil = now + this.config.rateLimitBackoffMs
  }

  /** 当前并发档（测试断言用） */
  concurrencyOf(providerId: string): number {
    return this.slotOf(providerId).concurrency
  }

  /** 退避剩余毫秒数（0 = 不在退避中）。调度器据此推进时钟而不是把就绪单元误收口为 skipped。 */
  blockedForMs(providerId: string, now: number): number {
    return Math.max(0, this.slotOf(providerId).blockedUntil - now)
  }

  /** 测试用：清空全部 provider 状态 */
  reset(): void {
    this.slots.clear()
  }

  private slotOf(providerId: string): ProviderSlot {
    const existing = this.slots.get(providerId)
    if (existing) return existing
    const created: ProviderSlot = {
      concurrency: this.config.minConcurrency,
      blockedUntil: 0,
      successStreak: 0,
      inFlight: 0,
    }
    this.slots.set(providerId, created)
    return created
  }
}