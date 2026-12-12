// safeStorage 加解密（ADR-017：API Key 加密存储 + 运行时注入）
import { safeStorage } from 'electron'

import { describeError } from '../shared/error-text.js'
/**
 * 敏感数据存储入口。
 *
 * 加密能力不可用时必须失败关闭：调用方会直接收到异常，禁止生成明文兼容值，
 * 避免凭据、授权码绑定标识等敏感数据以明文落盘。
 */
export class SafeStorageHelper {
  static isAvailable(): boolean {
    try {
      return safeStorage.isEncryptionAvailable()
    } catch {
      return false
    }
  }

  static encrypt(plainText: string): string {
    if (!SafeStorageHelper.isAvailable()) {
      throw new Error('系统加密存储不可用，无法加密敏感数据')
    }
    let encoded: string
    try {
      encoded = safeStorage.encryptString(plainText).toString('base64')
    } catch (err) {
      throw new Error(`敏感数据加密失败: ${describeError(err)}`)
    }
    if (!encoded) throw new Error('系统加密存储返回空密文')
    return encoded
  }

  static decrypt(storedValue: string): string {
    // 不识别任何明文前缀：旧明文值与损坏密文统一走解密失败路径。
    if (typeof storedValue !== 'string' || !storedValue) {
      throw new Error('敏感数据密文为空，无法解密')
    }
    // 合法 safeStorage 密文为 base64，不含冒号；旧明文前缀形态在这里直接失败。
    if (storedValue.includes(':')) {
      throw new Error('敏感数据密文格式无效')
    }
    if (!SafeStorageHelper.isAvailable()) {
      throw new Error('系统加密存储不可用，无法解密敏感数据')
    }
    // base64 解码对字符串输入恒不抛错（非法字符按忽略处理），格式无效的形态由
    // 上方冒号守卫与下方空解码结果两条判定覆盖，无需额外 catch 分支
    const buffer = Buffer.from(storedValue, 'base64')
    if (buffer.length === 0) {
      throw new Error('敏感数据密文损坏，无法解密')
    }
    try {
      return safeStorage.decryptString(buffer)
    } catch {
      throw new Error('敏感数据密文损坏或已由其他系统加密，无法解密')
    }
  }
}
