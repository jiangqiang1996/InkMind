/**
 * 外部驱动模式的硬边界：源码不得静态依赖以内置模型为中心的模块；
 * 工具面不得出现 chat / 流水线运行 / 版本 / 文件 IO 工具。
 */
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const EXTERNAL_DIR = join(process.cwd(), 'src', 'main', 'mcp-server', 'external')

describe('外部模式无内置模型依赖', () => {
  it('external/ 源码不静态导入 dsh 运行时、会话、全局工具或流水线引擎', () => {
    const forbidden = [
      /dsh-runtime/,
      /session-manager/,
      /global-tools(?:\.js|')/,
      /pipeline\/engine/,
      /unit-agent-provider/,
      /mcp-supervisor/,
      /dsh-app-boot/,
    ]
    for (const file of readdirSync(EXTERNAL_DIR).filter(name => name.endsWith('.ts'))) {
      const source = readFileSync(join(EXTERNAL_DIR, file), 'utf-8')
      for (const pattern of forbidden) {
        expect(pattern.test(source), `${file} 不应匹配 ${pattern}`).toBe(false)
      }
    }
  })
})
