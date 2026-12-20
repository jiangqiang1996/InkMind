/**
 * 角色改名 AI 工具车道（character-rename 技能）契约：
 * - 模型侧只注册 rename_scan：按代理读+写能力裁剪候选文件（越权文件不进快照，模型无从看见）；
 * - 模型侧不存在 apply 工具与 userConfirmed 参数：实际替换只由宿主 RENAME_SCAN/RENAME_APPLY IPC
 *   在用户确认对话框中触发（写入车道由 tests/unit/fs/rename-ops.spec.ts 与 tests/unit/ipc/rename.spec.ts 覆盖）；
 * - 入口守卫（身份未注册/全局会话/浮窗锁定会话/空白入参/快照引擎拒绝）、渲染回调、注册与注销契约。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createRenameScanTool, registerRenameTools } from '../../../src/main/agent/rename-tools'
import { setAgentIdentity } from '../../../src/main/agent/dsh-tools'
import { renameEntry, readTree } from '../../../src/main/fs/file-ops'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

const NOVEL = 'novel-rename-tools'
const scanTool = createRenameScanTool()
/** FileTreeNodeData 的完整字段集（节点形状对账用；角色设计目录不留任何额外标记） */
const FILE_TREE_KEYS = ['type', 'name', 'path', 'children', 'expanded', 'status', 'wordCount', 'fileType', 'text', 'image', 'virtual']

interface Parsed { ok?: boolean; errorCode?: string; message?: string; scanId?: string; hits?: Array<{ id: string; filePath: string }> }

function run(tool: ToolDefinition, args: Record<string, unknown>, identity: Record<string, unknown>): Promise<Parsed> {
  const agent = {} as Agent
  setAgentIdentity(agent, identity as never)
  return (tool.execute(args, { agent } as unknown as ToolRunContext) as Promise<string>).then(text => JSON.parse(text) as Parsed)
}

function identityOf(cwd: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agentId: 'novel-character',
    cwd,
    agentDir: cwd,
    scope: { novelId: NOVEL, sessionId: 's-rename', taskId: 't-rename', hostSurface: 'novel' },
    allowedTools: ['rename_scan'],
    ...extra,
  }
}

describe('rename_scan AI 扫描车道', () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'inkmind-rename-tools-'))
    await mkdir(join(cwd, '正文'), { recursive: true })
    await mkdir(join(cwd, '设计'), { recursive: true })
    await writeFile(join(cwd, '正文', '第一章.txt'), '林潜走进屋里。林潜坐下。')
    await writeFile(join(cwd, '设计', '角色卡.txt'), '林潜的人物小传')
  })

  afterEach(async () => {
    await rmWithRetry(cwd)
  })

  it('scan 扫描面恒为会话文件域：无按代理的读/写范围过滤（cwd 之内各目录文件均进快照）', async () => {
    // 权限模型下没有按代理区分的读/写路径范围：扫描面就是会话 cwd，
    // 正文/ 与 设计/ 的字面命中同批进快照
    const scanned = await run(scanTool, { oldName: '林潜' }, identityOf(cwd))
    expect(scanned.ok).toBe(true)
    expect([...new Set((scanned.hits ?? []).map(hit => hit.filePath))].sort())
      .toEqual(['正文/第一章.txt', '设计/角色卡.txt'])
  })

  it('scan 返回快照标识与全部字面命中，文件内容保持原样（无 apply 车道）', async () => {
    const scanned = await run(scanTool, { oldName: '林潜' }, identityOf(cwd))
    expect(scanned.ok).toBe(true)
    expect(typeof scanned.scanId).toBe('string')
    expect([...new Set(scopedHits(scanned))].sort()).toEqual(['正文/第一章.txt', '设计/角色卡.txt'])
    await expect(readFile(join(cwd, '正文', '第一章.txt'), 'utf8')).resolves.toBe('林潜走进屋里。林潜坐下。')
  })

  it('全局会话与浮窗锁定会话一律拒绝', async () => {
    const global = await run(scanTool, { oldName: '林潜' }, identityOf(cwd, { scope: { novelId: C().globalAssistant.sessionId, sessionId: 'gs', taskId: 'gt', hostSurface: 'novel' } }))
    expect(global.ok).toBe(false)
    expect(global.errorCode).toBe('EAGENT_PERM')
    const floating = await run(scanTool, { oldName: '林潜' }, identityOf(cwd, { allowedTargetPath: '正文/第一章.txt' }))
    expect(floating.ok).toBe(false)
    expect(floating.errorCode).toBe('EAGENT_PERM')
  })

  it('缺参数由 SDK schema 拦截', async () => {
    const agent = {} as Agent
    setAgentIdentity(agent, identityOf(cwd) as never)
    await expect(scanTool.execute({}, { agent } as unknown as ToolRunContext)).rejects.toThrow('oldName')
  })

  it('scan 作用域覆盖 JSON 角色档案：命中进入快照且内容逐字节保持', async () => {
    await mkdir(join(cwd, '设计', '角色设计'), { recursive: true })
    await writeFile(join(cwd, '设计', '角色设计', '林潜.json'), '{"name":"林潜","aliases":["林潜"]}')
    const scanned = await run(scanTool, { oldName: '林潜' }, identityOf(cwd))
    expect(scanned.ok).toBe(true)
    expect([...new Set(scopedHits(scanned))]).toContain('设计/角色设计/林潜.json')
    await expect(readFile(join(cwd, '设计', '角色设计', '林潜.json'), 'utf8')).resolves.toBe('{"name":"林潜","aliases":["林潜"]}')
  })

  it('树节点按扩展名给编辑模式徽章：角色设计 Markdown 与 JSON 同走通用规则（无档案专属标记）', async () => {
    await mkdir(join(cwd, '设计', '角色设计'), { recursive: true })
    await writeFile(join(cwd, '设计', '角色设计', '林潜.md'), '# 林潜\n')
    await writeFile(join(cwd, '设计', '角色设计', '00-角色索引.md'), '# 索引\n')
    await writeFile(join(cwd, '设计', '杂项.json'), '{}')
    const tree = await readTree(cwd, { skipWordCount: true })
    const design = tree.find(node => node.name === '设计')
    const characterDir = design?.children?.find(node => node.name === '角色设计')
    const byName = new Map((characterDir?.children ?? []).map(node => [node.name, node]))
    expect(byName.get('林潜.md')?.fileType).toBe('markdown')
    expect(byName.get('00-角色索引.md')?.fileType).toBe('markdown')
    expect(design?.children?.find(node => node.name === '杂项.json')?.fileType).toBe('json')
    // 角色设计目录的树节点形状与普通目录同构：字段集与 FileTreeNodeData 逐字一致（无任何档案专属标记）
    for (const node of characterDir?.children ?? []) {
      expect(Object.keys(node).filter(key => !FILE_TREE_KEYS.includes(key)), node.name).toEqual([])
    }
  })

  it('角色设计目录内无保留名闸门：字段注册表退役后任意目标名一律放行', async () => {
    await mkdir(join(cwd, '设计', '角色设计'), { recursive: true })
    await writeFile(join(cwd, '设计', '角色设计', '林潜.md'), '# 林潜\n')
    // 字段注册表（_fields.json 保留名）随角色档案 JSON 一起退役：目录内改名不再有保留名拒绝
    await expect(renameEntry(cwd, '设计/角色设计/林潜.md', '_fields.json')).resolves.toEqual({ finalName: '_fields.json' })
    await expect(renameEntry(cwd, '设计/角色设计/_fields.json', '00-角色索引.md')).resolves.toEqual({ finalName: '00-角色索引.md' })
    expect(existsSync(join(cwd, '设计', '角色设计', '00-角色索引.md'))).toBe(true)
  })
})

function scopedHits(scanned: Parsed): string[] {
  return (scanned.hits ?? []).map(hit => hit.filePath)
}

describe('rename_scan 入口守卫、渲染与注册契约', () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'inkmind-rename-tools-guard-'))
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '第一章.txt'), '林潜走进屋里。林潜坐下。')
  })

  afterEach(async () => {
    await rmWithRetry(cwd)
  })

  it('代理身份未注册：以 EAGENT_SESSION 拒绝（会话未就绪非授权问题）', async () => {
    const exec = { agent: {} as Agent } as unknown as ToolRunContext
    const scanned = JSON.parse(await scanTool.execute({ oldName: '林潜' }, exec) as string) as Parsed
    expect(scanned).toMatchObject({ ok: false, errorCode: 'EAGENT_SESSION' })
    expect(scanned.message).toContain('会话未初始化')
  })

  it('空白入参按缺失处理', async () => {
    const blankOldName = await run(scanTool, { oldName: '   ' }, identityOf(cwd))
    expect(blankOldName).toMatchObject({ ok: false, errorCode: 'EAGENT_MODEL' })
    expect(blankOldName.message).toContain('oldName')
  })

  it('快照引擎拒绝扫描时按 EAGENT_MODEL 透传原因（旧名超长）', async () => {
    const tooLong = await run(scanTool, { oldName: '林'.repeat(C().rename.maxNameLength + 1) }, identityOf(cwd))
    expect(tooLong).toMatchObject({ ok: false, errorCode: 'EAGENT_MODEL' })
    expect(tooLong.message).toBe(C().rename.messages.invalidInput)
  })

  it('渲染回调把工具结果 JSON 原样作为文本交给模型', async () => {
    const agent = {} as Agent
    setAgentIdentity(agent, identityOf(cwd) as never)
    const exec = { agent } as unknown as ToolRunContext
    const scanText = await scanTool.execute({ oldName: '林潜' }, exec) as string
    expect(scanTool.output.render({ oldName: '林潜' }, scanText)).toEqual([{ type: 'text', text: scanText }])
  })

  it('注册函数只登记 rename_scan，返回的释放器注销该工具', () => {
    const registered: string[] = []
    const disposed: string[] = []
    const nameOf = (definition: ToolDefinition): string => definition.name
    const release = registerRenameTools({
      tools: {
        register: (definition: never) => {
          const name = nameOf(definition)
          registered.push(name)
          return () => { disposed.push(name) }
        },
      },
    })
    expect(registered).toEqual(['rename_scan'])
    expect(disposed).toEqual([])
    release()
    expect(disposed).toEqual(['rename_scan'])
  })
})
