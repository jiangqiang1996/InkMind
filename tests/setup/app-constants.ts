// 测试引导：以出厂常量文件填充 shared/app-config 持有者（C() 的消费前提）。
// 真实应用经 main 引导（main）与 preload 同步注入（renderer）填充；vitest 的 node 环境
// 两者皆无，故 setup 以仓库出厂文件填充，与被测代码的取值真源保持一致。
import { tmpdir } from 'node:os'
import { realpathSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setAppConstants } from '@shared/app-config'
import type { AppConstants } from '@shared/app-constants'

// macOS 的 TMPDIR 默认经 /var 符号链接，绝对路径夹具应与 realpath 返回的路径同形。
if (process.platform === 'darwin') process.env.TMPDIR = realpathSync.native(tmpdir())

const here = dirname(fileURLToPath(import.meta.url))
const constantsPath = resolve(here, '../../defaults/constants.json')
const constants = JSON.parse(readFileSync(constantsPath, 'utf-8')) as AppConstants
// JSON 装载只有编译期断言（运行时无形状校验）：最小形态断言把「段缺失」变成引导期可读错误，
// 而非被测代码深处的 undefined/静默默认
for (const section of ['app', 'ipcChannels', 'novelImport'] as const) {
  if (typeof constants[section] !== 'object' || constants[section] === null) {
    throw new Error(`defaults/constants.json 缺少 ${section} 段：${constantsPath}`)
  }
}
setAppConstants(constants)
