/**
 * 章节自动上传技能移植契约：
 * - 技能包完整（SKILL.md + skill.json + references + scripts），projectKind=novel，绑定到发版代理与全局助手；
 * - 支持番茄小说与美团小说（蛙蛙写作 wawawriter.com），用户未指定平台时必须先询问；
 * - 美团流程包含只读巡检、发版前检查、合并投稿文件与最终投稿前用户确认；
 * - 书名被占用时必须提供 3–5 个候选书名让用户选择，选定后先改发版资料书名与封面提示词、
 *   再调用 generate_image（title 显式传新书名）重新出图，最后带新封面路径与 --allow-draft-rename
 *   重新执行 short-story.mjs 发布流程；
 * - 所有脚本跨平台（Windows / macOS / Linux），不依赖 playwright-core 或仅 Windows 脚本。
 */
import { describe, it, expect } from 'vitest'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSkillFrontmatter } from '../../../src/shared/skill-frontmatter'
import { readSkillScriptPolicySync } from '../../../src/main/skills/skills-manager'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const skillDir = join(repoRoot, 'defaults', 'skills', 'chapter-upload')

async function read(rel: string): Promise<string> {
  return (await readFile(join(skillDir, rel), 'utf-8')).replaceAll('\r\n', '\n')
}

describe('chapter-upload 技能移植与书名冲突流程', () => {
  it('技能包具备出厂技能形态并绑定到发版代理与全局助手', async () => {
    const raw = await read('SKILL.md')
    const { fields, body } = parseSkillFrontmatter(raw)
    expect(fields.name).toBe('chapter-upload')
    expect(fields.projectKind).toBe('novel')
    expect(fields.displayName).toBe('章节自动上传')
    expect(fields.description?.length ?? 0).toBeGreaterThan(80)
    expect(body).toContain('## 书名被占用时的处理流程')
    const bindings = JSON.parse(
      await readFile(join(repoRoot, 'defaults', 'agents', 'skill-bindings.json'), 'utf-8'),
    ) as { bindings: Record<string, string[]> }
    expect(bindings.bindings['novel-publish']).toContain('chapter-upload')
    expect(bindings.bindings.global ?? []).not.toContain('chapter-upload')
    expect(bindings.bindings['screenplay-publish']).not.toContain('chapter-upload')
    for (const rel of ['references/api-notes.md', 'references/preflight-checklist.md', 'references/short-story-notes.md', 'scripts/cdp.mjs']) {
      expect((await stat(join(skillDir, rel))).isFile(), `${rel} 应存在`).toBe(true)
    }
  })

  it('书名被占用流程完整：候选书名 → 用户选择 → 改本地书名与封面提示词 → 重新出图 → 重新发布', async () => {
    const { body } = parseSkillFrontmatter(await read('SKILL.md'))
    for (const required of [
      '书名被占用',
      '3-5 个',
      '候选书名',
      'ask_user_question',
      '设计/发版介绍/发版资料.md',
      '设计/封面设计/封面提示词.md',
      'generate_image',
      'title` 显式传新书名',
      '--cover',
      '--allow-draft-rename',
      '重新执行发布流程',
    ]) {
      expect(body, `SKILL.md 应说明「${required}」`).toContain(required)
    }
    // 旧口径「遇到冲突就让作者自行改名并重做封面」不得回流
    for (const rel of ['SKILL.md', 'references/api-notes.md', 'references/preflight-checklist.md', 'references/short-story-notes.md']) {
      const text = await read(rel)
      expect(text, `${rel} 不应再要求作者自行改名`).not.toContain('自行改名并重新生成')
      expect(text, `${rel} 不应再声明不得代做封面`).not.toContain('不得由代理自行生成')
    }
  })

  it('支持美团小说 / 蛙蛙写作：必须平台选择、只读巡检、发版前检查、合并投稿与最终确认', async () => {
    const { fields, body } = parseSkillFrontmatter(await read('SKILL.md'))
    expect(fields.description).toContain('美团')
    expect(fields.description).toContain('蛙蛙写作')
    expect(fields.description).toContain('wawawriter.com')
    expect(fields.description).toContain('必须先用询问工具')
    for (const required of [
      '## 平台选择',
      'ask_user_question',
      '美团小说（蛙蛙写作）',
      'https://wawawriter.com/submission/create',
      'scripts/meituan-publish.mjs',
      'scripts/open-meituan-browser.mjs',
      '--inspect',
      '--preflight',
      '--merge-out',
      '最终投稿前必须用户确认',
      '不做未经验证的一键自动提交',
      '章数必须与本地一致',
      '防误拆归一化',
    ]) {
      expect(body, `SKILL.md 应说明「${required}」`).toContain(required)
    }
  })

  it('短故事脚本标题冲突提示与新流程一致，且不再依赖 playwright-core', async () => {
    const text = await read('scripts/short-story.mjs')
    expect(text).toContain('书名被占用')
    expect(text).toContain('--allow-draft-rename')
    expect(text).toContain('generate_image')
    expect(text).toContain("from './cdp.mjs'")
    expect(text).not.toContain("from 'playwright-core'")
    for (const script of ['upload.mjs', 'verify.mjs', 'check-duplicates.mjs', 'inspect-book.mjs', 'inspect-browser.mjs', 'meituan-publish.mjs']) {
      const source = await read(`scripts/${script}`)
      expect(source, `${script} 应改用内置 CDP 客户端`).toContain("from './cdp.mjs'")
      expect(source).not.toContain("from 'playwright-core'")
    }
    for (const script of ['open-fanqie-browser.mjs', 'open-meituan-browser.mjs']) {
      const source = await read(`scripts/${script}`)
      expect(source, `${script} 应使用跨平台浏览器查找与 CDP 探测`).toContain("from './cdp.mjs'")
      expect(source).not.toContain('msedge.exe')
    }
  })

  it('所有脚本跨平台（无 Windows 专用脚本），文档入口与清单一致', async () => {
    const scripts = await readdir(join(skillDir, 'scripts'))
    for (const name of scripts) {
      expect(/\.(ps1|cmd|bat|vbs)$/i.test(name), `${name} 是仅 Windows 使用的脚本`).toBe(false)
      const source = await read(`scripts/${name}`)
      // 所有脚本统一走跨平台 Node 实现，不依赖 playwright-core
      expect(source, `${name} 不应依赖 playwright-core`).not.toContain("from 'playwright-core'")
    }
    for (const name of ['meituan-publish.mjs', 'open-meituan-browser.mjs']) {
      const source = await read(`scripts/${name}`)
      expect(source, `${name} 不应硬编码 Windows 浏览器路径`).not.toMatch(/Program Files|msedge\.exe|powershell|cmd\.exe/i)
    }
    const cdp = await read('scripts/cdp.mjs')
    expect(cdp).toContain("process.platform === 'win32'")
    expect(cdp).toContain("process.platform === 'darwin'")
    expect(cdp).toContain("process.platform === 'linux'")
    for (const rel of ['SKILL.md', 'references/api-notes.md', 'references/preflight-checklist.md', 'references/short-story-notes.md']) {
      const text = await read(rel)
      expect(text, `${rel} 不应指向 .cmd/.ps1 脚本`).not.toMatch(/\.(cmd|ps1)\b/i)
    }
    const skill = await read('SKILL.md')
    expect(skill).toContain('scripts/open-fanqie-browser.mjs')
    expect(skill).toContain('scripts/open-meituan-browser.mjs')
    expect(skill).toContain('scripts/check-env.mjs')
    expect(skill).toContain('Windows / macOS / Linux')
  })

  it('skill.json 声明全部可执行脚本与路径参数，工具依赖覆盖正文点名工具', async () => {
    const manifest = JSON.parse(await read('skill.json')) as {
      scripts?: Array<{ path: string; pathArgs?: Record<string, unknown> }>
      tools?: string[]
    }
    const paths = new Map((manifest.scripts ?? []).map(item => [item.path, item.pathArgs]))
    for (const script of [
      'scripts/short-story.mjs',
      'scripts/upload.mjs',
      'scripts/verify.mjs',
      'scripts/check-duplicates.mjs',
      'scripts/inspect-book.mjs',
      'scripts/inspect-browser.mjs',
      'scripts/meituan-publish.mjs',
      'scripts/open-fanqie-browser.mjs',
      'scripts/open-meituan-browser.mjs',
      'scripts/check-env.mjs',
    ]) {
      expect(paths.has(script), `${script} 应在 skill.json 声明`).toBe(true)
      expect((await stat(join(skillDir, script))).isFile()).toBe(true)
    }
    const shortStory = paths.get('scripts/short-story.mjs') as { readPathOptions?: string[]; pathOptions?: string[] }
    expect(shortStory.readPathOptions).toEqual(expect.arrayContaining(['--work', '--dir', '--meta', '--cover']))
    expect(shortStory.pathOptions).toEqual(expect.arrayContaining(['--state', '--profile']))
    const meituan = paths.get('scripts/meituan-publish.mjs') as { readPathOptions?: string[]; pathOptions?: string[] }
    expect(meituan.readPathOptions).toEqual(expect.arrayContaining(['--dir', '--work']))
    expect(meituan.pathOptions).toEqual(expect.arrayContaining(['--profile', '--merge-out']))
    expect(manifest.tools).toEqual(expect.arrayContaining([
      'read', 'write', 'edit', 'run_skill_script', 'ask_user_question', 'generate_image',
    ]))
    const policy = readSkillScriptPolicySync(skillDir)
    expect(policy.invalid).toBe(false)
    expect(policy.declared).toBe(true)
    expect(policy.declarations.map(item => item.path).sort()).toEqual([
      'scripts/check-duplicates.mjs',
      'scripts/check-env.mjs',
      'scripts/inspect-book.mjs',
      'scripts/inspect-browser.mjs',
      'scripts/meituan-publish.mjs',
      'scripts/open-fanqie-browser.mjs',
      'scripts/open-meituan-browser.mjs',
      'scripts/short-story.mjs',
      'scripts/upload.mjs',
      'scripts/verify.mjs',
    ])
  })
})
