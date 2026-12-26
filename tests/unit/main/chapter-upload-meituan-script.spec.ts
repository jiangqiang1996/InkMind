/**
 * chapter-upload 美团投稿脚本的本地只读命令契约（meituan-publish.mjs）：
 * - --list / --preflight / --merge-out 不依赖浏览器与网络，必须可确定性验证；
 * - 源目录只读（SHA-256 复核），合并产物拒绝写回正文/作品目录；
 * - --preflight 覆盖正文缺号、发版资料缺失/字段缺失、封面缺失等阻塞项；
 * - --merge-out 对行首伪章节标题（第N回量词误拆）做无丢字归一化，且只输出到作品目录之外。
 */
import { describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const script = join(repoRoot, 'defaults', 'skills', 'chapter-upload', 'scripts', 'meituan-publish.mjs')

function runScript(args: string[], cwd: string) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf-8' })
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

async function makeNovel(options: { chapters?: boolean; releaseDoc?: string | null; cover?: boolean } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'inkmind-meituan-script-'))
  const base = join(workspace, '作品')
  const dir = join(base, '正文')
  await mkdir(join(dir, '第一卷'), { recursive: true })
  if (options.chapters !== false) {
    await writeFile(
      join(dir, '第一卷', '0001-第一章 雨夜.txt'),
      '第1章 雨夜\n\n　　第一段正文。\n第2回扑来的风吹灭了灯。\n　　第二段正文。\n',
      'utf-8',
    )
    await writeFile(
      join(dir, '第一卷', '0002-第二章 清晨.txt'),
      '第2章 清晨\n\n　　清晨的段落。\n',
      'utf-8',
    )
  }
  if (options.releaseDoc !== null) {
    await mkdir(join(base, '设计', '发版介绍'), { recursive: true })
    await writeFile(
      join(base, '设计', '发版介绍', '发版资料.md'),
      options.releaseDoc ?? '书名：测试书\n笔名：作者\n简介：简介\n频道：男频\n状态：连载\n分类：玄幻\n标签：热血\n',
      'utf-8',
    )
  }
  if (options.cover !== false) {
    await mkdir(join(base, '设计', '封面设计'), { recursive: true })
    await writeFile(join(base, '设计', '封面设计', '封面.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  }
  return { base, dir, workspace }
}

describe('meituan-publish.mjs 本地只读命令', () => {
  it('--list 按章号输出本地章节并校验源文件未被修改', async () => {
    const { base, dir } = await makeNovel()
    const result = runScript(['--list', '--work', dir], base)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('共 2 章')
    expect(result.stdout).toContain('第1章 雨夜')
    expect(result.stdout).toContain('第2章 清晨')
    expect(result.stdout).toContain('SHA-256 一致')
  })

  it('--preflight 完整资料通过；缺少封面、字段或存在缺号时退出 1 并指出缺项', async () => {
    const ok = await makeNovel()
    const pass = runScript(['--preflight', '--work', ok.dir], ok.base)
    expect(pass.code).toBe(0)
    expect(pass.stdout).toContain('结构检查通过')

    const missingField = await makeNovel({ releaseDoc: '书名：测试书\n简介：简介\n' })
    const failField = runScript(['--preflight', '--work', missingField.dir], missingField.base)
    expect(failField.code).toBe(1)
    expect(failField.stdout).toContain('缺少平台必填字段：笔名')
    expect(failField.stdout).toContain('STOP')

    const noCover = await makeNovel({ cover: false })
    const failCover = runScript(['--preflight', '--work', noCover.dir], noCover.base)
    expect(failCover.code).toBe(1)
    expect(failCover.stdout).toContain('缺少封面图片')

    const noDoc = await makeNovel({ releaseDoc: null })
    const failDoc = runScript(['--preflight', '--work', noDoc.dir], noDoc.base)
    expect(failDoc.code).toBe(1)
    expect(failDoc.stdout).toContain('缺少发版资料')

    const gap = await makeNovel()
    await writeFile(join(gap.dir, '第一卷', '0004-第四章 深夜.txt'), '第4章 深夜\n\n　　正文。\n', 'utf-8')
    const failGap = runScript(['--preflight', '--work', gap.dir], gap.base)
    expect(failGap.code).toBe(1)
    expect(failGap.stdout).toContain('正文缺号')
  })

  it('--merge-out 只在作品目录之外写出，归一化伪章节标题且源文件字节不变', async () => {
    const { base, dir, workspace } = await makeNovel()
    const sourcePath = join(dir, '第一卷', '0001-第一章 雨夜.txt')
    const before = await readFile(sourcePath)

    const inside = runScript(['--merge-out', join(base, 'merge.txt'), '--work', dir], base)
    expect(inside.code).toBe(1)
    expect(inside.stderr).toContain('拒绝把合并产物写进正文/作品目录')

    const out = join(workspace, 'cache', 'merge.txt')
    const merged = runScript(['--merge-out', out, '--work', dir], workspace)
    expect(merged.code).toBe(0)
    expect(merged.stdout).toContain('防误拆归一化：1 处')
    const text = await readFile(out, 'utf-8')
    expect(text).toContain('第1章 雨夜')
    expect(text).toContain('第一段正文。第2回扑来的风吹灭了灯。')
    expect(text).not.toContain('\n第2回扑来的风吹灭了灯。')
    expect(text).toContain('第2章 清晨')
    expect(await readFile(sourcePath)).toEqual(before)
  })

  it('--merge-out 拒绝写出到作品子目录（即便正文目录不叫 正文）', async () => {
    const base = await mkdtemp(join(tmpdir(), 'inkmind-meituan-merge-'))
    const novel = join(base, '我的作品')
    const dir = join(novel, '正文')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, '0001-第一章.txt'), '第1章 开始\n\n　　正文。\n', 'utf-8')
    const result = runScript(['--merge-out', join(novel, '设计', 'merge.txt'), '--work', dir], base)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('拒绝把合并产物写进正文/作品目录')
  })
})
