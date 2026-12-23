// 剧本导出装配（main/export/script-export）：TXT/HTML 的枚举、解析、排序、装配与写盘。
// PDF 分支依赖 Electron 打印窗口，由 ipc/editor-extra 的 export-script 用例覆盖；
// 本规格只走 Node 可直测的路径，覆盖路径准入、单集/全剧、空场与超限边界。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exportScriptToFile } from '../../../src/main/export/script-export'
import { C } from '../../../src/shared/app-config'

const SCRIPT_DIR = (): string => C().dirNames.screenplayBody

/** 最小可解析剧本：集头 + 一场 + 动作行 */
const SAMPLE = '〔集〕第1集 夜雨\n\n场1 内景 房间 夜\n△ 甲推门而入。\n'

let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-script-export-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** 在作品目录下写一集剧本，返回作品内相对路径 */
async function writeEpisode(fileName: string, content: string = SAMPLE): Promise<string> {
  const rel = `${SCRIPT_DIR()}/${fileName}`
  await mkdir(join(dir, SCRIPT_DIR()), { recursive: true })
  await writeFile(join(dir, rel), content, 'utf-8')
  return rel
}

function request(overrides: Partial<Parameters<typeof exportScriptToFile>[0]> = {}): Parameters<typeof exportScriptToFile>[0] {
  return {
    cwd: dir,
    novelName: '夜雨集',
    author: '作者甲',
    format: 'txt',
    all: false,
    outputPath: join(dir, 'out.txt'),
    ...overrides,
  }
}

describe('script-export / 路径准入', () => {
  it('非 剧本/ 下的路径直接拒绝，不做任何读盘', async () => {
    await expect(exportScriptToFile(request({ path: '设计/角色.md' }))).rejects.toThrow(`只能导出 ${SCRIPT_DIR()}/ 下的 .script 文件`)
    await expect(exportScriptToFile(request({ path: `${SCRIPT_DIR()}/0001-夜雨.txt` }))).rejects.toThrow(`只能导出 ${SCRIPT_DIR()}/ 下的 .script 文件`)
  })
})

describe('script-export / 单集', () => {
  it('TXT：写盘并返回集数与字节回执', async () => {
    const rel = await writeEpisode('0001-夜雨.script')
    const outputPath = join(dir, '单集.txt')
    const receipt = await exportScriptToFile(request({ path: rel, outputPath }))
    expect(receipt).toMatchObject({ path: outputPath, format: 'txt', episodeCount: 1 })
    const text = await readFile(outputPath, 'utf-8')
    expect(text).toContain('第1集')
    expect(receipt.bytes).toBe(Buffer.byteLength(text, 'utf8'))
  })

  it('HTML：写盘并带场景标题结构', async () => {
    const rel = await writeEpisode('0001-夜雨.script')
    const outputPath = join(dir, '单集.html')
    const receipt = await exportScriptToFile(request({ path: rel, format: 'html', outputPath }))
    expect(receipt).toMatchObject({ format: 'html', episodeCount: 1 })
    expect(await readFile(outputPath, 'utf-8')).toContain('class="scene-heading"')
  })

  it('无场次的单集直接报错', async () => {
    const rel = await writeEpisode('0001-空.script', '〔集〕第1集 空\n')
    await expect(exportScriptToFile(request({ path: rel }))).rejects.toThrow('剧本没有任何场次，无法导出')
  })

  it('超过读盘上限的剧本文件报错', async () => {
    const max = C().limits.readMaxBytes
    const rel = await writeEpisode('0001-大.script', 'x'.repeat(max + 1))
    await expect(exportScriptToFile(request({ path: rel }))).rejects.toThrow('剧本文件过大，无法导出')
  })
})

describe('script-export / 全剧', () => {
  it('按集号自然序合并，跳过空场集', async () => {
    await writeEpisode('0010-十.script', '〔集〕第10集 十\n\n场1 内景 房间 夜\n△ 十。\n')
    await writeEpisode('0002-二.script', '〔集〕第2集 二\n\n场1 内景 房间 夜\n△ 二。\n')
    await writeEpisode('0005-空.script', '〔集〕第5集 空\n')
    const outputPath = join(dir, '全剧.txt')
    const receipt = await exportScriptToFile(request({ all: true, outputPath }))
    expect(receipt.episodeCount).toBe(2)
    const text = await readFile(outputPath, 'utf-8')
    expect(text).not.toContain('第5集')
    expect(text.indexOf('第2集')).toBeGreaterThanOrEqual(0)
    expect(text.indexOf('第2集')).toBeLessThan(text.indexOf('第10集'))
  })

  it('空剧本目录报错', async () => {
    await expect(exportScriptToFile(request({ all: true }))).rejects.toThrow('剧本目录为空，没有可导出的集')
  })

  it('只有空场集时与空目录同口径报错', async () => {
    await writeEpisode('0001-空.script', '〔集〕第1集 空\n')
    await expect(exportScriptToFile(request({ all: true }))).rejects.toThrow('剧本没有任何场次，无法导出')
  })
})
