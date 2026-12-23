<script setup lang="ts">
/**
 * Jenkins 实例表单（行内展开版）。
 *
 * 与 DbForm 同一套视觉与交互：标签在上、控件在下，两列自适应网格，
 * 底部一行保存/取消。抽成组件是因为「编辑已有实例」与「新增实例」
 * 用的是同一套字段 —— 之前两处各写一遍，改一个字段要改两处。
 *
 * 它不持有状态：字段值由父组件通过 v-model 传下来，提交也由父组件处理。
 */

export interface JenkinsFormValue {
  name: string
  url: string
  username: string
  /** 编辑已有实例时留空表示沿用已保存的 Token。 */
  token: string
  allowInsecureTls: boolean
}

const props = defineProps<{
  modelValue: JenkinsFormValue
  /** 编辑已有实例时为 true —— Token 框的占位文字不同。 */
  editing: boolean
  busy: boolean
  error: string | null
}>()

const emit = defineEmits<{
  'update:modelValue': [value: JenkinsFormValue]
  save: []
  cancel: []
}>()

/** 改字段。统一走这里，保证每次都是新对象（父组件的响应式才生效）。 */
function patch(part: Partial<JenkinsFormValue>): void {
  emit('update:modelValue', { ...props.modelValue, ...part })
}
</script>

<template>
  <div class="jf">
    <div class="jf-grid">
      <label class="jf-cell">
        <span>名称</span>
        <input
          :value="modelValue.name"
          type="text"
          placeholder="例如：公司 CI"
          :disabled="busy"
          @input="patch({ name: ($event.target as HTMLInputElement).value })"
        />
      </label>

      <label class="jf-cell wide">
        <span>地址</span>
        <input
          :value="modelValue.url"
          type="text"
          placeholder="https://jenkins.example.com"
          :disabled="busy"
          @input="patch({ url: ($event.target as HTMLInputElement).value })"
        />
      </label>

      <label class="jf-cell">
        <span>用户名</span>
        <input
          :value="modelValue.username"
          type="text"
          :disabled="busy"
          @input="patch({ username: ($event.target as HTMLInputElement).value })"
        />
      </label>

      <label class="jf-cell wide">
        <span>API Token</span>
        <input
          :value="modelValue.token"
          type="password"
          :placeholder="editing ? '留空表示沿用已保存的' : '在个人设置里生成'"
          :disabled="busy"
          @input="patch({ token: ($event.target as HTMLInputElement).value })"
        />
      </label>

      <label class="jf-cell jf-check">
        <span>证书</span>
        <span class="jf-checkbox">
          <input
            type="checkbox"
            :checked="modelValue.allowInsecureTls"
            :disabled="busy"
            @change="patch({ allowInsecureTls: ($event.target as HTMLInputElement).checked })"
          />
          <span>允许这个主机的自签证书</span>
        </span>
      </label>
    </div>

    <p v-if="error" class="jf-error">{{ error }}</p>

    <div class="jf-foot">
      <button class="ghost primary" type="button" :disabled="busy" @click="emit('save')">
        {{ busy ? '保存中' : '保存' }}
      </button>
      <button class="texty" type="button" :disabled="busy" @click="emit('cancel')">取消</button>
      <span class="jf-hint">Token 加密存在本机，只留在主进程里</span>
    </div>
  </div>
</template>

<style scoped>
.jf {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 11px 13px 12px;
  border-top: 1px solid rgba(34, 211, 238, 0.16);
  background: rgba(34, 211, 238, 0.035);
}

/* 两列自适应网格，与 DbForm 同一套规则 */
.jf-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 9px 12px;
}

.jf-cell {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.jf-cell > span {
  color: var(--faint);
  font-size: var(--fs-caption);
  font-weight: 700;
  letter-spacing: 0.06em;
  line-height: var(--lh-tight);
  text-transform: uppercase;
}

.jf-cell input {
  width: 100%;
}

/* 地址与 Token 占两列：这两个值都长 */
.jf-cell.wide {
  grid-column: span 2;
}

.jf-checkbox {
  display: flex;
  align-items: center;
  gap: 6px;
  height: var(--ctl-h);
  color: var(--muted);
  font-size: var(--fs-meta);
}

.jf-checkbox input {
  width: 13px;
  height: 13px;
  margin: 0;
  accent-color: var(--ok);
}

.jf-error {
  margin: 0;
  color: var(--danger);
  font-size: var(--fs-meta);
  line-height: var(--lh-tight);
  white-space: pre-wrap;
}

.jf-foot {
  display: flex;
  align-items: center;
  gap: 6px;
}

.jf-hint {
  margin-left: auto;
  color: var(--dim);
  font-size: var(--fs-caption);
}
</style>
