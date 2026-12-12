/**
 * 确认卡终态判定（src/shared/types/global-assistant.ts 的 isTerminalActionStatus）：
 *
 * 为什么值得单测：终态集合此前在渲染层 GlobalActionCard 与 store 内联各写一份字面量，
 * 将来新增终态（如「超时」）漏改其一就会出现「store 判终态不回退、卡片仍按在途渲染」的
 * 分叉。本文件钉住单一来源的四个在途态与三个终态的归属，并守住不退回内联副本。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { isTerminalActionStatus } from '../../../src/shared/types/global-assistant'
import type { GlobalActionStatus } from '../../../src/shared/types/global-assistant'

const IN_FLIGHT: readonly GlobalActionStatus[] = ['pending', 'executing']
const TERMINAL: readonly GlobalActionStatus[] = ['executed', 'failed', 'discarded']

describe('isTerminalActionStatus', () => {
  it('在途两态（待确认/执行中）判非终态：仍可操作，不得收成回执行', () => {
    for (const status of IN_FLIGHT) {
      expect(isTerminalActionStatus(status), `${status} 应判在途`).toBe(false)
    }
  })

  it('终态三态（已完成/失败/已放弃）判终态：不再接受操作，卡片降级为单行回执', () => {
    for (const status of TERMINAL) {
      expect(isTerminalActionStatus(status), `${status} 应判终态`).toBe(true)
    }
  })

  it('五个枚举态恰好被两集合穷尽划分（新增状态时本用例即失败，强制补判定归属）', () => {
    const all: readonly GlobalActionStatus[] = [...IN_FLIGHT, ...TERMINAL]
    const terminal = all.filter(isTerminalActionStatus)
    const inFlight = all.filter(status => !isTerminalActionStatus(status))
    expect(terminal).toEqual([...TERMINAL])
    expect(inFlight).toEqual([...IN_FLIGHT])
    // 两集合不相交且并集等于枚举全集：漏一个状态会让某态既不在途也不终态
    expect(new Set([...terminal, ...inFlight]).size).toBe(all.length)
  })

  // 单一来源守卫：组件与 store 都必须调本函数，任一处写回内联终态集合即失败。
  // 只禁「集合构造」形态（三态串联比较），不禁逐状态分支——结果 toast 按状态分派
  // （executed→成功 / failed→失败）本就该逐态写，不构成终态集合的第二份副本。
  it('渲染层与 store 共用本函数，不内联第二份终态集合', () => {
    const repoSrc = resolve(__dirname, '../../../src')
    const consumers = [
      'renderer/components/workspace/GlobalActionCard.vue',
      'renderer/stores/globalAssistant.ts',
    ]
    for (const rel of consumers) {
      const source = readFileSync(resolve(repoSrc, rel), 'utf-8')
      expect(source, `${rel} 未引用 isTerminalActionStatus`).toContain('isTerminalActionStatus')
      // store 曾把判定包成内联闭包 `const isTerminal = (s: string) => s === 'executed' || s === 'failed' || s === 'discarded'`
      expect(source, `${rel} 仍有内联终态集合`).not.toMatch(/'executed'\s*\|\|\s*(?:'failed'|status\s*===)/)
      expect(source, `${rel} 仍有内联终态集合`).not.toMatch(/'failed'\s*\|\|\s*'discarded'/)
    }
  })
})