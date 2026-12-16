<template>
  <main class="welcome-view" aria-label="首次使用导航">
    <section class="welcome-card">
      <div class="welcome-logo" aria-hidden="true">墨</div>
      <h1 class="welcome-title">欢迎使用{{ appName }}</h1>
      <p class="welcome-subtitle">开始创作之前，先为小说与设置选择一个存放目录。</p>

      <ol class="welcome-steps" aria-label="使用步骤">
        <li class="welcome-step">
          <span class="welcome-step-index">1</span>
          <div class="welcome-step-body">
            <strong>选择工作空间</strong>
            <span>所有小说、版本历史与配置都保存在这个目录下。</span>
          </div>
        </li>
        <li class="welcome-step">
          <span class="welcome-step-index">2</span>
          <div class="welcome-step-body">
            <strong>创建第一本小说</strong>
            <span>进入列表页后即可新建或导入小说。</span>
          </div>
        </li>
        <li class="welcome-step">
          <span class="welcome-step-index">3</span>
          <div class="welcome-step-body">
            <strong>与 AI 一起写作</strong>
            <span>在工作台里对话、生成与修订你的故事。</span>
          </div>
        </li>
      </ol>

      <n-alert v-if="errorMessage" type="error" class="welcome-error" :title="errorMessage" closable @close="errorMessage = ''" />

      <n-button
        type="primary"
        size="large"
        class="welcome-action"
        :loading="picking"
        @click="handlePick"
      >
        选择工作空间目录
      </n-button>
      <p class="welcome-hint">之后可随时在「设置 → 作品存放目录」中迁移。</p>
    </section>
  </main>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import { useWorkspaceStore } from '../stores/workspace'
import { markWorkspaceReady } from '../router'
import { describeThrown } from '../utils/errors'
import { discreteMessage } from '../composables/discrete'
import { C } from '@shared/app-config'

const appName = C().app.name
const router = useRouter()
const store = useWorkspaceStore()

// 目录选择 + 迁移在途态：按钮 loading 与防重入共用（NovelListView handlePickDirectory 同口径）
const picking = ref(false)
const errorMessage = ref('')

// 首次选择走 settings.workspaceMigrate（workspaceRoot 为 null 时即初始设置：
// 主进程 migrateWorkspace 对 null 旧根跳过搬迁，直接落盘新根并种子工作空间结构）
const handlePick = async () => {
  if (picking.value) return
  picking.value = true
  errorMessage.value = ''
  try {
    const result = await window.inkmind.workspace.pickDirectory()
    // 用户取消选择：静默留在导航页（门禁不放行）
    if (!result.path) return
    const migration = await window.inkmind.settings.workspaceMigrate({ toPath: result.path })
    if (!migration.success) throw new Error('工作空间设置失败')
    // 先置门禁就绪再导航：守卫的 isWorkspaceConfigured 缓存命中，避免多一次 IPC 往返
    markWorkspaceReady()
    store.workspacePath = result.path
    discreteMessage.success('工作空间已就绪')
    await router.replace('/')
  } catch (error) {
    // 失败留在导航页展示错误（门禁语义：未成功设置绝不放行）
    errorMessage.value = describeThrown(error, '选择工作空间失败')
    void window.inkmind?.log?.write?.('error', `首次使用导航设置工作空间失败: ${errorMessage.value}`, 'welcome')
  } finally {
    picking.value = false
  }
}
</script>

<style scoped>
.welcome-view {
  display: flex;
  height: 100dvh;
  align-items: center;
  justify-content: center;
  padding: var(--ink-sp-6);
  background:
    radial-gradient(760px 420px at 12% -6%, color-mix(in srgb, var(--ink-accent) 9%, transparent), transparent 70%),
    radial-gradient(620px 380px at 96% 4%, color-mix(in srgb, var(--ink-primary) 6%, transparent), transparent 72%),
    var(--ink-bg);
  overflow-y: auto;
}
.welcome-card {
  display: flex;
  width: min(600px, 100%);
  flex-direction: column;
  align-items: center;
  gap: var(--ink-sp-4);
  padding: var(--ink-sp-8) var(--ink-sp-7);
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-2xl);
  background: color-mix(in srgb, var(--ink-surface-card) 92%, transparent);
  box-shadow: var(--ink-shadow-lg);
  backdrop-filter: blur(var(--ink-panel-blur));
  text-align: center;
}
.welcome-logo {
  display: grid;
  width: 56px;
  height: 56px;
  place-items: center;
  border-radius: var(--ink-radius-xl);
  background: var(--ink-primary);
  color: var(--ink-on-primary);
  font-family: var(--ink-font-serif);
  font-size: 26px;
  font-weight: 700;
  box-shadow: var(--ink-shadow-md);
}
.welcome-title {
  color: var(--ink-text);
  font-size: var(--ink-fs-hero);
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1.25;
}
.welcome-subtitle {
  max-width: 420px;
  color: var(--ink-text-sub);
}
.welcome-steps {
  display: flex;
  width: 100%;
  flex-direction: column;
  gap: var(--ink-sp-3);
  margin: var(--ink-sp-2) 0;
  padding: 0;
  list-style: none;
  text-align: left;
}
.welcome-step {
  display: flex;
  align-items: flex-start;
  gap: var(--ink-sp-3);
  padding: var(--ink-sp-4);
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-lg);
  background: var(--ink-surface-card);
  transition: border-color var(--ink-duration-fast) var(--ink-ease-out), box-shadow var(--ink-duration-fast) var(--ink-ease-out), transform var(--ink-duration-fast) var(--ink-ease-out);
}
.welcome-step:hover { border-color: var(--ink-line-strong); box-shadow: var(--ink-shadow-sm); transform: translateY(-2px); }
.welcome-step-index {
  display: flex;
  width: 24px;
  height: 24px;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  border-radius: var(--ink-radius-sm);
  background: var(--ink-accent-soft);
  color: var(--ink-accent);
  font-size: var(--ink-fs-sm);
  font-weight: 600;
}
.welcome-step-body {
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-0);
}
.welcome-step-body strong {
  color: var(--ink-text);
  font-size: var(--ink-fs-xl);
}
.welcome-step-body span {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-base);
}
.welcome-error {
  width: 100%;
  text-align: left;
}
.welcome-action {
  min-width: 220px;
}
.welcome-hint {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
}

/* 墨灵 2.0：首次使用导航页更聚焦、更有仪式感 */
.welcome-card {
  border-radius: 26px;
  gap: var(--ink-sp-5);
  padding: var(--ink-sp-8);
  background: color-mix(in srgb, var(--ink-panel-raised) 82%, transparent);
}
.welcome-logo {
  width: 64px;
  height: 64px;
  border-radius: 20px;
  background: linear-gradient(145deg, var(--ink-primary), color-mix(in srgb, var(--ink-primary) 68%, var(--ink-accent)));
}
.welcome-step {
  border-radius: 16px;
  background: color-mix(in srgb, var(--ink-surface-card) 86%, transparent);
}
.welcome-step-index { border-radius: 999px; }
</style>
