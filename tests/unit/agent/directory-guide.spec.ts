/**
 * 目录指南构建器单元测试（src/main/agent/directory-guide.ts）
 *
 * 覆盖：
 * - buildDirectoryGuide：文件域范围块 / 预设目录树 / 用户自建目录 / 现有内容清单
 *
 * 权限模型下没有按代理区分的路径范围：文件域恒为会话 cwd，指南恒渲染完整目录清单树
 * 与内容拆分规则（无「只读代理只给权限块」这类分支），也不渲染种子模板与叶目录块。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildDirectoryGuide } from '../../../src/main/agent/directory-guide'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import { rmWithRetry } from '../../helpers/cleanup'

async function makeNovelDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'inkmind-guide-test-'))
}

describe('buildDirectoryGuide', () => {
  let cwd = ''

  beforeEach(async () => {
    cwd = await makeNovelDir()
  })

  afterEach(async () => {
    if (cwd) await rmWithRetry(cwd)
  })

  it('恒返回指南：文件域范围块 + 目录结构指南 + 内容拆分规则（无按代理的能力分支）', async () => {
    const guide = await buildDirectoryGuide(cwd)
    expect(typeof guide).toBe('string')
    expect(guide).toContain('【文件读写范围】')
    expect(guide).toContain('本次会话的文件域根')
    expect(guide).toContain('【目录结构指南】')
    expect(guide).toContain('【内容拆分规则】')
  })

  it('剧本项目输出剧本专属目录结构（与小说同构、没有顶层 剧本/）', async () => {
    const { C } = await import('../../../src/shared/app-config')
    await mkdir(join(cwd, C().dirNames.design, C().dirNames.screenplaySettingsDir), { recursive: true })
    const guide = await buildDirectoryGuide(cwd)
    expect(guide).toContain('当前是剧本项目')
    expect(guide).toContain(`${C().dirNames.screenplayBody}`)
    expect(guide).toContain(`${C().dirNames.design}/${C().dirNames.screenplayVisualAssetsDir}/${C().dirNames.screenplayVisualAssetsCharacterDir}`)
    expect(guide).toContain(`${C().dirNames.screenplayOutline}/`)
    expect(guide).toContain(`${C().dirNames.design}/${C().dirNames.screenplaySettingsDir}/`)
    expect(guide).not.toContain('- 设计/世界观/')
    expect(guide).not.toContain('- 卷纲/')
  })

  it('文件域范围块声明 cwd 围栏、配置目录例外与外部只读票据三件事', async () => {
    const guide = await buildDirectoryGuide(cwd)
    expect(guide).toContain('read、write 与章节事务的越界读写会被系统强制拒绝')
    expect(guide).toContain('系统命令工具不受文件域围栏限制')
    expect(guide).toContain(`${INKMIND_DIR}/ 配置目录除本代理已绑定技能包内的资源外，任何时候都不可读不可写`)
    expect(guide).toContain('用户在本轮明确选择的外部文件与目录可按只读方式访问')
  })

  it('权限与读取范围分离：目录清单只用于定位，读取范围由系统提示词约束', async () => {
    const guide = await buildDirectoryGuide(cwd)
    expect(guide).toContain('读取哪些文件由系统提示词【读取范围】约束')
    expect(guide).toContain('用户当前轮点名的文件/目录优先')
    expect(guide).toContain('不是默认读取范围')
    expect(guide).toContain('只能在系统提示词【读取范围】允许的范围内用系统命令列目录或搜索')
  })

  it('指南包含完整预设目录树与拆分规则', async () => {
    const guide = await buildDirectoryGuide(cwd)
    // 预设目录树恒为完整清单（软件不按篇幅分支，卷纲恒在树中）；设计 下三项与顶层 伏笔 齐备
    expect(guide).toContain('- 卷纲/')
    expect(guide).toContain('- 伏笔/')
    expect(guide).toContain('- 设计/世界观/')
    expect(guide).toContain('- 设计/角色设计/')
    expect(guide).toContain('- 设计/封面设计/')
    // 清单只认定两级目录：设计 之下的第三级条目一律不在树中
    expect(guide).not.toContain('设计/世界观/地理')
    // 拆分规则
    expect(guide).toContain('【内容拆分规则】')
    expect(guide).toContain('按主题拆分')
  })

  it('拆分示例从清单树派生：取 设计/ 之下的前两个真实子目录', async () => {
    const guide = await buildDirectoryGuide(cwd)
    expect(guide).toContain('世界观相关内容写入 设计/世界观/')
    expect(guide).toContain('角色设计相关内容写入 设计/角色设计/')
  })

  it('用户自建目录被收集并标注，嵌套自建目录按层级缩进', async () => {
    await mkdir(join(cwd, '设计', '世界观', '神话体系', '龙族'), { recursive: true })
    const guide = await buildDirectoryGuide(cwd)
    expect(guide).toContain('设计/世界观/神话体系/ ——（用户自建目录')
    expect(guide).toContain('设计/世界观/神话体系/龙族/')
    // 嵌套目录缩进比父目录深
    const lines = guide.split('\n')
    const parentLine = lines.find(line => line.includes('设计/世界观/神话体系/ ——'))!
    const childLine = lines.find(line => line.includes('设计/世界观/神话体系/龙族/'))!
    expect(childLine.length - childLine.trimStart().length).toBeGreaterThan(parentLine.length - parentLine.trimStart().length)
  })

  it('隐藏目录与 .inkmind 不出现在指南中', async () => {
    await mkdir(join(cwd, '.git'), { recursive: true })
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await writeFile(join(cwd, '.inkmind', 'status.json'), '{}', 'utf-8')
    const guide = await buildDirectoryGuide(cwd)
    expect(guide).not.toContain('.git/')
    expect(guide).not.toContain('- .inkmind/')
    expect(guide).not.toContain('status.json')
  })

  it('指南注入现有内容清单：预设目录只列文件、自建目录整体列出', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '00-第一卷.md'), 'x')
    await mkdir(join(cwd, '设计', '世界观', '地理'), { recursive: true })
    await writeFile(join(cwd, '设计', '世界观', '地理', '大陆.md'), 'y')
    await mkdir(join(cwd, '笔记'), { recursive: true })
    await writeFile(join(cwd, '笔记', '灵感.md'), 'z')
    const guide = await buildDirectoryGuide(cwd)
    expect(guide).toContain('【文件域现有内容】')
    // 读取存在性纪律：清单可能被体积上限截断，未列出不等于不存在；
    // 清单只用于定位，用户当轮点名的路径可越过清单直接读
    expect(guide).toContain('清单可能因体积上限被截断，未列出不等于不存在')
    expect(guide).toContain('清单只用于定位，不是阅读任务清单')
    expect(guide).toContain('唯一例外是用户当前轮明确点名的路径')
    expect(guide).toContain('- 正文/00-第一卷.md')
    expect(guide).toContain('- 设计/世界观/地理/大陆.md')
    expect(guide).toContain('- 笔记/')
    expect(guide).toContain('- 笔记/灵感.md')
    // 预设目录本身已在目录结构指南中，清单只列其中文件
    expect(guide.split('\n').map(line => line.trim())).not.toContain('- 正文/')
  })

  it('列表页（surface=list）把模板标为「相对该作品目录」，并要求路径带 <作品目录>/ 前缀', async () => {
    await mkdir(join(cwd, '我的书'), { recursive: true })
    const guide = await buildDirectoryGuide(cwd, { surface: 'list' })
    expect(guide).toContain('当前会话的文件域根是整个工作空间')
    expect(guide).toContain('各作品内部目录结构（相对该作品目录；均无顶层 剧本/：小说使用 设计/总纲/卷纲/章纲/正文/伏笔/资料库；剧本使用 设计（剧本设定/角色设计/视觉资产）、总纲/、集纲/、正文/、伏笔/、资料库/）：')
    expect(guide).toContain('路径必须带 `<作品目录>/` 前缀')
    expect(guide).toContain('不要在工作空间根直接创建作品内部目录')
    // 不能把模板当成根级已存在目录来给拆分示例
    expect(guide).not.toContain('生成跨主题内容时，按主题拆分为多个文件')
  })

  it('无用户文件的工作空间不注入现有内容块', async () => {
    const guide = await buildDirectoryGuide(cwd)
    expect(guide).not.toContain('【文件域现有内容】')
  })

  it('显式零工具面：不出现任何工具名，也不注入现有内容清单', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '第一章.txt'), 'x')
    const guide = await buildDirectoryGuide(cwd, { allowedTools: [] })
    expect(guide).toContain('本会话没有文件读写工具')
    expect(guide).not.toContain('系统命令工具')
    expect(guide).not.toContain('read、write')
    expect(guide).not.toContain('需要新建文件直接 write')
    expect(guide).not.toContain('【文件域现有内容】')
  })

  it('收窄工具面：只出现已授权动词，未授权的 shell/list_novels 不进入提示词', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '第一章.txt'), 'x')
    const guide = await buildDirectoryGuide(cwd, { allowedTools: ['read'], surface: 'list' })
    expect(guide).toContain('read 的越界读写会被系统强制拒绝')
    expect(guide).not.toContain('系统命令工具')
    expect(guide).not.toContain('list_novels')
    expect(guide).not.toContain('需要新建文件直接 write')
    expect(guide).toContain('【文件域现有内容】')
  })

  it('现有内容清单覆盖文件域全树：无按代理的读范围过滤（cwd 围栏之内一律可见）', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '第一章.txt'), 'x')
    await mkdir(join(cwd, '章纲'), { recursive: true })
    await writeFile(join(cwd, '章纲', '001-开篇.md'), 'y')
    await mkdir(join(cwd, '笔记'), { recursive: true })
    await writeFile(join(cwd, '笔记', '灵感.md'), 'z')
    const guide = await buildDirectoryGuide(cwd)
    expect(guide).toContain('- 章纲/001-开篇.md')
    expect(guide).toContain('- 正文/第一章.txt')
    expect(guide).toContain('- 笔记/灵感.md')
  })
})