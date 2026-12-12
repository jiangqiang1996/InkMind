/**
 * skill-script-runner 真实子进程回归单测（不注入 fork，走 defaultFork = child_process.fork）：
 * 生产缺陷回归——utilityProcess 时代子进程退出后 stdout/stderr 永不 end，settle 三条件
 * 永不齐备导致恒 60s 超时；本 spec 以宿主 Node（vitest 环境 process.execPath）真实执行脚本，
 * 断言 exit 与两流 end 正常到达、超时路径真实 kill 且不留残留进程影响后续执行。
 */
import { describe, it, expect, afterAll } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runSkillScript } from '../../../src/main/agent/skill-script-runner.js'
import { rmWithRetry } from '../../helpers/cleanup'

let workDir = ''
async function fixture(name: string, content: string): Promise<string> {
  if (!workDir) workDir = await mkdtemp(join(tmpdir(), 'inkmind-skill-real-'))
  const path = join(workDir, name)
  await writeFile(path, content, 'utf-8')
  return path
}

afterAll(async () => {
  if (workDir) await rmWithRetry(workDir)
})

describe('runSkillScript 真实子进程（defaultFork）', () => {
  it('正常脚本：exit 与两流 end 齐备后聚合输出（生产超时缺陷回归）', async () => {
    const script = await fixture('ok.mjs', 'console.log(JSON.stringify({ ok: true }))\nconsole.error(\'warn-line\')\n')
    const outcome = await runSkillScript({
      scriptPath: script,
      args: [],
      cwd: workDir,
      timeoutMs: 10000,
      maxOutputBytes: 4096,
      // 夹具脚本位于临时目录（无技能包上下文）：显式放行通用执行通道
      allowUnmanagedScript: true,
    })
    expect(outcome.exitCode).toBe(0)
    expect(JSON.parse(outcome.stdout)).toEqual({ ok: true })
    expect(outcome.stderr).toContain('warn-line')
  })

  it('非零退出码照常 resolve，stderr 保留脚本错误详情', async () => {
    const script = await fixture('fail.mjs', 'console.error(\'boom\')\nprocess.exit(3)\n')
    const outcome = await runSkillScript({
      scriptPath: script,
      args: [],
      cwd: workDir,
      timeoutMs: 10000,
      maxOutputBytes: 4096,
      allowUnmanagedScript: true,
    })
    expect(outcome.exitCode).toBe(3)
    expect(outcome.stderr).toContain('boom')
  })

  it('挂起脚本：超时 reject 中文错误并真实 kill，后续执行不受残留进程影响', async () => {
    const hang = await fixture('hang.mjs', 'setInterval(() => {}, 1000)\nconsole.log(\'started\')\n')
    await expect(runSkillScript({
      scriptPath: hang,
      args: [],
      cwd: workDir,
      timeoutMs: 400,
      maxOutputBytes: 4096,
      allowUnmanagedScript: true,
    })).rejects.toThrow(/执行超时/)
    // kill 生效：紧随其后的正常脚本仍能完整 settle（无残留进程/句柄污染）
    const ok = await fixture('ok2.mjs', 'console.log(\'after-hang\')\n')
    const outcome = await runSkillScript({
      scriptPath: ok,
      args: [],
      cwd: workDir,
      timeoutMs: 10000,
      maxOutputBytes: 4096,
      allowUnmanagedScript: true,
    })
    expect(outcome.exitCode).toBe(0)
    expect(outcome.stdout).toContain('after-hang')
  })
})
