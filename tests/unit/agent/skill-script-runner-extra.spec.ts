/**
 * skill-script-runner 补充单测：覆盖既有 skill-script-runner.spec 未触达的边界路径。
 *
 * 覆盖：
 * - buildScriptEnv：白名单键在 process.env 缺失时跳过（typeof 非 string 侧）
 * - utf8CharLen：2 字节首字节（<0xe0）与 4 字节首字节（>=0xf0）判定
 * - createCollector：截断尾恰为完整 4 字节字符时原样保留（trimIncompleteTail 循环走满）、
 *   截断置位后的后续 chunk 直接丢弃、非法负数上限时裁剪产出空内容仅附尾标
 * - defaultFork：不注入 fork 时经 child_process.spawn(process.execPath)（mock）启动并聚合输出（stdio 三槽 + windowsHide）
 * - fork 抛非 Error 值：启动失败信息退化为 String(err)
 * - settled 守卫：正常结束后迟到的 error 事件忽略；超时 reject 后迟到的 exit 事件忽略；
 *   定时器取消失效（clearTimeout 桩）时到期回调不 kill 已成功结束的进程
 *
 * child_process.spawn 经 vi.mock 桩替换（单测环境不触碰真实子进程；真实子进程回归见 skill-script-runner-real.spec）。
 */
import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { runSkillScript, type ScriptFork, type ScriptChildLike } from '../../../src/main/agent/skill-script-runner.js'
import { C } from '../../../src/shared/app-config.js'

const { mockCpSpawn } = vi.hoisted(() => ({ mockCpSpawn: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn: mockCpSpawn }))

interface FakeChild {
  child: ScriptChildLike
  stdout: EventEmitter
  stderr: EventEmitter
  events: EventEmitter
  killed: { count: number }
}

/** 构造 fake 子进程：stdout/stderr/exit/error 均为可推送的事件源，kill 记录调用次数 */
function createFakeChild(): FakeChild {
  const stdout = new EventEmitter()
  const stderr = new EventEmitter()
  const events = new EventEmitter()
  const killed = { count: 0 }
  const child = {
    stdout: { on: (event: string, listener: (chunk: Buffer | string) => void) => stdout.on(event, listener) },
    stderr: { on: (event: string, listener: (chunk: Buffer | string) => void) => stderr.on(event, listener) },
    on: (event: string, listener: (...args: unknown[]) => void) => events.on(event, listener),
    kill: () => { killed.count++; return true },
  } as unknown as ScriptChildLike
  return { child, stdout, stderr, events, killed }
}

/** 让 fake child 完整结束：exit + 两条流的 end */
function finishChild(fake: FakeChild, code: number | null = 0): void {
  fake.events.emit('exit', code)
  fake.stdout.emit('end')
  fake.stderr.emit('end')
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** 统一入参骨架：各用例只覆盖自己关心的字段。
 *  本文件脚本都在技能包外（无 SKILL.md），显式放行通用执行通道。 */
function runOptions(overrides: Partial<Parameters<typeof runSkillScript>[0]> = {}) {
  return {
    scriptPath: '/skills/demo/run.mjs',
    args: [] as string[],
    cwd: '/novel',
    timeoutMs: 5000,
    maxOutputBytes: 1024,
    allowUnmanagedScript: true,
    ...overrides,
  }
}

describe('runSkillScript 补充边界', () => {
  it('process.env 缺失的白名单键被跳过，不写入脚本环境', async () => {
    const allowlist = C().limits.skillScriptEnvAllowlist
    const target = allowlist[0]
    const saved = process.env[target]
    delete process.env[target]
    try {
      const fake = createFakeChild()
      let captured: Record<string, string> | null = null
      const fork: ScriptFork = (_modulePath, _args, options) => {
        captured = options.env
        return fake.child
      }
      const run = runSkillScript(runOptions({ fork }))
      finishChild(fake)
      await run
      expect(captured).not.toBeNull()
      // 缺失键不得以 undefined/空串形态混入（typeof 非 string 跳过侧）
      expect(Object.prototype.hasOwnProperty.call(captured!, target)).toBe(false)
      // 强制注入的 Node 语义开关不受白名单缺失影响
      expect(captured!.ELECTRON_RUN_AS_NODE).toBe('1')
    } finally {
      if (saved !== undefined) process.env[target] = saved
    }
  })

  it('未注入 fork 时走 child_process.spawn 默认路径并聚合输出', async () => {
    const fake = createFakeChild()
    mockCpSpawn.mockReturnValue(fake.child)
    const run = runSkillScript(runOptions({
      scriptPath: '/skills/x/run.mjs',
      args: ['--flag'],
      cwd: '/novel-ws',
      maxOutputBytes: 64,
    }))
    fake.stdout.emit('data', 'ok')
    finishChild(fake)
    const outcome = await run
    expect(outcome).toEqual({ exitCode: 0, stdout: 'ok', stderr: '' })
    expect(mockCpSpawn).toHaveBeenCalledTimes(1)
    const [execPath, argv, options] = mockCpSpawn.mock.calls[0] as [string, string[], { cwd: string; env: Record<string, string>; stdio: string[]; windowsHide?: boolean }]
    expect(execPath).toBe(process.execPath)
    expect(argv).toEqual(['/skills/x/run.mjs', '--flag'])
    expect(options.cwd).toBe('/novel-ws')
    expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
    expect(options.windowsHide).toBe(true)
  })

  it('fork 抛非 Error 值时启动失败信息退化为字符串', async () => {
    const badFork: ScriptFork = () => { throw '纯字符串故障' }
    await expect(runSkillScript(runOptions({ fork: badFork })))
      .rejects.toThrow('技能脚本启动失败: 纯字符串故障')
  })

  it('2 字节字符首字节落在截断尾部：按字符长 2 判定，完整字符保留', async () => {
    // 'aé' = [61, C3, A9] 恰好占满 3 字节预算；再来一 chunk 触发截断——
    // trimIncompleteTail 从尾部回退到 C3（<0xe0 → 字符长 2），back==charLen 判定完整 → 原样保留
    const fake = createFakeChild()
    const run = runSkillScript(runOptions({ maxOutputBytes: 3, fork: () => fake.child }))
    fake.stdout.emit('data', 'aé')
    fake.stdout.emit('data', 'x')
    finishChild(fake)
    const outcome = await run
    expect(outcome.stdout).toBe(`aé${C().limits.skillScriptTruncationMark}`)
    expect(outcome.stdout).not.toContain('\ufffd')
  })

  it('4 字节 emoji 首字节暴露在截断尾部：按字符长 4 判定，残缺首字节整体丢弃', async () => {
    // 预算 2 字节只留得下 'a' + emoji 首字节 F0：F0 >= 0xf0 → 字符长 4，back(1) < 4 → 丢弃残缺首字节
    const fake = createFakeChild()
    const run = runSkillScript(runOptions({ maxOutputBytes: 2, fork: () => fake.child }))
    fake.stdout.emit('data', 'a😀')
    finishChild(fake)
    const outcome = await run
    expect(outcome.stdout).toBe(`a${C().limits.skillScriptTruncationMark}`)
    expect(outcome.stdout).not.toContain('\ufffd')
  })

  it('截断尾部恰为完整 4 字节字符：末三字节均续字节，回退循环走满原样保留', async () => {
    // 预算 4 字节恰好容纳完整 emoji：trimIncompleteTail 检查末 3 字节全是续字节（10xxxxxx），
    // 循环走满未命中首字节 → 序列完整，直接返回不裁剪
    const fake = createFakeChild()
    const run = runSkillScript(runOptions({ maxOutputBytes: 4, fork: () => fake.child }))
    fake.stdout.emit('data', '😀x')
    finishChild(fake)
    const outcome = await run
    expect(outcome.stdout).toBe(`😀${C().limits.skillScriptTruncationMark}`)
    expect(outcome.stdout).not.toContain('\ufffd')
  })

  it('截断置位后的后续 chunk 直接丢弃，不再占用预算', async () => {
    const fake = createFakeChild()
    const run = runSkillScript(runOptions({ maxOutputBytes: 2, fork: () => fake.child }))
    fake.stdout.emit('data', 'ab')
    fake.stdout.emit('data', 'cd') // 触发截断
    fake.stdout.emit('data', 'ef') // 截断后到达 → push 入口直接返回
    finishChild(fake)
    const outcome = await run
    expect(outcome.stdout).toBe(`ab${C().limits.skillScriptTruncationMark}`)
  })

  it('非法负数字节上限：预算裁剪产出空内容，仅附截断尾标', async () => {
    // 防御性输入：maxOutputBytes 为负 → 任何 chunk 都超出预算且 remaining 夹为 0，
    // text() 时 sliceUtf8 的 subarray(0, max(0, min(负 limit, len))) 夹回空 Buffer
    const fake = createFakeChild()
    const run = runSkillScript(runOptions({ maxOutputBytes: -5, fork: () => fake.child }))
    fake.stdout.emit('data', 'abc')
    finishChild(fake)
    const outcome = await run
    expect(outcome.stdout).toBe(C().limits.skillScriptTruncationMark)
    // stderr 无输出且未截断 → 空串不带尾标
    expect(outcome.stderr).toBe('')
  })

  it('settle 后迟到的 error 事件被忽略，结果不变', async () => {
    const fake = createFakeChild()
    const run = runSkillScript(runOptions({ fork: () => fake.child }))
    fake.stdout.emit('data', 'done')
    finishChild(fake)
    const outcome = await run
    fake.events.emit('error', new Error('迟到错误'))
    await expect(run).resolves.toEqual(outcome)
  })

  it('超时 reject 后迟到的 exit/流 end 事件被忽略，不再二次 settle', async () => {
    const fake = createFakeChild()
    // 真实计时：timeoutMs 入参给 30ms，毫秒级观测超时路径（与既有 spec 同模式，不用假定时器）
    const run = runSkillScript(runOptions({ timeoutMs: 30, fork: () => fake.child }))
    await expect(run).rejects.toThrow(/执行超时/)
    // 模拟 kill 的真实后果：进程终止后 exit 与流 end 迟到
    fake.events.emit('exit', null)
    fake.stdout.emit('end')
    fake.stderr.emit('end')
    await sleep(10)
    expect(fake.killed.count).toBe(1)
    await expect(run).rejects.toThrow(/执行超时/)
  })

  it('超时终止时 kill 抛错：留痕后仍以超时拒绝（进程残留可排查）', async () => {
    const fake = createFakeChild()
    // kill 抛错（进程已消失/权限不足）不得吞掉超时结算：调用方仍要拿到超时拒绝
    fake.child.kill = () => { throw new Error('ESRCH') }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const run = runSkillScript(runOptions({ timeoutMs: 30, fork: () => fake.child }))
    await expect(run).rejects.toThrow(/执行超时/)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('超时终止 kill 失败'), expect.any(Error))
  })

  it('定时器取消失效时到期的超时回调被 settled 守卫吞掉，不误杀已成功的进程', async () => {
    // 桩掉 clearTimeout 模拟「取消未及时生效」：超时回调仍会到期执行，
    // settled 守卫必须让它直接返回——不得 kill 已成功结束的子进程、不得二次 reject
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => {})
    try {
      const fake = createFakeChild()
      const run = runSkillScript(runOptions({ timeoutMs: 40, fork: () => fake.child }))
      finishChild(fake)
      const outcome = await run
      expect(outcome.exitCode).toBe(0)
      // 等待未被取消的超时回调到期执行
      await sleep(120)
      expect(fake.killed.count).toBe(0)
      await expect(run).resolves.toEqual(outcome)
    } finally {
      clearSpy.mockRestore()
    }
  })
})
