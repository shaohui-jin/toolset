<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import type { CopyHintStyle, Settings } from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'

/**
 * 设置。本机偏好，存在 userData/settings.json。
 *
 * 目前只有复制提示相关：总开关 + 样式（卡片 / 胶囊，默认卡片）。
 * 改一项存一项，下一次复制立刻生效。
 */

const current = ref<Settings | null>(null)
const loading = ref(true)
const saving = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
let noticeTimer: ReturnType<typeof setTimeout> | null = null

const STYLE_OPTIONS: { id: CopyHintStyle; name: string; desc: string }[] = [
  { id: 'card', name: '卡片', desc: '带内容预览与次要动作，信息更全' },
  { id: 'pill', name: '胶囊', desc: '只留类型与主动作，最轻' }
]

function flash(message: string): void {
  if (noticeTimer) clearTimeout(noticeTimer)
  notice.value = message
  noticeTimer = setTimeout(() => {
    notice.value = null
    noticeTimer = null
  }, 1600)
}

async function load(): Promise<void> {
  loading.value = true
  error.value = null
  const result = await window.toolset.settingsGet()
  loading.value = false
  if (result.ok) current.value = result.data
  else error.value = result.error
}

async function persist(patch: Partial<Settings>): Promise<boolean> {
  saving.value = true
  error.value = null
  const result = await window.toolset.settingsSet(patch)
  saving.value = false
  if (!result.ok) {
    error.value = result.error
    return false
  }
  current.value = result.data
  flash('已保存')
  return true
}

async function toggleHint(): Promise<void> {
  const value = current.value
  if (!value || saving.value) return
  const previous = value.copyHint
  current.value = { ...value, copyHint: !previous }
  const ok = await persist({ copyHint: !previous })
  if (!ok && current.value) current.value = { ...current.value, copyHint: previous }
}

async function pickStyle(style: CopyHintStyle): Promise<void> {
  const value = current.value
  if (!value || saving.value || value.copyHintStyle === style) return
  const previous = value.copyHintStyle
  current.value = { ...value, copyHintStyle: style }
  const ok = await persist({ copyHintStyle: style })
  if (!ok && current.value) current.value = { ...current.value, copyHintStyle: previous }
}

onMounted(() => {
  void load()
})

onUnmounted(() => {
  if (noticeTimer) clearTimeout(noticeTimer)
})
</script>

<template>
  <section class="page settings-page">
    <PageHead icon="settings" title="设置" sub="本机偏好，只存在这台电脑上，不上传。" />

    <p v-if="error" class="notice danger">{{ error }}</p>
    <p v-if="notice" class="notice">{{ notice }}</p>

    <p v-if="loading && !current" class="empty">正在读取设置…</p>

    <template v-else-if="current">
      <div class="set-card">
        <div class="set-row">
          <div class="set-text">
            <b>复制后快捷提示</b>
            <span>
              在其他程序里复制 JSON、JWT、http(s) 链接或 host:port
              后，在光标旁弹出快捷操作。普通文本和密码类内容不会出现；本应用面板在最前面时也不弹。
            </span>
          </div>
          <button
            class="switch"
            type="button"
            role="switch"
            :aria-checked="current.copyHint"
            :class="{ on: current.copyHint }"
            :disabled="saving"
            aria-label="复制后快捷提示"
            @click="toggleHint"
          >
            <span class="switch-knob" />
          </button>
        </div>

        <div class="set-divider" />

        <div class="set-block">
          <div class="set-text">
            <b>提示样式</b>
            <span>点一下立即生效，下一次复制就按新样式出现。</span>
          </div>

          <div class="set-styles" :class="{ off: !current.copyHint }">
            <button
              v-for="option in STYLE_OPTIONS"
              :key="option.id"
              class="style-option"
              type="button"
              :class="{ on: current.copyHintStyle === option.id }"
              :disabled="saving"
              :aria-pressed="current.copyHintStyle === option.id"
              @click="pickStyle(option.id)"
            >
              <div class="style-stage">
                <div v-if="option.id === 'card'" class="mock-card">
                  <div class="mock-row">
                    <span class="mock-badge">{ }</span>
                    <div class="mock-text">
                      <b>JSON · 可格式化</b>
                      <span>{"name":"店铺","ok":true,…}</span>
                    </div>
                    <span class="mock-act">格式化 JSON</span>
                    <span class="mock-close">×</span>
                  </div>
                  <div class="mock-timer"><i /></div>
                </div>
                <div v-else class="mock-pill">
                  <span class="mock-badge small">{ }</span>
                  <b>JSON · 可格式化</b>
                  <span class="mock-act">格式化 JSON</span>
                  <span class="mock-close">×</span>
                </div>
              </div>
              <div class="style-meta">
                <span class="style-radio" aria-hidden="true"><i /></span>
                <div class="style-copy">
                  <b>{{ option.name }}</b>
                  <span>{{ option.desc }}</span>
                </div>
              </div>
            </button>
          </div>
        </div>
      </div>

      <p class="settings-foot">更多偏好以后也会收在这一页。</p>
    </template>
  </section>
</template>

<style scoped>
.settings-page {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.set-card {
  margin-top: 4px;
  padding: 14px 16px 16px;
  border: 1px solid var(--line-1);
  border-radius: 10px;
  background: var(--bg-2);
}

.set-row {
  display: flex;
  align-items: flex-start;
  gap: 16px;
}

.set-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.set-text b {
  color: var(--ink);
  font-size: var(--fs-ctl);
  font-weight: 600;
}

.set-text span {
  color: var(--muted);
  font-size: var(--fs-meta);
  line-height: 18px;
}

.set-divider {
  height: 1px;
  margin: 14px 0;
  background: var(--line-1);
}

.set-block {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.switch {
  position: relative;
  flex: none;
  width: 40px;
  height: 22px;
  margin-top: 2px;
  padding: 0;
  border: 1px solid var(--line-2);
  border-radius: 11px;
  background: var(--bg-hover);
  transition:
    background 0.15s,
    border-color 0.15s;
}

.switch-knob {
  position: absolute;
  top: 50%;
  left: 3px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--muted);
  transform: translateY(-50%);
  transition:
    left 0.15s,
    background 0.15s;
}

.switch.on {
  border-color: var(--accent);
  background: var(--accent);
}

.switch.on .switch-knob {
  left: 21px;
  background: #ffffff;
}

.switch:disabled {
  opacity: 0.6;
}

.set-styles {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  transition: opacity 0.15s;
}

.set-styles.off {
  opacity: 0.55;
}

.style-option {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px;
  border: 1px solid var(--line-1);
  border-radius: 10px;
  background: var(--bg-1);
  text-align: left;
  transition:
    border-color 0.12s,
    background 0.12s,
    box-shadow 0.12s;
}

.style-option:hover:not(:disabled) {
  border-color: var(--line-2);
  background: var(--bg-2);
}

.style-option.on {
  border-color: var(--accent);
  background: var(--bg-2);
  box-shadow: inset 0 0 0 1px var(--accent);
}

.style-stage {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 102px;
  padding: 0 12px;
  overflow: hidden;
  border-radius: 8px;
  background:
    radial-gradient(260px 120px at 12% 0%, #d9e8fb 0%, transparent 70%),
    linear-gradient(135deg, #e6eef8 0%, #e8f2f2 100%);
}

.mock-card {
  width: 100%;
  max-width: 300px;
  overflow: hidden;
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: 9px;
  background: #ffffff;
  box-shadow:
    0 10px 22px rgba(15, 28, 48, 0.18),
    0 1px 4px rgba(15, 28, 48, 0.08);
}

.mock-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 7px 7px 8px;
}

.mock-badge {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  background: var(--accent-soft);
  color: var(--accent);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 10px;
  font-weight: 700;
}

.mock-badge.small {
  width: 20px;
  height: 20px;
  border-radius: 5px;
}

.mock-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.mock-text b,
.mock-pill b {
  color: var(--ink);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.mock-text span {
  overflow: hidden;
  color: var(--faint);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 9px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mock-act {
  flex: none;
  padding: 3px 7px;
  border-radius: 5px;
  background: var(--accent);
  color: #ffffff;
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
}

.mock-close {
  flex: none;
  color: var(--dim);
  font-size: 12px;
  line-height: 1;
}

.mock-timer {
  height: 2px;
  background: rgba(0, 95, 184, 0.12);
}

.mock-timer i {
  display: block;
  width: 62%;
  height: 100%;
  background: var(--accent);
}

.mock-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 6px 5px 7px;
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: 8px;
  background: #ffffff;
  box-shadow:
    0 10px 22px rgba(15, 28, 48, 0.18),
    0 1px 4px rgba(15, 28, 48, 0.08);
}

.mock-pill .mock-act {
  padding: 2px 6px;
}

.style-meta {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.style-radio {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  margin-top: 1px;
  border: 1px solid var(--line-2);
  border-radius: 50%;
  background: var(--bg-2);
}

.style-radio i {
  display: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
}

.style-option.on .style-radio {
  border-color: var(--accent);
}

.style-option.on .style-radio i {
  display: block;
}

.style-copy {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.style-copy b {
  color: var(--ink);
  font-size: var(--fs-ctl);
  font-weight: 600;
}

.style-copy span {
  color: var(--muted);
  font-size: var(--fs-meta);
  line-height: 16px;
}

.settings-foot {
  margin: 10px 2px 0;
  color: var(--faint);
  font-size: var(--fs-meta);
}
</style>
