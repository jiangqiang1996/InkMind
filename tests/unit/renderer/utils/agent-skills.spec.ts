/**
 * 代理技能加载器单测（src/renderer/utils/agent-skills.ts）
 *
 * 覆盖：加载成功回填、非数组载荷兜底、失败清空并写文件日志（e2e 渲染进程控制台红线：不经 console.error）、
 * 身份读取异常按过期处理、世代守卫（在途期间再次 load / invalidate / 当前代理切换）下过期响应静默丢弃。
 * node 环境以最小对象桩替换 globalThis.window.inkmind（fontSize.spec 同款写法）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createAgentSkillsLoader } from '@renderer/utils/agent-skills'
import { C } from '@shared/app-config'
import type { Ref } from 'vue'
import type { AgentId } from '@shared/types/agent'
import type { SkillManifest } from '@shared/types/skills'

function skill(id: string): SkillManifest {
  return { id, name: id, description: `${id} 描述` }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('createAgentSkillsLoader', () => {
  let forAgent: ReturnType<typeof vi.fn>
  let errorSpy: ReturnType<typeof vi.spyOn>
  let logWrite: ReturnType<typeof vi.fn>

  beforeEach(() => {
    forAgent = vi.fn()
    logWrite = vi.fn().mockResolvedValue(undefined)
    globalThis.window = { inkmind: { skills: { forAgent }, log: { write: logWrite } } } as unknown as Window & typeof globalThis
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    errorSpy.mockRestore()
    delete (globalThis as Record<string, unknown>).window
  })

  function setup(agentId: AgentId | null, initial: SkillManifest[] = []) {
    const skills = { value: initial } as Ref<SkillManifest[]>
    const loader = createAgentSkillsLoader(skills, () => agentId)
    return { skills, loader }
  }

  it('加载成功：按 agentId 请求并回填技能列表', async () => {
    const { skills, loader } = setup('novel-general')
    forAgent.mockResolvedValue({ skills: [skill('a'), skill('b')] })
    await loader.load('novel-general')
    expect(forAgent).toHaveBeenCalledWith({ agentId: 'novel-general' })
    expect(skills.value.map(item => item.id)).toEqual(['a', 'b'])
  })

  it('跨进程载荷非数组：兜底为空数组', async () => {
    const { skills, loader } = setup('novel-general', [skill('old')])
    forAgent.mockResolvedValue({ skills: null })
    await loader.load('novel-general')
    expect(skills.value).toEqual([])
  })

  it('加载失败：清空列表并写入文件日志，不向上抛错也不经 console.error', async () => {
    const { skills, loader } = setup('novel-general', [skill('old')])
    forAgent.mockRejectedValue(new Error('桥不可用'))
    await loader.load('novel-general')
    expect(skills.value).toEqual([])
    expect(logWrite).toHaveBeenCalledWith('error', '代理技能加载失败：桥不可用', 'agent-skills-loader')
    // e2e 渲染进程控制台红线：链路故障只走文件日志
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('世代守卫：在途期间再次 load，前一次的迟到响应被丢弃', async () => {
    const { skills, loader } = setup('novel-worldview')
    const first = deferred<{ skills: SkillManifest[] }>()
    const second = deferred<{ skills: SkillManifest[] }>()
    forAgent.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const p1 = loader.load('novel-general')
    const p2 = loader.load('novel-worldview')
    first.resolve({ skills: [skill('stale')] })
    second.resolve({ skills: [skill('fresh')] })
    await Promise.all([p1, p2])
    expect(skills.value.map(item => item.id)).toEqual(['fresh'])
  })

  it('世代守卫：invalidate 后在途成功响应静默丢弃，列表保持原值', async () => {
    const { skills, loader } = setup('novel-general', [skill('keep')])
    const pending = deferred<{ skills: SkillManifest[] }>()
    forAgent.mockReturnValue(pending.promise)
    const p = loader.load('novel-general')
    loader.invalidate()
    pending.resolve({ skills: [skill('late')] })
    await p
    expect(skills.value.map(item => item.id)).toEqual(['keep'])
  })

  it('世代守卫：invalidate 后在途失败响应同样丢弃，不清空列表', async () => {
    const { skills, loader } = setup('novel-general', [skill('keep')])
    const pending = deferred<{ skills: SkillManifest[] }>()
    forAgent.mockReturnValue(pending.promise)
    const p = loader.load('novel-general')
    loader.invalidate()
    pending.reject(new Error('迟到失败'))
    await p
    expect(skills.value.map(item => item.id)).toEqual(['keep'])
    // 过期拒绝仍留痕：与「丢弃」并存的取证口径
    expect(logWrite).toHaveBeenCalledWith('error', '代理技能过期加载失败：迟到失败', 'agent-skills-loader')
  })

  it('代理切换守卫：响应到达时当前代理已不是请求代理，丢弃', async () => {
    let current: AgentId | null = 'novel-general'
    const skills = { value: [skill('init')] } as Ref<SkillManifest[]>
    const loader = createAgentSkillsLoader(skills, () => current)
    const pending = deferred<{ skills: SkillManifest[] }>()
    forAgent.mockReturnValue(pending.promise)
    const p = loader.load('novel-general')
    current = 'novel-worldview'
    pending.resolve({ skills: [skill('stale')] })
    await p
    expect(skills.value.map(item => item.id)).toEqual(['init'])
  })

  it('非 Error 拒绝值：经 String() 归类后写文件日志并清空列表', async () => {
    const { skills, loader } = setup('novel-general', [skill('old')])
    // 跨进程桥接层可能拒绝裸字符串：错误归类不得依赖 instanceof Error
    forAgent.mockRejectedValue('桥接层返回字符串错误')
    await loader.load('novel-general')
    expect(skills.value).toEqual([])
    expect(logWrite).toHaveBeenCalledWith('error', '代理技能加载失败：桥接层返回字符串错误', 'agent-skills-loader')
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('身份读取抛异常：按过期处理，迟到失败响应写日志且不清空列表', async () => {
    const skills = { value: [skill('keep')] } as Ref<SkillManifest[]>
    const loader = createAgentSkillsLoader(skills, () => { throw new Error('身份读取失败') })
    const pending = deferred<{ skills: SkillManifest[] }>()
    forAgent.mockReturnValue(pending.promise)
    const p = loader.load('novel-general')
    pending.reject(new Error('迟到失败'))
    await p
    // 身份不可信时禁止迟到响应污染当前代理：列表保持原值
    expect(skills.value.map(item => item.id)).toEqual(['keep'])
    expect(logWrite).toHaveBeenCalledWith('error', '代理技能过期加载失败：迟到失败', 'agent-skills-loader')
  })

  it('首启引导态：工作空间未初始化静默回退空列表，不写文件日志', async () => {
    const { skills, loader } = setup('novel-general', [skill('old')])
    // 首启列表窗挂载全局助手即预载技能：未初始化是合法态而非链路故障（e2e 控制台红线契约）
    forAgent.mockRejectedValue(new Error(C().uiMessages.workspaceNotReady))
    await loader.load('novel-general')
    expect(skills.value).toEqual([])
    expect(errorSpy).not.toHaveBeenCalled()
    expect(logWrite).not.toHaveBeenCalled()
  })

  it('日志桥自身拒绝（异步失败）：失败留痕降级为静默，不产生未处理 rejection', async () => {
    const { skills, loader } = setup('novel-general', [skill('old')])
    // 留痕 promise 的 catch 必须吞掉日志桥自身的失败，否则加载故障会连带
    // 产生未处理 rejection（渲染进程未捕获异常）
    logWrite.mockRejectedValueOnce(new Error('日志落盘失败'))
    forAgent.mockRejectedValue(new Error('桥不可用'))
    await loader.load('novel-general')
    // 留痕调用已发生、列表照常降级为空
    expect(logWrite).toHaveBeenCalledWith('error', '代理技能加载失败：桥不可用', 'agent-skills-loader')
    expect(skills.value).toEqual([])
    expect(errorSpy).not.toHaveBeenCalled()
    await Promise.resolve()
  })

  it('非渲染进程环境（无 window 桥）：失败加载静默清空列表，不抛错', async () => {
    // 留痕函数自身以 window 缺失为早退口（主进程/预载脚本等无桥环境）：
    // 加载失败仍须降级为空列表，不得因缺桥而抛 ReferenceError
    const skills = { value: [skill('old')] } as Ref<SkillManifest[]>
    const loader = createAgentSkillsLoader(skills, () => 'novel-general')
    delete (globalThis as Record<string, unknown>).window
    // forAgent 直接以「桥不存在」的形态被调用：访问 window.inkmind 抛错
    await expect(loader.load('novel-general')).resolves.toBeUndefined()
    expect(skills.value).toEqual([])
  })
})
