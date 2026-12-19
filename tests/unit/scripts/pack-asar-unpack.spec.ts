// 打包解包规则契约（electron-builder 的 asarUnpack 语义）
//
// 背景：electron-builder 的 asarUnpack 规则按「相对 app 根的**源路径**」匹配，而不是 asar 内的目标路径：
//   app-builder-lib/out/asar/asarUtil.js → isUnpacked(destination, file, stat) → unpackPattern(file, stat)
//   app-builder-lib/out/util/filter.js  → createFilter(src = appDir) 用源路径求相对路径
// 受管服务入口一旦漏配就仍打在 asar 内（unpacked=false）→ 运行期 import 报 ERR_MODULE_NOT_FOUND。
// 开发态走仓库真实路径，故该缺陷只在打包产物上暴露。
//
// 契约：仍需真实文件的上游程序入口必须命中 asarUnpack；已退役的免费通道不得残留专属规则。
// 判定用 electron-builder 自己的匹配实现（app-builder-lib 的 FileMatcher），
// 不自写 glob 语义——写一份近似实现等于把「规则写反」这件事再复制一遍。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse as parseYaml } from 'yaml'

const APP_ROOT = process.cwd()

interface BuilderConfig {
  asarUnpack?: string[]
}

const builderYaml = readFileSync(join(APP_ROOT, 'electron-builder.yml'), 'utf8')
const builderConfig = parseYaml(builderYaml) as BuilderConfig

/** electron-builder 的解包判定（与 asarUtil.isUnpacked 同一实现：unpackPattern 作用于源路径） */
async function unpackFilter(): Promise<(sourcePath: string) => boolean> {
  const require = createRequire(import.meta.url)
  const modulePath = require.resolve('app-builder-lib/out/fileMatcher.js')
  const { FileMatcher } = (await import(pathToFileURL(modulePath).href)) as {
    FileMatcher: new (from: string, to: string, macroExpander: (value: string) => string, patterns: string[]) => {
      createFilter: () => (file: string, stat: { isDirectory: () => boolean; moduleFullFilePath?: string }) => boolean
    }
  }
  const matcher = new FileMatcher(APP_ROOT, APP_ROOT, value => value, builderConfig.asarUnpack ?? [])
  const filter = matcher.createFilter()
  return sourcePath => filter(join(APP_ROOT, sourcePath), { isDirectory: () => false })
}

describe('打包解包规则契约（asarUnpack 按源路径匹配）', () => {
  it('免费通道退役后不残留专属解包规则', () => {
    expect(builderYaml).not.toMatch(/bansos-router|our-free-model|free-channels/i)
  })

  it('未把无关目录整体解包（只解包需要真实文件的上游程序）', async () => {
    const filter = await unpackFilter()
    expect(filter('vendor/inkmind-assets/index.js')).toBe(false)
  })

  it('PTC 工作进程入口命中 asarUnpack（Node 子进程读不到 asar 内文件）', async () => {
    const filter = await unpackFilter()
    expect(
      filter('node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/process.js'),
      'PTC bootstrap 未解包时打包产物启动 workflow/工作流会以 worker-exit MODULE_NOT_FOUND 整条失败',
    ).toBe(true)
  })
})
