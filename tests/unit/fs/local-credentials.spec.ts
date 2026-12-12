/**
 * 本地凭据（.inkmind/local/auth.json）单元测试
 *
 * 覆盖：
 * - loadAuthMap 只读 local/auth.json（缺失返回空对象）
 * - 解密失败的条目被跳过（跨用户迁移场景）
 * - plain: 前缀明文可跨环境读取
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadAuthMap, loadApiKeys, saveAuthMap, getAuthPath } from '../../../src/main/fs/local-credentials'
import { rmWithRetry } from '../../helpers/cleanup'

// safeStorage 行为可控：dec- 前缀视为可解密密文，其余解密抛错
vi.mock('../../../src/main/safe-storage.js', () => ({
  SafeStorageHelper: {
    isAvailable: () => true,
    encrypt: (value: string) => `enc:${value}`,
    decrypt: (value: string) => {
      if (value.startsWith('plain:')) return value.slice(6)
      if (value.startsWith('dec:')) return value.slice(4)
      throw new Error('无法解密（模拟跨用户迁移）')
    },
  },
}))

// 文件级共享临时目录夹具：各 describe 不再逐字重复脚手架（与 template-store.spec.ts 约定一致）
let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmind-local-credentials-'))
})

afterEach(async () => {
  await rmWithRetry(dir)
})

describe('loadAuthMap', () => {

  it('读取 local/auth.json 条目', async () => {
    await saveAuthMap(dir, { p1: 'plain:key1' })
    const auth = await loadAuthMap(dir)
    expect(auth).toEqual({ p1: 'plain:key1' })
  })

  it('无凭据文件时返回空对象', async () => {
    const auth = await loadAuthMap(dir)
    expect(auth).toEqual({})
  })
})

describe('loadApiKeys', () => {

  it('plain: 与可解密密文返回明文；不可解密条目跳过', async () => {
    await saveAuthMap(dir, {
      ok: 'plain:secret-1',
      enc: 'dec:secret-2',
      broken: 'foreign-machine-ciphertext',
    })
    const keys = await loadApiKeys(dir)
    expect(keys.get('ok')).toBe('secret-1')
    expect(keys.get('enc')).toBe('secret-2')
    expect(keys.has('broken')).toBe(false)
  })

  it('非字符串、空串与解密为空明文的条目被跳过', async () => {
    await mkdir(join(dir, 'local'), { recursive: true })
    await writeFile(getAuthPath(dir), JSON.stringify({
      num: 123,
      empty: '',
      emptyPlain: 'plain:',
      ok: 'plain:kept',
    }), 'utf-8')
    const keys = await loadApiKeys(dir)
    expect(keys.has('num')).toBe(false)
    expect(keys.has('empty')).toBe(false)
    expect(keys.has('emptyPlain')).toBe(false)
    expect(keys.get('ok')).toBe('kept')
  })
})
