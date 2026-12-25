<!-- 关于作者面板：软件信息、作者、相关链接与支持方式。
     全部文案取自 constants 真源 settings.ui（about 段 + sections/nav 标题），禁硬编码；
     图片为随包资源（src/renderer/assets/author），经 Vite 资源管线内联/指纹化，不走运行时文件读取。 -->
<template>
  <SettingsSection :title="UI.sections.about">
    <div class="about-panel" data-testid="about-panel">
      <p class="about-intro">{{ ABOUT.intro }}</p>

      <div class="about-meta">
        <div class="about-meta-row">
          <span class="about-meta-label">{{ ABOUT.authorLabel }}</span>
          <span class="about-meta-value" data-testid="about-author-name">{{ ABOUT.authorName }}</span>
        </div>
        <div class="about-meta-row">
          <span class="about-meta-label">{{ UI.appVersion.label }}</span>
          <span class="about-meta-value">{{ version || UI.appVersion.unavailable }}</span>
        </div>
      </div>

      <section class="about-block" data-testid="about-links">
        <h4 class="about-block-title">{{ ABOUT.linksTitle }}</h4>
        <a class="about-repo-link" :href="ABOUT.repoUrl" target="_blank" rel="noopener noreferrer">
          {{ ABOUT.repoLabel }}<span class="about-link-url">{{ ABOUT.repoUrl }}</span>
        </a>
      </section>

      <section class="about-block" data-testid="about-support">
        <h4 class="about-block-title">{{ ABOUT.supportTitle }}</h4>
        <p class="about-support-intro">{{ ABOUT.supportIntro }}</p>
        <!-- 四张支持方式卡片：赞赏码 / 公众号 / 视频号 / 抖音号。网格随内容带宽自适应换列，
             图片按原始比例显示（不裁剪二维码边缘），点击卡片在新窗口打开原图便于扫码 -->
        <div class="about-support-grid">
          <figure v-for="card in supportCards" :key="card.title" class="about-support-card">
            <a :href="card.src" target="_blank" rel="noopener noreferrer" class="about-support-image-link">
              <img :src="card.src" :alt="card.title" class="about-support-image" loading="lazy">
            </a>
            <figcaption class="about-support-caption">
              <span class="about-support-title">{{ card.title }}</span>
              <span v-if="card.hint" class="about-support-hint">{{ card.hint }}</span>
            </figcaption>
          </figure>
        </div>
      </section>
    </div>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, onMounted, type ComputedRef } from 'vue'
import SettingsSection from './SettingsSection.vue'
import { C } from '@shared/app-config'
import { useAppVersion } from '../../composables/useAppVersion'
import rewardImage from '../../assets/author/reward.png'
import officialAccountImage from '../../assets/author/official-account.png'
import wechatChannelsImage from '../../assets/author/wechat-channels.jpg'
import douyinImage from '../../assets/author/douyin.png'

interface SupportCard {
  title: string
  src: string
  hint?: string
}

/** 设置窗口界面文案（真源 defaults/constants.json settings.ui） */
const UI = C().settings.ui
/** 关于作者页文案（真源 settings.ui.about） */
const ABOUT = UI.about

const { version, load: loadVersion } = useAppVersion()
onMounted(() => { void loadVersion() })

const supportCards: ComputedRef<SupportCard[]> = computed(() => [
  { title: ABOUT.rewardTitle, src: rewardImage },
  { title: ABOUT.officialAccountTitle, src: officialAccountImage },
  { title: ABOUT.wechatChannelsTitle, src: wechatChannelsImage },
  { title: ABOUT.douyinTitle, src: douyinImage, hint: ABOUT.douyinHint },
])
</script>

<style scoped>
.about-panel { display: grid; gap: var(--ink-sp-5); }
.about-intro { margin: 0; color: var(--ink-text); font-size: var(--ink-fs-lg); line-height: 1.7; }
.about-meta { display: grid; gap: var(--ink-sp-2); padding: var(--ink-sp-3) var(--ink-sp-4); border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-md); background: var(--ink-panel-raised); }
.about-meta-row { display: flex; align-items: baseline; gap: var(--ink-sp-4); }
.about-meta-label { flex: 0 0 5em; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.about-meta-value { color: var(--ink-text); font-size: var(--ink-fs-base); font-weight: 600; }
.about-block { display: grid; gap: var(--ink-sp-3); }
.about-block-title { margin: 0; padding-bottom: var(--ink-sp-2); border-bottom: 1px solid var(--ink-border-light); color: var(--ink-text); font-size: var(--ink-fs-lg); font-weight: 600; }
.about-repo-link { display: flex; min-height: 24px; align-items: baseline; gap: var(--ink-sp-3); color: var(--ink-accent); font-size: var(--ink-fs-base); text-decoration: none; word-break: break-all; }
.about-repo-link:hover { text-decoration: underline; }
.about-link-url { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.about-support-intro { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.7; }
.about-support-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: var(--ink-sp-4); }
.about-support-card { display: grid; gap: var(--ink-sp-2); margin: 0; padding: var(--ink-sp-3); border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-md); background: var(--ink-panel-raised); }
.about-support-image-link { display: block; border-radius: var(--ink-radius-sm); overflow: hidden; background: var(--ink-panel); }
.about-support-image { display: block; width: 100%; height: auto; object-fit: contain; }
.about-support-caption { display: grid; gap: var(--ink-sp-1); text-align: center; }
.about-support-title { color: var(--ink-text); font-size: var(--ink-fs-base); font-weight: 600; }
.about-support-hint { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); line-height: 1.6; }
</style>
