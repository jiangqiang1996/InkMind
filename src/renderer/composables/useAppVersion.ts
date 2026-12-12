// 当前软件版本号读取（设置窗展示用）：单一取数口，主进程经 app.getVersion() 读取
// apps/desktop/package.json 的 version（版本真源），渲染层不自行读盘、不硬编码版本字面量。
// 取不到时回落空串（展示层据此显示占位词），不谎报版本。
import { ref, type Ref } from 'vue'

interface AppVersionState {
  /** 版本号（空串 = 尚未取到或取不到） */
  version: Ref<string>
  /** 取一次版本号 */
  load: () => Promise<void>
}

export function useAppVersion(): AppVersionState {
  const version = ref('')

  async function load(): Promise<void> {
    try {
      const response = await window.inkmind.app.version()
      version.value = typeof response?.version === 'string' ? response.version : ''
    } catch {
      // 桥缺失或 IPC 失败：留空版本号，展示层显示占位词（不抛错打断设置窗渲染）
      version.value = ''
    }
  }

  return { version, load }
}
