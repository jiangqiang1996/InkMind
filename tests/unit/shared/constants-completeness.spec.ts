/**
 * 常量完整性对账：源码消费的每个 C().<段>.<键> 都必须存在于出厂 defaults/constants.json。
 *
 * 背景（真实回归）：validation.chatTextMaxLength 在 AppConstants 类型中声明、四处消费，
 * 但 constants.json 漏配——装载器 `as unknown as AppConstants` 强转掩盖缺键，
 * 全局助手对话被 requireString 默认 255 字符钳死、替换串上限静默失效，类型检查与既有测试均不报警。
 * 本用例以出厂文件对账源码静态引用，缺键即失败（新增消费点漏配常量在单测层就被拦下）。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import factory from '../../../defaults/constants.json'
import { C } from '../../../src/shared/app-config'

const repoRoot = join(__dirname, '..', '..', '..')
const srcRoot = join(repoRoot, 'src')

function collectSourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) files.push(...collectSourceFiles(full))
    else if (entry.endsWith('.ts') || entry.endsWith('.vue')) files.push(full)
  }
  return files
}

// C().<段>.<键> 的静态引用（不含 C().a.b.c 深层第三级与 C()['x'] 动态形态——
// 前者由段内对象整体存在性覆盖，后者全仓无用例）。
// (?!\*) 排除注释里的通配写法（如「C().limits.directoryScan* 单一来源」）——键族引用非键名
const ACCESS_PATTERN = /C\(\)\.([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)(?![\w$*])/g

describe('defaults/constants.json 完整性', () => {
  it('源码消费的每个 C() 二级键都存在于出厂常量文件', () => {
    const constants = factory as unknown as Record<string, Record<string, unknown>>
    const missing: string[] = []
    for (const file of collectSourceFiles(srcRoot)) {
      const text = readFileSync(file, 'utf-8')
      for (const match of text.matchAll(ACCESS_PATTERN)) {
        const [, section, key] = match
        const sectionValue = constants[section]
        // 段本身缺失或键缺失都记为缺配（段缺失属更严重的结构漂移）
        if (sectionValue === undefined || !(key in sectionValue)) {
          missing.push(`${relative(repoRoot, file)}: C().${section}.${key}`)
        }
      }
    }
    expect(missing, `以下常量消费点在 defaults/constants.json 中缺失：\n${[...new Set(missing)].join('\n')}`).toEqual([])
  })
  it('validation.chatTextMaxLength 为正整数（回归钉：缺键曾使全局助手对话被 255 字符钳死）', () => {
    const value = (factory as unknown as Record<string, Record<string, unknown>>).validation.chatTextMaxLength
    expect(Number.isInteger(value) && (value as number) > 0).toBe(true)
  })
  it('novelImport 弹窗与导入态文案段齐备（弹窗入口与列表卡片同源消费）', () => {
    const section = (factory as unknown as Record<string, Record<string, unknown>>).novelImport
    const dialog = section.importDialog as Record<string, unknown>
    const states = section.states as Record<string, unknown>
    for (const key of ['title', 'pickFilesLabel', 'pickDirsLabel', 'sendLabel', 'cancelLabel', 'emptyHint', 'sentToast', 'skippedSummary']) {
      expect(typeof dialog[key], `novelImport.importDialog 缺键 ${key}`).toBe('string')
    }
    for (const key of ['importingLabel', 'importingHint', 'failedLabel', 'failedHint', 'duplicateHint']) {
      expect(typeof states[key], `novelImport.states 缺键 ${key}`).toBe('string')
    }
    // 弹窗确定后注入对话的等价指令模板必须带来源占位符（缺占位符会让导入指令丢掉路径）
    expect(String(section.assistantTemplate)).toContain('{sources}')
    expect(dialog.title).toBe(C().novelImport.importDialog.title)
  })

  it('IpcChannelNames 接口键域与 ipcChannels 常量逐键一致（防类型声明孤儿频道：C().ipcChannels.X 运行时是 undefined）', () => {
    const constants = factory as unknown as Record<string, Record<string, unknown>>
    const declared = Object.keys(constants.ipcChannels).sort()
    const source = readFileSync(join(srcRoot, 'shared', 'app-constants.ts'), 'utf-8')
    const block = /export interface IpcChannelNames \{([\s\S]*?)\n\}/.exec(source)
    expect(block, '未找到 IpcChannelNames 接口').not.toBeNull()
    const typed = [...block![1].matchAll(/^\s*([A-Z0-9_]+):\s*string/mg)].map(match => match[1]).sort()
    expect(typed, 'IpcChannelNames 与 defaults/constants.json 的 ipcChannels 键域不一致').toEqual(declared)
    const values = Object.values(constants.ipcChannels ?? {})
    expect(new Set(values).size, 'ipcChannels 存在重复频道值').toBe(values.length)
    for (const [key, value] of Object.entries(constants.ipcChannels ?? {})) {
      expect(String(value), `ipcChannels.${key} 须为 module:action 形态`).toMatch(/^[a-z0-9-]+(?::[a-z0-9-]+)+$/)
    }
  })
})
