/**
 * 脱离响应式代理的深拷贝（renderer/utils/plain-clone.ts）
 *
 * 钉住三条口径：
 * - 顶层代理可克隆：直接 structuredClone(reactive 对象) 必抛 DataCloneError（Chromium
 *   按内部槽序列化，Proxy 异常对象不被接受），这正是「模板点保存没反应 / 工作流凭空
 *   消失」的成因，故 clonePlain 必须先剥代理；
 * - 嵌套代理同样可克隆：纯函数式不可变更新（区块树的 patchBlock 之类）会把读到的
 *   代理原样塞回新结构，只解一层不够——必须递归到每个普通对象与数组元素；
 * - 非普通对象不被摊平：Date / Map / Set / RegExp 带内部槽，摊成键值对会毁掉其
 *   语义，toRaw 后原样交给 structuredClone 按原生协议处理。
 * 另外钉住非响应式输入与 null 原型对象两条边界，并断言克隆结果是独立副本。
 */
import { describe, expect, it } from 'vitest'
import { reactive } from 'vue'
import { clonePlain } from '@renderer/utils/plain-clone'

describe('clonePlain', () => {
  it('顶层响应式代理可克隆，且结果与源逐字相等', () => {
    const source = reactive({ name: '模板甲', blocks: [{ id: 'task-1', instruction: '做点什么' }] })
    // 前置：不做剥离时结构化克隆必然失败——本用例的回归防线就在这一行
    expect(() => structuredClone(source.blocks)).toThrow()
    const cloned = clonePlain(source)
    expect(cloned).toEqual({ name: '模板甲', blocks: [{ id: 'task-1', instruction: '做点什么' }] })
    expect(cloned).not.toBe(source)
  })

  it('嵌套代理可克隆：不可变更新把代理塞回新结构后仍能安全克隆', () => {
    // 复刻区块树编辑器的真实形状：props 为 reactive 时，未被 patch 的元素是原代理本身
    const blocks = reactive([{ id: 'task-1', agentId: 'novel-writer', nested: { deep: [{ v: 1 }] } }])
    const patched = [blocks[0], { ...blocks[0], id: 'task-2' }]
    const draft = reactive({ blocks: patched })
    expect(() => structuredClone(draft.blocks)).toThrow()
    const cloned = clonePlain(draft)
    expect(cloned.blocks.map(block => block.id)).toEqual(['task-1', 'task-2'])
    expect(cloned.blocks[0].nested.deep).toEqual([{ v: 1 }])
  })

  it('非普通对象原样保留内部槽语义（不摊成键值对）', () => {
    const when = new Date('2026-10-06T00:00:00.000Z')
    const pattern = /墨灵/gi
    const source = reactive({ when, pattern, tags: new Set(['a']), bag: new Map([['k', 'v']]) })
    const cloned = clonePlain(source)
    expect(cloned.when).toBeInstanceOf(Date)
    expect(cloned.when.toISOString()).toBe('2026-10-06T00:00:00.000Z')
    expect(cloned.pattern).toBeInstanceOf(RegExp)
    expect(cloned.pattern.flags).toBe('gi')
    expect([...cloned.tags]).toEqual(['a'])
    expect([...cloned.bag]).toEqual([['k', 'v']])
  })

  it('标量、null 与无原型对象边界', () => {
    expect(clonePlain(7)).toBe(7)
    expect(clonePlain('文本')).toBe('文本')
    expect(clonePlain(null)).toBeNull()
    expect(clonePlain(undefined)).toBeUndefined()
    const bare: Record<string, unknown> = Object.create(null)
    bare.k = 'v'
    // 无原型对象同样走普通对象展开分支（原型为 null 视作可展开）；structuredClone
    // 会把结果规范化为普通对象，故此处只断言内容逐字保留
    expect(clonePlain(bare)).toEqual({ k: 'v' })
  })
})