// 区块树纯逻辑：单元键派生、占位符替换、路径守卫、深度与唯一性
import { describe, expect, it } from 'vitest'
import {
  assembleGoal,
  assembleWritePaths,
  assertUniqueBlockIds,
  blockTreeDepth,
  collectBlocks,
  collectTasks,
  hasUnresolvedPlaceholder,
  isRelativeWorkspacePath,
  normalizeDeclaredPath,
  normalizeDeclaredPathTemplate,
  primaryArtifactOf,
  renderInstructionPlaceholders,
  safeSegment,
  taskLabelOf,
  unitKeyOf,
  unitLabelOf,
} from '../../../src/shared/pipeline/plan.js'
import type { PipelineBlock, PipelineTaskBlock } from '../../../src/shared/types/pipeline.js'

const task = (id: string, goal = ''): PipelineBlock => ({
  kind: 'task',
  id,
  goal,
  agentId: 'writer',
})

const loop = (id: string, children: PipelineBlock[]): PipelineBlock => ({
  kind: 'loop',
  id,
  source: { kind: 'chapters', from: 'outline' },
  children,
})

const group = (id: string, children: PipelineBlock[]): PipelineBlock => ({
  kind: 'group',
  id,
  mode: 'sequence',
  children,
})

describe('unitKeyOf', () => {
  it('单次区块的键只有区块路径与 task id', () => {
    expect(unitKeyOf(['写章'], [], '正文')).toBe('写章::正文')
  })

  it('循环内单元的键含项标签（路径分隔符折成连字符）', () => {
    expect(unitKeyOf(['写章'], ['第一卷/0003-开端'], '正文')).toBe('写章::第一卷-0003-开端::正文')
  })

  it('嵌套循环的全部外层项标签都进键（同名内层项不折叠）', () => {
    expect(unitKeyOf(['卷循环', '章循环'], ['第一卷', '0001-开端'], '正文'))
      .toBe('卷循环::章循环::第一卷::0001-开端::正文')
    expect(unitKeyOf(['卷循环', '章循环'], ['第二卷', '0001-开端'], '正文'))
      .toBe('卷循环::章循环::第二卷::0001-开端::正文')
  })

  it('路径分隔符与非法字符折成安全形态（运行记录分片文件名安全）', () => {
    const key = unitKeyOf(['写章'], ['第一卷\\0003:开端'], '正文')
    // 键用 :: 连接各段（分隔符本身不是路径字符）；逐段内不得出现文件名非法字符
    for (const segment of key.split('::')) expect(segment).not.toMatch(/[\\/:*?"<>|]/)
    expect(key).toBe('写章::第一卷-0003-开端::正文')
  })

  it('空片段与控制字符回退/折成下划线（safeSegment 契约）', () => {
    expect(safeSegment('///')).toBe('_')
    expect(safeSegment('  ')).toBe('_')
    expect(safeSegment('甲\u0007乙\u007f丙\t丁')).toBe('甲-乙-丙-丁')
  })
})

describe('占位符替换', () => {
  it('函数形式替换：产出文本中的 $& 不被二次解释', () => {
    const values = new Map([['name', '$& 与 $1']])
    expect(renderInstructionPlaceholders('章节 {{name}}', values)).toBe('章节 $& 与 $1')
  })

  it('同名占位符全局替换', () => {
    const values = new Map([['item.name', '0001-开端']])
    expect(renderInstructionPlaceholders('{{item.name}} 与 {{item.name}}', values)).toBe('0001-开端 与 0001-开端')
  })

  it('替换值含另一个占位符时保持字面量，且不受 Map 顺序影响', () => {
    const values = new Map([['input', '请写 {{item.name}}'], ['item.name', '开端']])
    expect(renderInstructionPlaceholders('{{input}} / {{item.name}}', values)).toBe('请写 {{item.name}} / 开端')
    expect(renderInstructionPlaceholders('{{input}} / {{item.name}}', new Map([...values].reverse()))).toBe('请写 {{item.name}} / 开端')
  })

  it('替换表外的占位符原样保留（缺省即缺省）', () => {
    expect(renderInstructionPlaceholders('{{unknown}}', new Map([['input', 'x']]))).toBe('{{unknown}}')
  })

  it('目标装配注入运行输入与项占位符', () => {
    const assembled = assembleGoal(
      { ...task('t') as PipelineTaskBlock, goal: '写 {{input}} 到 {{item.file}}' },
      { label: '第一卷/0001-开端', path: '正文/第一卷/0001-开端.txt', placeholders: { 'item.file': '正文/第一卷/0001-开端.txt' } },
      '一段灵感',
    )
    expect(assembled).toBe('写 一段灵感 到 正文/第一卷/0001-开端.txt')
  })

  it('输出路径装配与目标共用同一套占位符', () => {
    const paths = assembleWritePaths(
      ['正文/{{item.file}}.txt'],
      { label: 'l', path: '章纲/0001-开端.md', placeholders: { 'item.file': '章纲/0001-开端.md' } },
      '',
    )
    expect(paths).toEqual(['正文/章纲/0001-开端.md.txt'])
  })

  it('残余占位符检测', () => {
    expect(hasUnresolvedPlaceholder('正文/{{item.name}}.txt')).toBe(true)
    expect(hasUnresolvedPlaceholder('正文/0001.txt')).toBe(false)
  })

})

describe('任务展示名（程序派生）', () => {
  it('代理名 · 目标首行（多行目标取首个非空行）', () => {
    expect(taskLabelOf({ kind: 'task', id: 'a', agentId: 'writer', goal: '\n  写第一章正文\n补充说明' }))
      .toBe('正文创作代理 · 写第一章正文')
  })

  it('目标为空时只出代理名（不落裸 id）', () => {
    expect(taskLabelOf({ kind: 'task', id: 'a', agentId: 'writer', goal: '  ' })).toBe('正文创作代理')
  })

  it('未知代理回退为代理 id', () => {
    expect(taskLabelOf({ kind: 'task', id: 'a', agentId: 'my-agent', goal: '做点事' })).toBe('my-agent · 做点事')
  })

  it('单元展示名附加循环项标签；主产物正文优先否则首条', () => {
    const t = { kind: 'task' as const, id: 'a', agentId: 'writer', goal: '写正文' }
    expect(unitLabelOf(t)).toBe('正文创作代理 · 写正文')
    expect(unitLabelOf(t, { label: '第一卷', path: '正文/第一卷', placeholders: {} })).toBe('正文创作代理 · 写正文｜第一卷')
    expect(primaryArtifactOf(['资料库/a.md', '正文/0001.txt'])).toBe('正文/0001.txt')
    expect(primaryArtifactOf(['资料库/a.md'])).toBe('资料库/a.md')
    expect(primaryArtifactOf([])).toBeUndefined()
  })
})

describe('声明式路径守卫', () => {
  it('工作空间相对路径判定', () => {
    expect(isRelativeWorkspacePath('正文/0001.txt')).toBe(true)
    expect(isRelativeWorkspacePath('../越界.txt')).toBe(false)
    expect(isRelativeWorkspacePath('/绝对路径.txt')).toBe(false)
    expect(isRelativeWorkspacePath('C:\\盘符.txt')).toBe(false)
    expect(isRelativeWorkspacePath('')).toBe(false)
  })

  it('词法口径与写盘道 isSafeRelativePath 对齐（冒号/段尾点空格/目录尾斜杠）', () => {
    // NTFS 备用数据流冒号：写入道运行期必拒，编译期就按同一把尺拒绝（烧 token 前拒绝）
    expect(isRelativeWorkspacePath('资料/x:stream.md')).toBe(false)
    // 段尾点/空格（Win32 静默归一等价于另一路径）
    expect(isRelativeWorkspacePath('资料/卷一 /a.md')).toBe(false)
    expect(isRelativeWorkspacePath('资料/草稿./a.md')).toBe(false)
    // 目录产物的单个尾斜杠合法
    expect(isRelativeWorkspacePath('资料/')).toBe(true)
    expect(isRelativeWorkspacePath('正文/卷一/')).toBe(true)
    expect(isRelativeWorkspacePath('正文\\卷一\\')).toBe(true)
  })

  it('空段、`.` 段、控制字符、Windows 非法字符与保留设备名一律拒（与 isSafeRelativePath 同口径）', () => {
    for (const path of [
      '资料//x.md',
      '资料/./x.md',
      './资料/x.md',
      '资料//',
      '资料/x\u0007.md',
      '资料/x?.md',
      '资料/CON',
      '资料/con.txt',
      'NUL/x.md',
    ]) {
      expect(isRelativeWorkspacePath(path), JSON.stringify(path)).toBe(false)
    }
    expect(isRelativeWorkspacePath('资料/CONSOLE.md')).toBe(true)
  })

  it('归一去掉 ./ 前缀', () => {
    expect(normalizeDeclaredPath('./正文/0001.txt', '输出声明路径')).toBe('正文/0001.txt')
    expect(normalizeDeclaredPath('正文\\0001.txt', '输出声明路径')).toBe('正文/0001.txt')
  })

  it('首尾空白不得被静默裁剪成另一条路径', () => {
    expect(() => normalizeDeclaredPath(' 正文/0001.txt', '输出声明路径')).toThrow(/首尾空白/)
    expect(() => normalizeDeclaredPath('正文/0001.txt ', '输出声明路径')).toThrow(/首尾空白/)
  })

  it('未替换的占位符与越界路径都抛中文错误', () => {
    expect(() => normalizeDeclaredPath('正文/{{item.name}}.txt', '输出声明路径')).toThrow(/含未替换的占位符/)
    expect(() => normalizeDeclaredPath('../越界.txt', '输出声明路径')).toThrow(/必须是工作空间相对路径/)
  })

  it('声明式路径模板：合法占位符按白名单探测并归一，未知占位符与非规范段拒绝', () => {
    expect(normalizeDeclaredPathTemplate('./正文\\{{item.name}}.txt', '输出声明路径')).toBe('正文/{{item.name}}.txt')
    expect(normalizeDeclaredPathTemplate('{{item.file}}/{{item.index}}-{{item.total}}-{{input}}.md', '输出声明路径'))
      .toBe('{{item.file}}/{{item.index}}-{{item.total}}-{{input}}.md')
    expect(() => normalizeDeclaredPathTemplate('正文/{{unknown}}.md', '输出声明路径')).toThrow(/无法解析的占位符/)
    expect(() => normalizeDeclaredPathTemplate('正文//x.md', '输出声明路径')).toThrow(/规范的工作空间相对路径/)
    expect(() => normalizeDeclaredPathTemplate('正文/./x.md', '输出声明路径')).toThrow(/规范的工作空间相对路径/)
    expect(() => normalizeDeclaredPathTemplate(' 正文/x.md', '输出声明路径')).toThrow(/首尾空白/)
  })
})

describe('区块树遍历', () => {
  it('嵌套深度逐层累加（每个容器 +1，任务自身为 1）', () => {
    expect(blockTreeDepth([task('a')])).toBe(1)
    expect(blockTreeDepth([loop('l', [task('a')])])).toBe(2)
    expect(blockTreeDepth([loop('l', [loop('l2', [group('g', [task('a')])])])])).toBe(4)
  })

  it('空树的深度为 0', () => {
    expect(blockTreeDepth([])).toBe(0)
  })

  it('区块 id 重复即抛错（重复 id 会让单元键碰撞）', () => {
    expect(() => assertUniqueBlockIds([task('a'), task('a')])).toThrow(/区块 ID 重复/)
    expect(() => assertUniqueBlockIds([task('a'), loop('l', [task('a')])])).toThrow(/区块 ID 重复/)
    expect(() => assertUniqueBlockIds([task('a'), task('b')])).not.toThrow()
  })

  it('collectTasks / collectBlocks 含递归子树', () => {
    const blocks = [task('a'), loop('l', [group('g', [task('b')])]), task('c')]
    expect(collectTasks(blocks).map(item => item.id)).toEqual(['a', 'b', 'c'])
    expect(collectBlocks(blocks).map(item => item.id)).toEqual(['a', 'l', 'g', 'b', 'c'])
  })
})
