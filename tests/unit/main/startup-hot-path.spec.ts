// 主进程启动热路径的静态依赖守卫（性能回归哨兵）
//
// 首窗前加载的模块链（main/index → ipc/index）里出现 AI SDK / MCP SDK 的静态导入，
// 会把它们的模块求值（实测合计 ~0.6–0.9s）拖进每一次冷启动，而列表首屏完全不需要它们。
// 这条约束由真实打包产物暴露过（skill-provider chunk 顶层 from"ai"），单测按源码钉住，
// 避免后续「顺手静态引入」再次把成本放回启动路径。
import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const read = (rel: string): Promise<string> => readFile(resolve(repoRoot, rel), 'utf-8')

/** 静态导入才会计入模块求值；动态 import() 在调用时才加载，视为合规。 */
function hasStaticImport(source: string, specifiers: readonly string[]): string[] {
  const hits: string[] = []
  for (const specifier of specifiers) {
    const literal = JSON.stringify(specifier)
    const patterns = [
      new RegExp(`import\\s+[^;]*?from\\s+${literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
      new RegExp(`import\\s+${literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
      new RegExp(`export\\s+[^;]*?from\\s+${literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
    ]
    for (const pattern of patterns) {
      if (pattern.test(source)) {
        hits.push(specifier)
        break
      }
    }
  }
  return hits
}

describe('启动热路径不静态加载 AI / MCP SDK', () => {
  it('image-service 的 AI SDK 只在真正出图时动态加载', async () => {
    const source = await read('src/main/image/image-service.ts')
    expect(hasStaticImport(source, ['ai', '@ai-sdk/openai', '@ai-sdk/google'])).toEqual([])
    // 动态导入必须仍然存在：删掉等于功能缺失，静态化则等于把成本放回启动路径
    expect(source).toContain("import('ai')")
    expect(source).toContain("import('@ai-sdk/openai')")
    expect(source).toContain("import('@ai-sdk/google')")
  })

  it('能力清单不静态引入 MCP 服务端（@modelcontextprotocol/sdk 的宿主）', async () => {
    const source = await read('src/main/workspace-tools/capabilities.ts')
    expect(hasStaticImport(source, ['../mcp-server/index.js'])).toEqual([])
    // taskId 生成器必须走轻量模块
    expect(source).toContain("from '../mcp-server/task-id.js'")
  })

  it('ipc/mcp-server 的 MCP SDK 只在查询/操作时动态加载', async () => {
    const source = await read('src/main/ipc/mcp-server.ts')
    expect(hasStaticImport(source, ['../mcp-server/index.js'])).toEqual([])
    expect(source).toContain("import('../mcp-server/index.js')")
  })
})
