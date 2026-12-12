/**
 * 技能包的脚本参数门：固件包 + 真实清单 + 真实运行器（不 mock fs）
 *
 * 覆盖缺陷：脚本支持 `split <文件>...` 子命令时，模型按技能正文调用 args 为
 * `["split", "正文/第一章.txt"]`，运行器报
 *   EAGENT_PERM 技能脚本参数越权被拒：无权访问该路径: split
 * 根因两处：
 * 1. 运行器：经 pathArgs.commands 命中子命令规格后，positionals 扫描仍从 argv[0] 起，
 *    子命令词被当路径裁决（解析到 cwd/split 不存在 → realpath 拒绝）。
 * 2. 清单解析：{ positionals: true, commands: {...} } 被早返回成 { commands }，
 *    同级 positionals 丢弃 —— 未给子命令的调用整条逃过路径裁决（静默失守）。
 *
 * 夹具为测试自建固件技能包（原出厂云端技能已移出为内置 MCP 服务），形态与原出厂包一致：
 * 本组不 mock node:fs/node:path，走真实文件与真实清单解析，只把子进程换掉：
 * 参数裁决发生在 fork 之前，fork 桩记录转发参数即证明裁决放行且归一化正确。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  runSkillScript,
  SkillScriptBoundaryError,
  type ScriptChildLike,
  type ScriptFork,
} from '../../../src/main/agent/skill-script-runner.js'
import { rmWithRetry } from '../../helpers/cleanup'

const SKILL_ID = 'arg-gate-fixture'
/** 固件清单（形态与原出厂云端技能包一致：命令规格与位置参数共存） */
const FIXTURE_MANIFEST = {
  id: SKILL_ID,
  name: '参数门固件',
  description: '脚本参数门测试固件：split 子命令与顶层位置参数共存',
  scripts: [
    { path: 'scripts/check.mjs', pathArgs: { positionals: true, commands: { split: { positionals: true } } } },
  ],
}

const roots: string[] = []

/** 把固件技能包铺进临时工作空间的 .inkmind/skills/，返回 { root, cwd, scriptPath } */
async function seedFactorySkill(): Promise<{ root: string; cwd: string; scriptPath: string }> {
  const root = await mkdtemp(join(tmpdir(), 'inkmind-skill-arg-gate-'))
  roots.push(root)
  const cwd = join(root, 'workspace')
  const target = join(cwd, '.inkmind', 'skills', SKILL_ID)
  await mkdir(join(target, 'scripts'), { recursive: true })
  await writeFile(join(target, 'SKILL.md'), `---\nname: ${SKILL_ID}\ndescription: 参数门固件\n---\n\n固件正文。\n`, 'utf-8')
  await writeFile(join(target, 'skill.json'), JSON.stringify(FIXTURE_MANIFEST, null, 2), 'utf-8')
  await writeFile(join(target, 'scripts', 'check.mjs'), "console.log('stub')\n", 'utf-8')
  await mkdir(join(cwd, '正文'), { recursive: true })
  await writeFile(join(cwd, '正文', '第一章.txt'), '正文内容', 'utf-8')
  return { root, cwd, scriptPath: join(target, 'scripts', 'check.mjs') }
}

function fakeChild(): ScriptChildLike {
  const child = new EventEmitter() as unknown as ScriptChildLike & { stdout: EventEmitter; stderr: EventEmitter }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => true
  return child
}

function finish(child: ScriptChildLike): void {
  const emitter = child as unknown as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter }
  emitter.emit('exit', 0)
  emitter.stdout.emit('end')
  emitter.stderr.emit('end')
}

/** 跑一次脚本：fork 桩记录转发参数后立即结束（不触网，参数裁决已在 fork 前完成） */
function runCapture(scriptPath: string, args: string[], cwd: string, captured: string[][]): Promise<unknown> {
  const child = fakeChild()
  const fork: ScriptFork = (_modulePath, forwarded) => {
    captured.push(forwarded)
    return child
  }
  const promise = runSkillScript({ scriptPath, args, cwd, timeoutMs: 1000, maxOutputBytes: 1024, fork })
  finish(child)
  return promise
}

afterEach(async () => {
  while (roots.length > 0) await rmWithRetry(roots.pop()!)
  vi.restoreAllMocks()
})

describe('固件包的脚本参数门（真实清单 + 真实运行器）', () => {
  it('清单把子命令声明为命令规格（positionals 与 commands 共存）', async () => {
    // 直接读固件清单再喂给解析器：断言的是解析器契约本身，不在测试里复写一份
    const { cwd } = await seedFactorySkill()
    const { parseSkillScriptDeclarations } = await import('../../../src/main/skills/skills-manager.js')
    const manifest = JSON.parse(
      await readFile(join(cwd, '.inkmind', 'skills', SKILL_ID, 'skill.json'), 'utf-8'),
    ) as { scripts: Array<{ path: string; pathArgs?: unknown }> }
    const { declarations, invalid } = parseSkillScriptDeclarations({
      scripts: { [manifest.scripts[0].path]: manifest.scripts[0].pathArgs },
    })
    expect(invalid, '固件清单的 pathArgs 形状应合法').toBe(false)
    const spec = declarations[0].pathArgs as { positionals?: boolean; commands?: Record<string, unknown> }
    // 未给子命令的形态必须仍在裁决范围内（此前被 commands 早返回吃掉）
    expect(spec.positionals, '顶层 positionals 不得因存在 commands 而丢失').toBe(true)
    expect(spec.commands?.split, 'split 子命令须有自己的规格').toBeTruthy()
  })

  it('子命令形态：split 前缀不参与路径裁决，其后路径归一化为工作空间相对路径', async () => {
    const { cwd, scriptPath } = await seedFactorySkill()
    expect(existsSync(scriptPath)).toBe(true)
    const captured: string[][] = []
    await runCapture(scriptPath, ['split', join(cwd, '正文', '第一章.txt')], cwd, captured)
    // 转发参数即证明参数门放行：子命令原样透传，真路径归一化
    expect(captured[0]).toEqual(['split', '正文/第一章.txt'])
  })

  it('默认形态：无子命令时全部位置参数按路径裁决并归一化', async () => {
    const { cwd, scriptPath } = await seedFactorySkill()
    const captured: string[][] = []
    await runCapture(scriptPath, [join(cwd, '正文', '第一章.txt')], cwd, captured)
    expect(captured[0]).toEqual(['正文/第一章.txt'])
  })

  it('子命令形态下越界路径仍被围栏拒绝（跳过前缀不放宽边界）', async () => {
    const { root, cwd, scriptPath } = await seedFactorySkill()
    const captured: string[][] = []
    await expect(runCapture(scriptPath, ['split', join(root, '越界.txt')], cwd, captured))
      .rejects.toThrow(SkillScriptBoundaryError)
    expect(captured, '越界路径不得进入子进程').toHaveLength(0)
  })

  it('commands 是白名单：未登记的首词不被当子命令，仍走顶层路径裁决', async () => {
    const { cwd, scriptPath } = await seedFactorySkill()
    // 首词是绝对路径、未登记在 commands 里 → 走顶层 positionals 规格并归一化。
    // 若首词被误当子命令（规格里没有 positionals），两个绝对路径会原样转发。
    // 归一化成工作空间相对路径即证明「只有登记过的词才享受子命令待遇」。
    const abs = join(cwd, '正文', '第一章.txt')
    const captured: string[][] = []
    await runCapture(scriptPath, [abs, abs], cwd, captured)
    expect(captured[0]).toEqual(['正文/第一章.txt', '正文/第一章.txt'])
  })
})
