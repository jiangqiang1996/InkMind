/**
 * 沙箱档位在「自定义落盘工具」上的覆盖守卫（回归护栏）。
 *
 * 真实缺陷：权限模式四档的沙箱轴最初只落在官方 `write`/`edit` 的提供方
 * （`InkMindFileSystem.enforceWrite`）与审批闸上，而正文的常规车道是章节事务族
 * （`chapter_write`/`chapter_begin`/`chapter_commit`/`chapter_patch`）与出图
 * （`generate_image`）——它们各走自己的落盘通道、不经官方 fs 契约。
 * 于是「仅可查看」在无人值守会话（流水线单元、CLI、外部 MCP 驱动）里只挡住资料文件，
 * 正文与封面照样写得进去：档位名不副实，而那几条车道恰恰没有审批卡兜底。
 *
 * 本用例机械核对：**每个把内容落盘的章节/出图工具都调用了 `sandboxWriteDenial`**。
 * 新增落盘工具却忘记接沙箱闸门时，这里直接报红，而不是等用户发现某个入口绕过了限制。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// vitest 以仓库根为根运行：直接按 cwd 定位源码
const DSH_TOOLS = join(process.cwd(), 'src', 'main', 'agent', 'dsh-tools.ts')

/** 从一个函数定义起取到配平的函数体（够用即可：这些 execute 都是对象方法） */
function bodyOf(text: string, startIndex: number): string {
  const open = text.indexOf('{', startIndex)
  if (open < 0) return ''
  let depth = 0
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return text.slice(open, i + 1)
    }
  }
  return text.slice(open)
}

/** 落盘型工具的注册函数（每个都必须把沙箱档位挡在落盘之前） */
const WRITE_TOOL_FACTORIES = [
  'createChapterWriteTool',
  'createChapterBeginTool',
  'createChapterCommitTool',
  'createChapterPatchTool',
  'executeImageTool',
] as const

describe('沙箱档位覆盖：自定义落盘工具必须接同一个沙箱闸门', () => {
  const text = readFileSync(DSH_TOOLS, 'utf-8')

  it.each(['createGenerateImageTool', 'createEditImageTool'])('%s 的出图/编辑入口统一经 executeImageTool', factory => {
    const start = text.indexOf(`function ${factory}(`)
    expect(start, `${factory} 未找到（改名时同步本用例）`).toBeGreaterThanOrEqual(0)
    expect(bodyOf(text, start)).toContain(`executeImageTool('`)
  })

  it.each(WRITE_TOOL_FACTORIES)('%s 的 execute 内调用 sandboxWriteDenial', factory => {
    const start = text.indexOf(`function ${factory}(`)
    expect(start, `${factory} 未找到（改名时同步本用例）`).toBeGreaterThanOrEqual(0)
    const body = bodyOf(text, start)
    expect(body, `${factory} 的落盘车道绕过了沙箱闸门（「仅可查看」下仍会写盘）`).toContain('sandboxWriteDenial(')
  })

  it('闸门判据取运行时策略服务（与官方 write/edit 同一个源），不是第二套口径', () => {
    // 判据本体只允许来自 sandbox-enforcement 的两个函数：currentSandboxPolicy（取档位）
    // 与 sandboxWriteVerdict（判可见性）——自写一份模式比较会让两侧口径漂移
    expect(text).toContain('currentSandboxPolicy(')
    expect(text).toContain('sandboxWriteVerdict(')
    expect(text).toContain("from './sandbox-enforcement.js'")
  })
})
