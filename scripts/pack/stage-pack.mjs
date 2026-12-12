// 打包前置：把构建产物与运行时资产快照到 .pack-staging/，供 electron-builder 读取。
// 背景：out/ 是共享工作目录，多代理并发 dev/build 会在打包压缩途中替换哈希命名资源，
// 导致 electron-builder 读文件 ENOENT。快照后打包输入与并发写入隔离。
import { cp, rm, mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 与姊妹脚本（dist.mjs / fetch-koffi.mjs）同口径：路径相对本文件定位仓库根，
// 不依赖 process.cwd()（cwd 不一定是仓库根）
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
// 只快照当前构建实际产出的三个入口目录：out/ 下历史遗留的已退役入口（如旧 CLI/host 构建）
// 不得随包分发——整目录快照会把它们一起打进 asar，成为无引用的死代码。
const SRC = ['out/main', 'out/preload', 'out/renderer', 'defaults', 'resources']
// resources/ 只快照运行时消费的图标（src/main/app-icon.ts 的候选名，任务栏/标题栏/托盘三处共用）。
// icons/（mac/linux 构建期图标）与 installer/（NSIS 构建期 include）只被 electron-builder 从仓库
// buildResources 读取，不进运行时——整目录快照会把 ~934KB 图标源文件打进 asar，徒增安装包体积、
// asar 哈希与杀软扫描面。
const RUNTIME_RESOURCE_FILES = ['icon.ico', 'icon.png']
const STAGE = join(ROOT, '.pack-staging')

// 快照文件系统操作统一中文报错兜底：打包链路失败需凭日志定位（裸英文堆栈无排障指引）
try {
  await rm(STAGE, { recursive: true, force: true })
  await mkdir(STAGE, { recursive: true })
  // 先完成全部源目录存在性检查（错误信息带各自排障指引），再并发快照。
  // 各源目录互不重叠，串行复制只是把磁盘带宽闲置；并发后 stage 阶段耗时约等于最慢目录。
  const copyTasks = SRC.map(name => ({
    from: name,
    to: name,
    hint: name.startsWith('out/') ? '请先执行 npm run build' : '该目录由版本管理提供，请恢复仓库目录（git checkout / 重新克隆）',
  }))
  for (const task of copyTasks) {
    if (!existsSync(join(ROOT, task.from))) {
      console.error(`[stage-pack] 缺少源目录 ${task.from}/，${task.hint}`)
      process.exit(1)
    }
  }
  await Promise.all(copyTasks.map(async task => {
    if (task.from === 'resources') {
      // 白名单快照（见 RUNTIME_RESOURCE_FILES 注释）；图标缺失 fail-closed（运行时图标缺一即降级默认图标）
      await mkdir(join(STAGE, 'resources'), { recursive: true })
      for (const name of RUNTIME_RESOURCE_FILES) {
        const from = join(ROOT, 'resources', name)
        if (!existsSync(from)) {
          console.error(`[stage-pack] ✖ 缺少运行时图标 resources/${name}（该目录由版本管理提供，请恢复仓库目录）`)
          process.exit(1)
        }
        await cp(from, join(STAGE, 'resources', name))
      }
      console.log(`[stage-pack] 已快照 resources/（仅运行时图标：${RUNTIME_RESOURCE_FILES.join('、')}）→ .pack-staging/resources/`)
      return
    }
    await cp(join(ROOT, task.from), join(STAGE, task.to), { recursive: true })
    console.log(`[stage-pack] 已快照 ${task.from}/ → .pack-staging/${task.to}/`)
  }))
} catch (err) {
  console.error(`[stage-pack] ✖ 快照失败：${err?.code ? `[${err.code}] ` : ''}${err?.message ?? String(err)}（源目录被并发进程占用或磁盘不可写）`)
  process.exit(1)
}

// ---------- 许可协议随包校验（fail-closed） ----------
// electron-builder.yml 以 extraResources 把应用根（apps/desktop）LICENSE 拷进产物 resources/；缺失时
// electron-builder 只 warn 并继续出包，产物缺协议会让用户拿不到完整的开源许可条款。
// 快照阶段先校验，缺失/空壳即拒绝打包。
{
  const licensePath = join(ROOT, 'LICENSE')
  if (!existsSync(licensePath)) {
    console.error('[stage-pack] ✖ 应用根（apps/desktop）缺少 LICENSE：许可协议必须随软件分发（electron-builder.yml extraResources）')
    process.exit(1)
  }
  const license = await readFile(licensePath, 'utf8')
  if (license.trim().length < 200) {
    console.error(`[stage-pack] ✖ LICENSE 内容异常（仅 ${license.trim().length} 字符）：随包协议不得为空壳`)
    process.exit(1)
  }
  console.log(`[stage-pack] 已校验 LICENSE（${license.length} 字符），将由 extraResources 随包分发`)
}
