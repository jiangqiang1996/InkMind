/**
 * safeStorage 加解密单元测试
 *
 * 覆盖 SafeStorageHelper 静态方法：isAvailable、encrypt、decrypt
 *
 * 契约口径（fail-closed，禁明文兼容值）：加密能力不可用即抛错、明文前缀（plain:）
 * 形态一律按密文格式无效拒绝、合法密文恒为不含冒号的 base64。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: vi.fn(),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}))

import { safeStorage } from 'electron'
import { SafeStorageHelper } from '../../src/main/safe-storage'

describe('SafeStorageHelper', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  describe('isAvailable', () => {
    it('安全存储可用时返回 true', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
      expect(SafeStorageHelper.isAvailable()).toBe(true)
    })

    it('安全存储不可用时返回 false', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false)
      expect(SafeStorageHelper.isAvailable()).toBe(false)
    })

    it('探测本身抛错时归一为不可用（fail-closed，不得向外抛英文错误）', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockImplementation(() => {
        throw new Error('probe boom')
      })
      expect(SafeStorageHelper.isAvailable()).toBe(false)
    })
  })

  describe('encrypt', () => {
    it('安全存储可用时加密并 base64 编码', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
      const mockBuffer = Buffer.from('encrypted-bytes')
      vi.mocked(safeStorage.encryptString).mockReturnValue(mockBuffer)

      const result = SafeStorageHelper.encrypt('my-secret-key')
      expect(safeStorage.encryptString).toHaveBeenCalledWith('my-secret-key')
      expect(result).toBe(mockBuffer.toString('base64'))
    })

    it('安全存储不可用时抛错失败关闭（不产出明文兼容值）', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false)

      expect(() => SafeStorageHelper.encrypt('my-secret-key'))
        .toThrow('系统加密存储不可用，无法加密敏感数据')
      expect(safeStorage.encryptString).not.toHaveBeenCalled()
    })

    it('加密结果为空密文时抛错（空串不得作为可用密文落盘）', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
      vi.mocked(safeStorage.encryptString).mockReturnValue(Buffer.from(''))

      expect(() => SafeStorageHelper.encrypt('')).toThrow('系统加密存储返回空密文')
    })

    it('encryptString 抛错时包装为加密失败并保留原因', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
      vi.mocked(safeStorage.encryptString).mockImplementation(() => {
        throw new Error('dpapi boom')
      })

      expect(() => SafeStorageHelper.encrypt('sk-abc')).toThrow('敏感数据加密失败: dpapi boom')
    })

    it('加密可用路径输出为 base64 且恒不含冒号（与解密侧冒号守卫同口径）', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
      // base64 含 '+'/'/' 等特殊字符的字节，覆盖字符集边界
      vi.mocked(safeStorage.encryptString).mockReturnValue(Buffer.from([0xfb, 0xef, 0xbf]))

      const result = SafeStorageHelper.encrypt('sk-abc123')
      // base64 字符集（A-Za-z0-9+/=）不含 ':'，加密值永不会被解密侧的格式守卫误拒
      expect(result).toMatch(/^[A-Za-z0-9+/=]+$/)
      expect(result).not.toContain(':')
    })
  })

  describe('decrypt', () => {
    it('旧明文前缀值按密文格式无效拒绝（绝不返回明文）', () => {
      expect(() => SafeStorageHelper.decrypt('plain:my-secret-key'))
        .toThrow('敏感数据密文格式无效')
    })

    it('旧明文前缀空内容值同样拒绝（不留空串明文出口）', () => {
      expect(() => SafeStorageHelper.decrypt('plain:'))
        .toThrow('敏感数据密文格式无效')
    })

    it('任意含冒号的值按密文格式无效拒绝（含旧明文多段形态），且不触碰系统解密', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
      expect(() => SafeStorageHelper.decrypt('plain:key:with:colons'))
        .toThrow('敏感数据密文格式无效')
      // 格式守卫先于能力探测与 decryptString：非法输入零系统副作用
      expect(safeStorage.decryptString).not.toHaveBeenCalled()
    })

    it('安全存储可用时解密 base64 编码的密文', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
      const mockBuffer = Buffer.from('encrypted-bytes')
      vi.mocked(safeStorage.decryptString).mockReturnValue('my-secret-key')

      const encoded = mockBuffer.toString('base64')
      const result = SafeStorageHelper.decrypt(encoded)
      expect(safeStorage.decryptString).toHaveBeenCalled()
      expect(result).toBe('my-secret-key')
    })

    it('安全存储不可用时抛错（不再有任何无能力回退通道）', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false)

      expect(() => SafeStorageHelper.decrypt('some-base64-encoded-value'))
        .toThrow('系统加密存储不可用，无法解密敏感数据')
      expect(safeStorage.decryptString).not.toHaveBeenCalled()
    })

    it('安全存储不可用时格式守卫先于能力探测生效（含冒号值报格式无效）', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false)

      expect(() => SafeStorageHelper.decrypt('plain:fallback-key'))
        .toThrow('敏感数据密文格式无效')
      expect(safeStorage.isEncryptionAvailable).not.toHaveBeenCalled()
    })

    it('加密后解密往返一致（安全存储可用）', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
      const original = 'sk-proj-1234567890abcdef'
      const encBuffer = Buffer.from('encrypted-string-bytes')
      vi.mocked(safeStorage.encryptString).mockReturnValue(encBuffer)
      // decryptString 根据传入的 buffer 动态返回：只有与加密产物一致才还原原文
      vi.mocked(safeStorage.decryptString).mockImplementation(buf =>
        buf.equals(encBuffer) ? original : 'WRONG'
      )

      const encrypted = SafeStorageHelper.encrypt(original)
      expect(encrypted).toBe(encBuffer.toString('base64'))
      const decrypted = SafeStorageHelper.decrypt(encrypted)
      expect(decrypted).toBe(original)
    })

    it('安全存储不可用时加密即失败关闭，不存在明文回退往返', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false)
      const original = 'sk-proj-1234567890abcdef'

      expect(() => SafeStorageHelper.encrypt(original))
        .toThrow('系统加密存储不可用，无法加密敏感数据')
      // 加密侧失败关闭后不存在可落盘的明文值，解密侧也无回退通道
      expect(() => SafeStorageHelper.decrypt(original))
        .toThrow('系统加密存储不可用，无法解密敏感数据')
    })

    it('密文为空串时抛「密文为空」错误', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
      expect(() => SafeStorageHelper.decrypt('')).toThrow('敏感数据密文为空，无法解密')
    })

    it('非字符串密文按空值拒绝（类型守卫先于 base64 解码）', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
      expect(() => SafeStorageHelper.decrypt(undefined as unknown as string))
        .toThrow('敏感数据密文为空，无法解密')
      expect(safeStorage.decryptString).not.toHaveBeenCalled()
    })

    it('base64 解码后长度为 0 的密文抛「密文损坏」错误', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
      // '!!!' 不含任何合法 base64 字符,解码结果为空 Buffer(密文截断/乱码形态)
      expect(() => SafeStorageHelper.decrypt('!!!')).toThrow('敏感数据密文损坏，无法解密')
      expect(safeStorage.decryptString).not.toHaveBeenCalled()
    })

    it('base64 解码对字符串输入恒不抛错：含非法字符的密文仍进入系统解密并按损坏归一', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
      // '解' 不是合法 base64 字符（解码时按忽略处理），但 'YWJj' 段仍解出非空字节：
      // 因此解码层不会抛错，损坏判定由系统解密失败统一承担（不得产出明文或英文错误）
      vi.mocked(safeStorage.decryptString).mockImplementation(() => {
        throw new Error('bad decrypt')
      })

      expect(() => SafeStorageHelper.decrypt('解YWJj')).toThrow(
        '敏感数据密文损坏或已由其他系统加密，无法解密'
      )
      expect(safeStorage.decryptString).toHaveBeenCalledTimes(1)
    })

    it('decryptString 抛错时包装为「密文损坏或已由其他系统加密」', () => {
      vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
      vi.mocked(safeStorage.decryptString).mockImplementation(() => {
        throw new Error('bad decrypt')
      })
      expect(() => SafeStorageHelper.decrypt('c29tZS1jaXBoZXI=')).toThrow(
        '敏感数据密文损坏或已由其他系统加密，无法解密'
      )
    })
  })
})
