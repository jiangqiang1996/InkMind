// 提示词零变量审计：AGENTS.md / 技能 / 代理人设 / 对外 MCP 提示词里不得再出现
// {{...}}、{selection}、{range} 等模型可见占位符。工作流模板与 constants 的编译语法是唯一例外。
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const root = resolve(process.cwd())

function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const info = statSync(path)
    if (info.isDirectory()) out.push(...walk(path))
    else out.push(path)
  }
  return out
}

function read(rel: string): string {
  return readFileSync(join(root, rel), 'utf-8')
}

function offenders(files: string[], pattern: RegExp): string[] {
  const hits: string[] = []
  for (const file of files) {
    const text = read(file)
    const matches = text.match(pattern)
    if (matches) hits.push(`${relative(root, join(root, file))}: ${matches.slice(0, 5).join(', ')}`)
  }
  return hits
}

describe('提示词零变量审计', () => {
  const promptFiles = [
    'defaults/AGENTS.md',
    'defaults/agent-presets.yml',
    ...walk('defaults/skills').map(path => relative(root, path)).filter(file => file.endsWith('.md') || file.endsWith('.json')),
    ...walk('defaults/external-mcp').map(path => relative(root, path)).filter(file => file.endsWith('.md')),
  ]

  it('AGENTS.md / 技能 / 人设 / 对外 MCP 提示词不再包含双花括号变量', () => {
    expect(offenders(promptFiles, /\{\{[^}]+\}\}/g)).toEqual([])
  })

  it('提示词不再包含选区/区间单花括号占位符', () => {
    expect(offenders(promptFiles, /\{(selection|range)\}/g)).toEqual([])
  })

  it('技能脚本不读取宿主变量环境（INKMIND_VAR_* 不得复辟）', () => {
    const scriptFiles = walk('defaults/skills').map(path => relative(root, path)).filter(file => file.includes('/scripts/') && file.endsWith('.mjs'))
    expect(offenders(scriptFiles, /INKMIND_VAR_/g)).toEqual([])
  })
})
