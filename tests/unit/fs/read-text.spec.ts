import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readTextIfExists } from '../../../src/main/fs/read-text'
import { rmWithRetry } from '../../helpers/cleanup'

const roots: string[] = []

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'inkmind-read-text-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rmWithRetry(root)))
})

describe('readTextIfExists', () => {
  it('存在的文件读回 UTF-8 文本', async () => {
    const root = await makeRoot()
    const file = join(root, 'a.txt')
    await writeFile(file, '正文', 'utf-8')
    await expect(readTextIfExists(file)).resolves.toBe('正文')
  })

  it('ENOENT 返回 null 且不触发 onError', async () => {
    const root = await makeRoot()
    const onError = vi.fn()
    await expect(readTextIfExists(join(root, 'missing.txt'), onError)).resolves.toBeNull()
    expect(onError).not.toHaveBeenCalled()
  })

  it('非 ENOENT 故障先回调留痕再原样上抛', async () => {
    const root = await makeRoot()
    const dir = join(root, 'as-file')
    await mkdir(dir)
    const onError = vi.fn()
    await expect(readTextIfExists(dir, onError)).rejects.toBeTruthy()
    expect(onError).toHaveBeenCalledTimes(1)
    await rm(dir, { recursive: true, force: true })
  })
})
