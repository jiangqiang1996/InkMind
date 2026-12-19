/**
 * 沙箱档位覆盖守卫（回归护栏）
 *
 * 真实缺陷：权限模式四档的沙箱轴靠「建会话时把当前档位写进会话」生效。首轮实现只补了
 * 主对话与命令面两个入口，漏了跨书委派、外部 MCP 驱动、流水线单元/驱动器与 CLI——
 * 用户切到「仅可查看」后，这五条路径依然能写盘（它们各自独立建会话，不吃彼此的档位）。
 *
 * 本用例机械核对**每一个 createDshSession 调用点**都传了 sandboxMode：
 * 新增建会话入口却忘记带档位时，这里直接报红，而不是等用户发现某个入口绕过了限制。
 */
import { readFileSync } from 'node:fs'
import { readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

// vitest 以仓库根为根运行：直接按 cwd 定位源码，避免 __dirname 在 ESM/vitest 下的解析差异
const SRC = join(process.cwd(), 'src')

/** 递归收集全部 .ts 源码（排除生成文件） */
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) sourceFiles(full, out)
    else if (entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

/** 从一个调用点起取到配平的右括号（够用即可：这些调用都是对象字面量实参） */
function callTextAt(text: string, index: number): string {
  const open = text.indexOf('(', index)
  if (open < 0) return ''
  let depth = 0
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return text.slice(open, i + 1)
    }
  }
  return text.slice(open)
}

describe('沙箱档位覆盖：每个建会话入口都必须带当前权限模式的沙箱轴', () => {
  const files = sourceFiles(SRC)
  const calls: Array<{ file: string; text: string }> = []
  for (const file of files) {
    const text = readFileSync(file, 'utf-8')
    const re = /createDshSession\s*\(/g
    for (const match of text.matchAll(re)) {
      const index = match.index ?? 0
      // dsh-runtime.ts 里的是**定义**（export async function createDshSession(...)），不是调用点；
      // 只收「调用」，否则定义本身会被误判成缺 sandboxMode
      const before = text.slice(Math.max(0, index - 40), index)
      if (/function\s+$/.test(before)) continue
      calls.push({ file: relative(SRC, file).replaceAll('\\', '/'), text: callTextAt(text, index) })
    }
  }

  it('至少覆盖到全部已知建会话入口（数量守卫：入口增减时本用例随之复核）', () => {
    // 已知入口：session-manager（主对话）/ ipc/agent（命令面）/ global-delegate（跨书委派）
    // / capabilities（对外 MCP 驱动）/ pipeline/unit-runner + engine（流水线）/ cli
    expect(calls.length).toBeGreaterThanOrEqual(7)
  })

  it('main/ipc/agent.ts 的命令面经 SessionManager.createCommandSession 装配并显式传 sandboxMode', () => {
    const text = readFileSync(join(SRC, 'main/ipc/agent.ts'), 'utf-8')
    const index = text.indexOf('createCommandSession({')
    expect(index, 'main/ipc/agent.ts 未找到 createCommandSession 调用（路径改名时同步本用例）').toBeGreaterThanOrEqual(0)
    const call = callTextAt(text, index + 'createCommandSession'.length)
    expect(call).toContain('sandboxMode:')
    const manager = readFileSync(join(SRC, 'main/agent/session-manager.ts'), 'utf-8')
    const start = manager.indexOf('async createCommandSession(')
    expect(start).toBeGreaterThanOrEqual(0)
    const body = manager.slice(start, start + 4000)
    expect(body).toContain('sandboxMode: input.sandboxMode')
    expect(body).toContain('createDshSession({')
  })

  it.each(
    // 逐入口断言：漏传 sandboxMode 的入口会在这里直接失败
    ['main/agent/session-manager.ts', 'main/agent/global-delegate.ts',
      'main/workspace-tools/capabilities.ts', 'main/pipeline/unit-runner.ts', 'main/pipeline/engine.ts', 'main/cli.ts'],
  )('%s 的建会话调用带 sandboxMode', (file) => {
    const hit = calls.find(call => call.file === file)
    expect(hit, `${file} 未找到 createDshSession 调用（路径改名时同步本用例）`).toBeDefined()
    expect(hit!.text).toContain('sandboxMode:')
  })

  it('全部建会话调用一律带 sandboxMode（不止已知那七个）', () => {
    const missing = calls.filter(call => !call.text.includes('sandboxMode:')).map(call => call.file)
    expect(missing, `以下入口会落回部署默认档位、绕过「仅可查看」：\n${missing.join('\n')}`).toEqual([])
  })
})
