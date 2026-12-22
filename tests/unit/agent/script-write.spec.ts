// 剧本事务（main/agent/script-write）单元契约：
// 整集写入的路径准入、结构校验、场号归一、版本落盘、区间核对；按行修补的越界/重叠拒绝。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeWholeScript, patchScript, inspectScriptFile } from '../../../src/main/agent/script-write.js'
import { getVersionRepository, releaseVersionRepository } from '../../../src/main/agent/version-repository.js'
import { C } from '../../../src/shared/app-config.js'
import { parseScript } from '../../../src/shared/script-format.js'
import { hashString } from '../../../src/shared/hash.js'
import { rmWithRetry } from '../../helpers/cleanup'

vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))

const NOVEL_ID = 'novel-script'
const SCRIPT = `${C().dirNames.screenplayBody}/0001-夜雨.script`
const BROKEN = '\uFFFD'

const SAMPLE = `〔集〕第1集 夜雨
〔改编自〕正文/0001-开端.txt 9f2c8a1d

场1 内景 老宅书房 夜
人物：沈砚、管家

△ 雨点砸在窗棂上。

沈砚（低声）：把灯点上。
管家：是。

→ 切至：外景 老宅院 夜

场2 外景 老宅院 夜
人物：沈砚

△ 沈砚站在雨里。
`

let cwd = ''

function domain() {
  return { novelId: NOVEL_ID, cwd }
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-script-write-'))
  await mkdir(join(cwd, C().dirNames.screenplayBody), { recursive: true })
})

afterEach(async () => {
  vi.restoreAllMocks()
  releaseVersionRepository(cwd, NOVEL_ID)
  await rmWithRetry(cwd)
})

describe('script-write / 整集写入', () => {
  it('写入后落盘为规范格式，返回场数/字数/时长与区间', async () => {
    const result = await writeWholeScript(domain(), SCRIPT, SAMPLE, {
      agentId: 'screenplay-writer',
      taskId: 't1',
      ranges: { seconds: { min: 1, max: 100000 } },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.filePath).toBe(SCRIPT)
    expect(result.stats?.scenes).toBe(2)
    expect(result.stats?.words).toBeGreaterThan(0)
    expect(result.range?.ok).toBe(true)
    expect(result.fileChange?.filePath).toBe(SCRIPT)

    const disk = await readFile(join(cwd, SCRIPT), 'utf-8')
    const doc = parseScript(disk)
    expect(doc.header.unitKind).toBe('集')
    expect(doc.scenes.map(scene => scene.number)).toEqual([1, 2])
    expect(doc.scenes[0].cast).toEqual(['沈砚', '管家'])
    expect(disk.endsWith('\n')).toBe(true)
  })

  it('写入时为缺失的血缘指纹补来源/产物 hash，已有指纹不覆盖', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    const source = '来源正文。\n'
    await writeFile(join(cwd, '正文', '0001-开端.txt'), source, 'utf-8')
    const expectedHash = hashString(source).slice(0, 8)
    const header = `〔集〕第1集 血缘\n〔改编自〕正文/0001-开端.txt\n〔已小说化〕正文/0001-开端.txt\n`
    const body = `\n场1 内景 房间 夜\n△ 甲。\n`
    const written = await writeWholeScript(domain(), SCRIPT, `${header}${body}`, { agentId: 'screenplay-writer', taskId: 't1' })
    expect(written.ok).toBe(true)
    const doc = parseScript(await readFile(join(cwd, SCRIPT), 'utf-8'))
    expect(doc.header.sources[0].hash).toBe(expectedHash)
    expect(doc.header.novelized[0].hash).toBe(expectedHash)

    // 整集重写 = 重新改编：已有来源指纹刷新到当前源内容，状态从「源已更新」回到「已同步」
    const refreshed = await writeWholeScript(domain(), SCRIPT, `〔集〕第1集 血缘\n〔改编自〕正文/0001-开端.txt deadbeef\n${body}`, { agentId: 'screenplay-writer', taskId: 't1' })
    expect(refreshed.ok).toBe(true)
    expect(parseScript(await readFile(join(cwd, SCRIPT), 'utf-8')).header.sources[0].hash).toBe(expectedHash)

    const missing = await writeWholeScript(domain(), SCRIPT, `〔集〕第1集 血缘\n〔改编自〕正文/9999-缺失.txt\n${body}`, { agentId: 'screenplay-writer', taskId: 't1' })
    expect(missing.ok).toBe(true)
    expect(parseScript(await readFile(join(cwd, SCRIPT), 'utf-8')).header.sources[0].hash).toBe('')
  })

  it('完整剧本元素经整集写入归一后仍保持类型与顺序（场次修饰/旁白/字幕/音效/音乐/镜头）', async () => {
    const result = await writeWholeScript(domain(), SCRIPT, `〔集〕第1集 完整元素

场1 闪回 内景 老宅书房 夜
人物：沈砚
> 灯影摇晃。
> 门开。
沈砚（画外音）：把灯点上。
旁白：三年前。
字幕：三年后
音效：雷声
音乐：钢琴
镜头：特写 断木屑
-> 外景 街道 日
`, { agentId: 'screenplay-writer', taskId: 't1' })
    expect(result.ok).toBe(true)
    const doc = parseScript(await readFile(join(cwd, SCRIPT), 'utf-8'))
    expect(doc.scenes[0].heading).toMatchObject({ modifier: '闪回', interior: '内景', location: '老宅书房', time: '夜' })
    expect(doc.scenes[0].blocks.map(block => block.type)).toEqual([
      'action', 'action', 'dialogue', 'narration', 'subtitle', 'sfx', 'music', 'shot', 'transition',
    ])
    expect(doc.scenes[0].blocks[2]).toMatchObject({ type: 'dialogue', character: '沈砚', parenthetical: '画外音' })
    expect(doc.scenes[0].blocks[8]).toMatchObject({ type: 'transition', text: '外景 街道 日' })
    expect(doc.stats.characters).toEqual(['沈砚'])
  })

  it('拒绝非剧本路径', async () => {
    const result = await writeWholeScript(domain(), '正文/0001-开端.txt', SAMPLE, { agentId: 'screenplay-writer', taskId: 't1' })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('剧本')
  })

  it('拒绝越界路径与没有场次的空剧本', async () => {
    const traversal = await writeWholeScript(domain(), `${C().dirNames.screenplayBody}/\u0000逃逸.script`, SAMPLE, { agentId: 'screenplay-writer', taskId: 't1' })
    expect(traversal.ok).toBe(false)
    const empty = await writeWholeScript(domain(), SCRIPT, '〔集〕第1集 空\n', { agentId: 'screenplay-writer', taskId: 't1' })
    expect(empty.ok).toBe(false)
    expect(empty.reason).toContain('没有任何场次')
  })

  it('结构错误整集拒收，磁盘保持原样', async () => {
    await writeFile(join(cwd, SCRIPT), SAMPLE, 'utf-8')
    const result = await writeWholeScript(domain(), SCRIPT, '〔集〕第1集 测试\n\n场X 内景 房间 夜\n△ 内容。\n', { agentId: 'screenplay-writer', taskId: 't1' })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('剧本格式错误')
    expect(await readFile(join(cwd, SCRIPT), 'utf-8')).toBe(SAMPLE)
  })

  it('字符完整性闸门拒收', async () => {
    const result = await writeWholeScript(domain(), SCRIPT, `〔集〕第1集 测试\n\n场1 内景 房间 夜\n△ 坏${BROKEN}字。\n`, { agentId: 'screenplay-writer', taskId: 't1' })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('字符完整性')
  })

  it('缺场号/重复场号在落盘前归一重排', async () => {
    const result = await writeWholeScript(domain(), SCRIPT, `〔集〕第1集 测试\n\n场 内景 房间 日\n△ 甲。\n\n场9 外景 街道 夜\n△ 乙。\n`, { agentId: 'screenplay-writer', taskId: 't1' })
    expect(result.ok).toBe(true)
    const disk = await readFile(join(cwd, SCRIPT), 'utf-8')
    const doc = parseScript(disk)
    expect(doc.scenes.map(scene => scene.number)).toEqual([1, 2])
  })
})

describe('script-write / 部分成功（磁盘已写、历史提交失败）', () => {
  const failed = () => new Error(`${C().uiMessages.writeOkHistoryFailed}：模拟历史提交失败`)

  it('整集写入部分成功仍返回合成 FileChangeSummary 与行数统计', async () => {
    await writeFile(join(cwd, SCRIPT), SAMPLE, 'utf-8')
    const modified = SAMPLE.endsWith('\n') ? `${SAMPLE.slice(0, -1)}X\n` : `${SAMPLE}X`
    const repo = getVersionRepository(cwd, NOVEL_ID)
    vi.spyOn(repo, 'write').mockImplementationOnce(async input => {
      await writeFile(join(cwd, input.filePath), input.content, 'utf-8')
      throw failed()
    })
    const result = await writeWholeScript(domain(), SCRIPT, modified, { agentId: 'screenplay-writer', taskId: 't-partial' })
    expect(result.ok).toBe(true)
    expect(result.historyWarning).toContain(C().uiMessages.writeOkHistoryFailed)
    expect(result.fileChange).toMatchObject({
      versionId: '',
      filePath: SCRIPT,
      operation: 'replace',
      taskId: 't-partial',
    })
    expect(result.addedLines).toBeGreaterThan(0)
    expect(result.fileChange?.lineChanges).toBe((result.addedLines ?? 0) + (result.removedLines ?? 0))
    expect(result.content).toBe(await readFile(join(cwd, SCRIPT), 'utf-8'))
  })

  it('整集写入部分成功且基线为 null（新建）时同样合成摘要', async () => {
    const repo = getVersionRepository(cwd, NOVEL_ID)
    vi.spyOn(repo, 'write').mockImplementationOnce(async input => {
      await writeFile(join(cwd, input.filePath), input.content, 'utf-8')
      throw failed()
    })
    const result = await writeWholeScript(domain(), SCRIPT, SAMPLE, {
      agentId: 'screenplay-writer',
      taskId: 't-create-partial',
      baseline: null,
    })
    expect(result.ok).toBe(true)
    expect(result.operation).toBe('create')
    expect(result.fileChange?.taskId).toBe('t-create-partial')
    expect(result.addedLines).toBeGreaterThan(0)
  })

  it('局部修补部分成功仍返回合成摘要与行级统计', async () => {
    await writeFile(join(cwd, SCRIPT), SAMPLE, 'utf-8')
    const lines = SAMPLE.split('\n')
    const patchLine = `${lines[7]}X`
    const repo = getVersionRepository(cwd, NOVEL_ID)
    vi.spyOn(repo, 'write').mockImplementationOnce(async input => {
      await writeFile(join(cwd, input.filePath), input.content, 'utf-8')
      throw failed()
    })
    const result = await patchScript(domain(), SCRIPT, [{ startLine: 8, endLine: 8, text: patchLine }], {
      agentId: 'screenplay-writer',
      taskId: 't-patch-partial',
    })
    expect(result.ok).toBe(true)
    expect(result.historyWarning).toContain(C().uiMessages.writeOkHistoryFailed)
    expect(result.fileChange).toMatchObject({
      versionId: '',
      filePath: SCRIPT,
      operation: 'replace',
      taskId: 't-patch-partial',
    })
    expect(result.addedLines).toBeGreaterThan(0)
    expect(result.fileChange?.lineChanges).toBe((result.addedLines ?? 0) + (result.removedLines ?? 0))
  })

  it('非部分成功的历史错误照常上抛（整集/修补）', async () => {
    await writeFile(join(cwd, SCRIPT), SAMPLE, 'utf-8')
    const repo = getVersionRepository(cwd, NOVEL_ID)
    vi.spyOn(repo, 'write').mockRejectedValueOnce(new Error('磁盘写失败'))
    await expect(writeWholeScript(domain(), SCRIPT, SAMPLE, { agentId: 'screenplay-writer', taskId: 't' }))
      .rejects.toThrow('磁盘写失败')
    vi.spyOn(repo, 'write').mockRejectedValueOnce(new Error('磁盘写失败'))
    const lines = SAMPLE.split('\n')
    await expect(patchScript(domain(), SCRIPT, [{ startLine: 8, endLine: 8, text: `${lines[7]}Y` }], { agentId: 'screenplay-writer', taskId: 't' }))
      .rejects.toThrow('磁盘写失败')
  })
})

describe('script-write / 按行修补', () => {
  it('局部修补保留已有来源指纹，不把「源已更新」误刷成「已同步」', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '来源正文。\n', 'utf-8')
    await writeFile(join(cwd, SCRIPT), SAMPLE, 'utf-8')
    const result = await patchScript(domain(), SCRIPT, [{ startLine: 8, endLine: 8, text: '△ 雨点砸在窗棂上，灯影摇晃。' }], { agentId: 'screenplay-writer', taskId: 't1' })
    expect(result.ok).toBe(true)
    expect(parseScript(await readFile(join(cwd, SCRIPT), 'utf-8')).header.sources[0].hash).toBe('9f2c8a1d')
  })

  it('按行替换并保持结构，写入版本历史', async () => {
    await writeFile(join(cwd, SCRIPT), SAMPLE, 'utf-8')
    const result = await patchScript(domain(), SCRIPT, [{ startLine: 8, endLine: 8, text: '△ 雨点砸在窗棂上，灯影摇晃。' }], { agentId: 'screenplay-writer', taskId: 't1' })
    expect(result.ok).toBe(true)
    const disk = await readFile(join(cwd, SCRIPT), 'utf-8')
    expect(disk).toContain('灯影摇晃')
    expect(parseScript(disk).scenes).toHaveLength(2)
  })

  it('观察台账基线：未观察拒绝、观察后被外部修改拒绝、基线一致放行', async () => {
    await writeFile(join(cwd, SCRIPT), SAMPLE, 'utf-8')
    const base = { agentId: 'screenplay-writer', taskId: 't1' }
    const patch = [{ startLine: 8, endLine: 8, text: '△ 雨点砸在窗棂上，灯影摇晃。' }]
    const unobserved = await patchScript(domain(), SCRIPT, patch, { ...base, baseline: null })
    expect(unobserved.ok).toBe(false)
    expect(unobserved.reason).toBe(C().uiMessages.writeTargetNotObserved)
    const drifted = await patchScript(domain(), SCRIPT, patch, { ...base, baseline: '旧内容' })
    expect(drifted.ok).toBe(false)
    expect(drifted.reason).toBe(C().uiMessages.writeConflictDetected)
    const matched = await patchScript(domain(), SCRIPT, patch, { ...base, baseline: SAMPLE })
    expect(matched.ok).toBe(true)
    expect(await readFile(join(cwd, SCRIPT), 'utf-8')).toContain('灯影摇晃')
  })

  it('越界/重叠补丁拒绝且不改盘', async () => {
    await writeFile(join(cwd, SCRIPT), SAMPLE, 'utf-8')
    const outOfRange = await patchScript(domain(), SCRIPT, [{ startLine: 999, endLine: 1000, text: 'x' }], { agentId: 'screenplay-writer', taskId: 't1' })
    expect(outOfRange.ok).toBe(false)
    const overlap = await patchScript(domain(), SCRIPT, [
      { startLine: 8, endLine: 9, text: 'a' },
      { startLine: 9, endLine: 10, text: 'b' },
    ], { agentId: 'screenplay-writer', taskId: 't1' })
    expect(overlap.ok).toBe(false)
    expect(await readFile(join(cwd, SCRIPT), 'utf-8')).toBe(SAMPLE)
  })

  it('路径/空补丁/非整数行号/文件缺失/结构错误/完整性错误都拒绝', async () => {
    const base = { agentId: 'screenplay-writer', taskId: 't1' }
    expect((await patchScript(domain(), '正文/0001-开端.txt', [{ startLine: 1, endLine: 1, text: 'x' }], base)).ok).toBe(false)
    expect((await patchScript(domain(), SCRIPT, [], base)).ok).toBe(false)
    expect((await patchScript(domain(), `${C().dirNames.screenplayBody}/\u0000逃逸.script`, [{ startLine: 1, endLine: 1, text: 'x' }], base)).ok).toBe(false)
    expect((await patchScript(domain(), SCRIPT, [{ startLine: 1, endLine: 1, text: 'x' }], base)).ok).toBe(false)
    await writeFile(join(cwd, SCRIPT), SAMPLE, 'utf-8')
    expect((await patchScript(domain(), SCRIPT, [{ startLine: 1.5, endLine: 2, text: 'x' }], base)).ok).toBe(false)
    // 结构错误：把场次头改坏
    await writeFile(join(cwd, SCRIPT), SAMPLE.replace('场1 内景', '场X 内景'), 'utf-8')
    expect((await patchScript(domain(), SCRIPT, [{ startLine: 8, endLine: 8, text: '△ 改。' }], base)).ok).toBe(false)
    // 完整性错误
    await writeFile(join(cwd, SCRIPT), SAMPLE, 'utf-8')
    expect((await patchScript(domain(), SCRIPT, [{ startLine: 8, endLine: 8, text: `△ 坏\uFFFD字。` }], base)).ok).toBe(false)
  })
})

describe('script-write / 体检', () => {
  it('读取并返回统计与区间', async () => {
    await writeFile(join(cwd, SCRIPT), SAMPLE, 'utf-8')
    const result = await inspectScriptFile(domain(), SCRIPT, { seconds: { min: 1, max: 100000 } })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.doc.stats.scenes).toBe(2)
    expect(result.range.seconds.ok).toBe(true)
    expect(result.doc.stats.estimatedSeconds).toBeGreaterThanOrEqual(1)
  })

  it('非剧本路径/越界路径/文件缺失返回可读原因', async () => {
    expect((await inspectScriptFile(domain(), '正文/0001-开端.txt')).ok).toBe(false)
    expect((await inspectScriptFile(domain(), `${C().dirNames.screenplayBody}/\u0000逃逸.script`)).ok).toBe(false)
    expect((await inspectScriptFile(domain(), SCRIPT)).ok).toBe(false)
  })
})
