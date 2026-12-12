/**
 * skill-script-runner 单测：验证 Electron 内置 Node 运行时执行技能脚本的聚合契约。
 * fork 由测试注入（fake child），覆盖：正常退出聚合 stdout/stderr、settle 时序
 * （exit 先到/流先 end 两条路径均须三条件齐备）、超时 kill 并 reject 中文错误、
 * env 白名单透传、输出超 maxOutputBytes 截断附尾标、进程 error 与 fork 同步抛错路径。
 * 运行器默认 fork 为 child_process.spawn(process.execPath + ELECTRON_RUN_AS_NODE)，单测经注入点替换，不触碰真实子进程。
 */
import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import { runSkillScript, type ScriptFork, type ScriptChildLike } from '../../../src/main/agent/skill-script-runner.js'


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

/** 让 fake child 完整结束：exit + 两条流的 end（顺序由调用方控制，缺省与真实 Node 一致 exit 先到） */
function finishChild(fake: FakeChild, code: number | null = 0, endFirst = false): void {
  if (endFirst) {
    fake.stdout.emit('end')
    fake.stderr.emit('end')
    fake.events.emit('exit', code)
  } else {
    fake.events.emit('exit', code)
    fake.stdout.emit('end')
    fake.stderr.emit('end')
  }
}

/** 本文件全部脚本位于技能包之外：显式放行通用执行通道（生产路径恒有 SKILL.md 上下文）。
 *  缺省 fail-closed 的拒绝行为由末尾两条用例单独覆盖。 */
function runGeneric(options: Parameters<typeof runSkillScript>[0]) {
  return runSkillScript({ allowUnmanagedScript: true, ...options })
}

describe('runSkillScript', () => {
  it('聚合 stdout/stderr 并返回退出码', async () => {
    const fake = createFakeChild()
    const fork: ScriptFork = () => fake.child
    const run = runGeneric({
      scriptPath: '/skills/plot-threads/scripts/ledger-check.mjs',
      args: ['正文/第一章.txt'],
      cwd: '/novel',
      timeoutMs: 5000,
      maxOutputBytes: 1024,
      fork,
    })
    fake.stdout.emit('data', '{"note":')
    fake.stdout.emit('data', '"ok"}')
    fake.stderr.emit('data', '警告一行')
    finishChild(fake)
    await expect(run).resolves.toEqual({ exitCode: 0, stdout: '{"note":"ok"}', stderr: '警告一行' })
  })

  it('exit 先到、流后 end：三条件齐备前不 resolve，尾输出不丢', async () => {
    const fake = createFakeChild()
    const fork: ScriptFork = () => fake.child
    const run = runGeneric({ scriptPath: '/s.mjs', args: [], cwd: '/novel', timeoutMs: 5000, maxOutputBytes: 1024, fork })
    let settled = false
    void run.then(() => { settled = true })
    fake.events.emit('exit', 0)
    await Promise.resolve()
    // 仅 exit 不足以 settle：stdout/stderr 尚未 end（尾部数据可能仍在管道内）
    expect(settled).toBe(false)
    fake.stdout.emit('data', '退出前最后一条')
    fake.stdout.emit('end')
    await Promise.resolve()
    expect(settled).toBe(false)
    fake.stderr.emit('end')
    const outcome = await run
    expect(outcome).toEqual({ exitCode: 0, stdout: '退出前最后一条', stderr: '' })
  })

  it('流先 end、exit 后到：同样在齐备后才 resolve', async () => {
    const fake = createFakeChild()
    const fork: ScriptFork = () => fake.child
    const run = runGeneric({ scriptPath: '/s.mjs', args: [], cwd: '/novel', timeoutMs: 5000, maxOutputBytes: 1024, fork })
    let settled = false
    void run.then(() => { settled = true })
    fake.stdout.emit('end')
    fake.stderr.emit('end')
    await Promise.resolve()
    // 两条流已 end 但进程未退出：exit code 未知，仍不得 settle
    expect(settled).toBe(false)
    fake.events.emit('exit', 3)
    const outcome = await run
    expect(outcome).toEqual({ exitCode: 3, stdout: '', stderr: '' })
  })

  it('env 只透传白名单系统变量，不泄漏其余 process.env', async () => {
    const fake = createFakeChild()
    let captured: Record<string, string> | null = null
    const fork: ScriptFork = (_modulePath, _args, options) => {
      captured = options.env
      return fake.child
    }
    const run = runGeneric({ scriptPath: '/s.mjs', args: [], cwd: '/novel', timeoutMs: 5000, maxOutputBytes: 1024, fork })
    finishChild(fake)
    await run
    expect(captured).not.toBeNull()
    expect(captured!.ELECTRON_RUN_AS_NODE).toBe('1')
    // 白名单外变量（如 DEEPSEEK_API_KEY 类凭据）不得进入脚本环境：
    // 断言 captured 的键集 ⊆ 白名单 ∪ {ELECTRON_RUN_AS_NODE}
    const allowlist: Record<string, true> = {
      PATH: true, HOME: true, USERPROFILE: true, TEMP: true, TMP: true, SYSTEMROOT: true,
      PATHEXT: true, COMSPEC: true, LANG: true, LC_ALL: true, ELECTRON_RUN_AS_NODE: true,
    }
    for (const key of Object.keys(captured!)) expect(allowlist[key]).toBe(true)
  })

  it('透传脚本参数与工作目录到 fork', async () => {
    const fake = createFakeChild()
    let captured: { args: string[]; cwd: string } | null = null
    const fork: ScriptFork = (_modulePath, args, options) => {
      captured = { args, cwd: options.cwd }
      return fake.child
    }
    const run = runGeneric({ scriptPath: '/s.mjs', args: ['a', 'b'], cwd: '/novel-root', timeoutMs: 5000, maxOutputBytes: 1024, fork })
    finishChild(fake)
    await run
    expect(captured).toEqual({ args: ['a', 'b'], cwd: '/novel-root' })
  })

  it('超时终止进程并 reject 中文错误', async () => {
    const fake = createFakeChild()
    const fork: ScriptFork = () => fake.child
    // 真实计时：timeoutMs 是入参，传 50ms 即可在毫秒级观测超时路径（假定时器无必要）
    const run = runGeneric({ scriptPath: '/s.mjs', args: [], cwd: '/novel', timeoutMs: 50, maxOutputBytes: 1024, fork })
    await expect(run).rejects.toThrow(/执行超时/)
    expect(fake.killed.count).toBe(1)
  })

  it('输出超过 maxOutputBytes 时截断并附尾标', async () => {
    const fake = createFakeChild()
    const fork: ScriptFork = () => fake.child
    const run = runGeneric({ scriptPath: '/s.mjs', args: [], cwd: '/novel', timeoutMs: 5000, maxOutputBytes: 10, fork })
    fake.stdout.emit('data', '0123456789') // 恰好 10 字节，全量保留
    fake.stdout.emit('data', 'overflow')   // 超限，丢弃并置截断标记
    finishChild(fake)
    const outcome = await run
    expect(outcome.stdout).toBe('0123456789…[输出截断]')
  })

  it('多字节字符跨 chunk 且预算截断落在字符边界时不产生 U+FFFD', async () => {
    // 复现管道任意字节分块：'a中xy' 的 UTF-8 字节 [97,228,184] + [173,120,121]，
    // maxBytes=4 使截断点恰在 中 的第三字节之后——聚合器按完整字节流全局裁剪，输出 'a中' + 尾标
    const fake = createFakeChild()
    const fork: ScriptFork = () => fake.child
    const run = runGeneric({ scriptPath: '/s.mjs', args: [], cwd: '/novel', timeoutMs: 5000, maxOutputBytes: 4, fork })
    fake.stdout.emit('data', Buffer.from([97, 228, 184]))
    fake.stdout.emit('data', Buffer.from([173, 120, 121]))
    finishChild(fake)
    const outcome = await run
    expect(outcome.stdout).toBe('a中…[输出截断]')
    expect(outcome.stdout).not.toContain('\ufffd')
  })

  it('预算截断落在多字节字符中间时整体丢弃残缺字符', async () => {
    // maxBytes=3：第二个 chunk 无剩余预算，累积流尾部是 中 的前两字节——
    // 残缺尾序列必须整体丢弃（旧增量解码会冲刷为 U+FFFD）
    const fake = createFakeChild()
    const fork: ScriptFork = () => fake.child
    const run = runGeneric({ scriptPath: '/s.mjs', args: [], cwd: '/novel', timeoutMs: 5000, maxOutputBytes: 3, fork })
    fake.stdout.emit('data', Buffer.from([97, 228, 184]))
    fake.stdout.emit('data', Buffer.from([173, 120, 121]))
    finishChild(fake)
    const outcome = await run
    expect(outcome.stdout).toBe('a…[输出截断]')
    expect(outcome.stdout).not.toContain('\ufffd')
  })

  it('进程 error 事件 reject 中文错误', async () => {
    const fake = createFakeChild()
    const fork: ScriptFork = () => fake.child
    const run = runGeneric({ scriptPath: '/s.mjs', args: [], cwd: '/novel', timeoutMs: 5000, maxOutputBytes: 1024, fork })
    fake.events.emit('error', new Error('spawn 失败'))
    await expect(run).rejects.toThrow(/进程错误/)
  })

  it('fork 同步抛错 reject 中文启动失败错误', async () => {
    const badFork: ScriptFork = () => { throw new Error('ENOENT 命令不存在') }
    await expect(runGeneric({ scriptPath: '/s.mjs', args: [], cwd: '/novel', timeoutMs: 5000, maxOutputBytes: 1024, fork: badFork }))
      .rejects.toThrow(/启动失败/)
  })

  it('技能包外脚本未显式放行：fail-closed 拒绝且不启动子进程', async () => {
    // 无 SKILL.md 上下文默认拒绝：SKILL.md 被删除/移动不得让同一调用路径静默退化为不设防通道
    const fork: ScriptFork = () => { throw new Error('不应进入 fork') }
    await expect(runSkillScript({ scriptPath: '/outside/no-skill.mjs', args: [], cwd: '/novel', timeoutMs: 5000, maxOutputBytes: 1024, fork }))
      .rejects.toThrow('脚本不在技能包内（未找到 SKILL.md）')
  })

  it('显式放行的技能包外脚本仍过扩展名白名单', async () => {
    const fork: ScriptFork = () => { throw new Error('不应进入 fork') }
    await expect(runSkillScript({ allowUnmanagedScript: true, scriptPath: '/outside/run.exe', args: [], cwd: '/novel', timeoutMs: 5000, maxOutputBytes: 1024, fork }))
      .rejects.toThrow('技能脚本扩展名不在允许范围')
  })
})
