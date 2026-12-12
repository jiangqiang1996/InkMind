// 供应商配置双文件事务：models.json 与 local/auth.json 必须作为一个可恢复提交单元。
// 调用方须持有 settings-write-queue 的 withSettingsFileLock；本模块只负责原始字节快照、
// 写入失败后的双侧恢复与审计留痕，不负责跨进程锁。
import { lstat, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { replacePlaceholder } from '../../shared/text-template.js'
import { writeJson, writeTextAtomically } from '../fs/json-ops.js'
import { saveAuthMap } from '../fs/local-credentials.js'
import { writeLog } from '../logger.js'

import { describeError } from '../../shared/error-text.js'
interface FileSnapshot {
  exists: boolean
  bytes: Uint8Array
}

interface ProviderConfigTransaction {
  /** 将同一业务操作的全部写盘放入此回调；回调任一写入失败都会恢复两侧原始字节。 */
  write: (action: () => Promise<void>) => Promise<void>
}

async function captureSnapshot(path: string, kind: string): Promise<FileSnapshot> {
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(replacePlaceholder(C().settings.form.transactionPathInvalid, '{kind}', kind))
    }
    return { exists: true, bytes: new Uint8Array(await readFile(path)) }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false, bytes: new Uint8Array() }
    throw err
  }
}

async function backupSnapshot(path: string, snapshot: FileSnapshot, kind: string): Promise<void> {
  if (!snapshot.exists) return
  try {
    // 原子写：崩在备份中途留下截断的 .bak 会毁掉唯一可恢复副本（runtime-settings 同款理由）
    await writeTextAtomically(`${path}.bak`, Buffer.from(snapshot.bytes).toString('utf-8'))
    writeLog('warn', 'settings', `供应商配置事务发现 ${kind} 损坏，已保留备份：${path}.bak`)
  } catch (err) {
    writeLog('error', 'settings', `供应商配置事务发现 ${kind} 损坏且备份失败：${String(err)}`)
    throw new Error(replacePlaceholder(C().settings.form.transactionBackupFailed, '{kind}', kind))
  }
}

function parseSnapshot(snapshot: FileSnapshot, path: string, kind: string): void {
  if (!snapshot.exists) return
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(snapshot.bytes).toString('utf8')) as unknown
  } catch {
    throw new Error(`${replacePlaceholder(C().settings.form.transactionCorrupt, '{kind}', kind)}：${path}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${replacePlaceholder(C().settings.form.transactionCorrupt, '{kind}', kind)}：${path}`)
  }
}

async function assertSnapshotJson(path: string, snapshot: FileSnapshot, kind: string): Promise<void> {
  if (!snapshot.exists) return
  try {
    parseSnapshot(snapshot, path, kind)
  } catch (err) {
    await backupSnapshot(path, snapshot, kind)
    throw err
  }
}

async function restoreSnapshot(path: string, snapshot: FileSnapshot): Promise<void> {
  if (snapshot.exists) {
    // 恢复与正常写入同走原子替换：回滚中途崩溃留下截断主文件，恰好打破「事务保证可恢复」的承诺
    await writeTextAtomically(path, Buffer.from(snapshot.bytes).toString('utf-8'))
    return
  }
  await rm(path, { force: true })
}

/**
 * 在同一设置写锁内执行供应商配置事务。
 * 快照先于业务读改写建立；tx.write 回调覆盖 models/auth 以及同一业务动作附带的绑定文件，
 * 因此 models、auth 或附属文件任一写失败都会恢复两侧原始字节。
 */
export async function withProviderConfigTransaction<T>(
  inkmindDir: string,
  task: (transaction: ProviderConfigTransaction) => Promise<T>
): Promise<T> {
  const modelsPath = join(inkmindDir, C().paths.modelsFile)
  const authPath = join(inkmindDir, C().paths.localDir, C().paths.authFile)
  const [modelsSnapshot, authSnapshot] = await Promise.all([
    captureSnapshot(modelsPath, 'models.json'),
    captureSnapshot(authPath, 'auth.json'),
  ])
  await assertSnapshotJson(modelsPath, modelsSnapshot, 'models.json')
  await assertSnapshotJson(authPath, authSnapshot, 'auth.json')

  let writeStarted = false
  const transaction: ProviderConfigTransaction = {
    write: async action => {
      writeStarted = true
      await action()
    },
  }

  try {
    return await task(transaction)
  } catch (error) {
    if (!writeStarted) throw error
    const rollbackErrors: string[] = []
    for (const [path, snapshot] of [[modelsPath, modelsSnapshot], [authPath, authSnapshot]] as const) {
      try {
        await restoreSnapshot(path, snapshot)
      } catch (rollbackError) {
        const reason = describeError(rollbackError)
        rollbackErrors.push(`${path}: ${reason}`)
        writeLog('error', 'settings', `供应商配置事务回滚失败 path=${path} reason=${reason}`)
      }
    }
    writeLog('error', 'settings', `供应商配置事务失败，已执行双侧恢复 rollbackErrors=${rollbackErrors.length}`)
    if (rollbackErrors.length > 0) {
      throw new Error(`${C().settings.form.transactionRollbackFailed}：${rollbackErrors.join('；')}`, { cause: error })
    }
    throw error
  }
}

/** 事务内部统一写 models/auth；调用方把附属绑定写入同一 transaction.write 回调即可。 */
export async function writeProviderConfigPair(
  transaction: ProviderConfigTransaction,
  inkmindDir: string,
  modelsPath: string,
  models: unknown,
  auth: Record<string, string>
): Promise<void> {
  await transaction.write(async () => {
    await writeJson(modelsPath, models)
    await saveAuthMap(inkmindDir, auth)
  })
}
