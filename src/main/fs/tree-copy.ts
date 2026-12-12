// 目录树递归复制（asar 安全实现）。
//
// 为什么不用 node:fs/promises 的 cp(recursive)：Node 24 的 fs.cp 在
// internal/fs/cp/cp 中于模块加载时从 fs/promises 解构 opendir 来遍历目录，
// 而 Electron 的 asar 支持没有覆盖 fs.promises.opendir——打包态源路径位于
// <解压目录>/resources/app.asar 内时，cp 恒抛
// ENOENT「<相对路径> not found in <archive>」（出厂技能包交付全链路依赖复制）。
// 本实现只使用 Electron asar 已覆盖的接口：readdir/stat/lstat/readFile/realpath。
//
// 语义：目标已存在时整树覆盖（原子提交由调用方的临时目录 + rename 保证）；
// 源树内出现符号链接或非常规文件即 fail-closed 抛错
// （捆绑目录由应用自身打包，出现这类条目意味着安装包被篡改）。
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

async function copyDir(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true })
  const entries = await readdir(from, { withFileTypes: true })
  for (const entry of entries) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isSymbolicLink()) throw new Error(`源目录树包含符号链接，已拒绝：${source}`)
    if (entry.isDirectory()) {
      await copyDir(source, target)
      continue
    }
    if (!entry.isFile()) throw new Error(`源目录树包含非常规文件，已拒绝：${source}`)
    await writeFile(target, await readFile(source))
  }
}

/**
 * 递归复制目录树（源可以是 app.asar 内的捆绑目录）。
 * 目标不存在时创建；已存在的同名文件被覆盖，目录被合并。
 */
export async function copyTree(from: string, to: string): Promise<void> {
  await copyDir(from, to)
}
