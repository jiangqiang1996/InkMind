/** instructions 模板缺失时回落到内置契约（打包缺文件不能让外部模式整树起不来）。 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('../../../../src/main/fs/builtin-defaults', () => ({
  readBundleText: vi.fn(async () => {
    throw new Error('missing template')
  }),
}))
vi.mock('../../../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: async () => null,
}))
vi.mock('../../../../src/main/logger', () => ({
  writeLog: vi.fn(),
}))

const { buildExternalInstructions } = await import('../../../../src/main/mcp-server/external/instructions.js')

describe('外部模式 instructions 兜底', () => {
  it('模板读取失败时返回内置硬规则，且不抛错', async () => {
    const text = await buildExternalInstructions()
    expect(text).toContain('外部驱动模式')
    expect(text).toContain('novelId')
    expect(text).toContain('get_format_spec')
    expect(text).toContain('create_screenplay')
    expect(text).toContain('按版本仓库规则留快照')
    expect(text).not.toContain('世界观设定 > 角色设定 > 总纲 > 卷纲 > 章纲 > 正文/伏笔')
    expect(text).not.toContain('{{')
  })
})
