<script setup lang="ts">
import type { DbKind } from '../../../shared/contract'
import SearchSelect from './SearchSelect.vue'

/**
 * 数据库连接表单（行内展开版）。
 *
 * 抽成组件是因为「编辑已有连接」与「新增连接」用的是同一套字段 ——
 * 之前两处各写一遍，改一个字段要改两处，必然漏。
 *
 * 它不持有状态：字段值由父组件通过 v-model 传下来，提交也由父组件处理。
 * 这样「正在编辑哪一条」完全由父组件的 editingId 决定，组件只负责画。
 */

export interface DbFormValue {
  name: string
  kind: DbKind
  host: string
  port: number
  database: string
  username: string
  password: string
  ssl: boolean
}

const props = defineProps<{
  modelValue: DbFormValue
  /** 编辑已有连接时为 true —— 密码框的占位文字不同。 */
  editing: boolean
  busy: boolean
  error: string | null
}>()

const emit = defineEmits<{
  'update:modelValue': [value: DbFormValue]
  save: []
  cancel: []
  pickFile: []
}>()

const KIND_LABELS: Record<DbKind, string> = {
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
  mariadb: 'MariaDB',
  mssql: 'SQL Server',
  sqlite: 'SQLite',
  mongodb: 'MongoDB'
}

const DEFAULT_PORTS: Record<DbKind, number> = {
  postgres: 5432,
  mysql: 3306,
  mariadb: 3306,
  mssql: 1433,
  sqlite: 0,
  mongodb: 27017
}

const kindOptions = Object.keys(KIND_LABELS).map((kind) => ({
  value: kind,
  label: KIND_LABELS[kind as DbKind]
}))

/** 改字段。统一走这里，保证每次都是新对象（父组件的响应式才生效）。 */
function patch(part: Partial<DbFormValue>): void {
  emit('update:modelValue', { ...props.modelValue, ...part })
}

/** 换类型时把端口带成该库的默认值。 */
function changeKind(value: string): void {
  const kind = value as DbKind
  patch({ kind, port: DEFAULT_PORTS[kind] })
}
</script>

<template>
  <div class="df">
    <div class="df-grid">
      <label class="df-cell">
        <span>名称</span>
        <input
          :value="modelValue.name"
          type="text"
          placeholder="例如：本地开发库"
          @input="patch({ name: ($event.target as HTMLInputElement).value })"
        />
      </label>

      <label class="df-cell">
        <span>类型</span>
        <SearchSelect
          :model-value="modelValue.kind"
          :options="kindOptions"
          :min-width="140"
          @update:model-value="changeKind"
        />
      </label>

      <template v-if="modelValue.kind === 'sqlite'">
        <label class="df-cell wide">
          <span>数据库文件</span>
          <input :value="modelValue.database" type="text" readonly placeholder="点右边选文件" />
        </label>
        <div class="df-cell df-act">
          <span>&nbsp;</span>
          <button class="ghost" type="button" @click="emit('pickFile')">选择文件</button>
        </div>
      </template>

      <template v-else>
        <label class="df-cell">
          <span>主机</span>
          <input
            :value="modelValue.host"
            type="text"
            @input="patch({ host: ($event.target as HTMLInputElement).value })"
          />
        </label>
        <label class="df-cell">
          <span>端口</span>
          <input
            :value="modelValue.port"
            type="number"
            @input="patch({ port: Number(($event.target as HTMLInputElement).value) || 0 })"
          />
        </label>
        <label class="df-cell">
          <span>数据库</span>
          <input
            :value="modelValue.database"
            type="text"
            @input="patch({ database: ($event.target as HTMLInputElement).value })"
          />
        </label>
        <label class="df-cell">
          <span>用户名</span>
          <input
            :value="modelValue.username"
            type="text"
            @input="patch({ username: ($event.target as HTMLInputElement).value })"
          />
        </label>
        <label class="df-cell">
          <span>密码</span>
          <input
            :value="modelValue.password"
            type="password"
            :placeholder="editing ? '留空表示沿用原密码' : ''"
            @input="patch({ password: ($event.target as HTMLInputElement).value })"
          />
        </label>
        <label class="df-cell df-check">
          <span>SSL</span>
          <span class="df-checkbox">
            <input
              type="checkbox"
              :checked="modelValue.ssl"
              @change="patch({ ssl: ($event.target as HTMLInputElement).checked })"
            />
            <span>使用 SSL</span>
          </span>
        </label>
      </template>
    </div>

    <p v-if="error" class="df-error">{{ error }}</p>

    <div class="df-foot">
      <button class="ghost primary" type="button" :disabled="busy" @click="emit('save')">
        {{ busy ? '保存中' : '保存' }}
      </button>
      <button class="texty" type="button" :disabled="busy" @click="emit('cancel')">取消</button>
      <span class="df-hint">密码用系统凭据加密，只存在本机</span>
    </div>
  </div>
</template>

<style scoped>
.df {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 11px 13px 12px;
  border-top: 1px solid rgba(34, 211, 238, 0.16);
  background: rgba(34, 211, 238, 0.035);
}

/*
 * 两列网格。
 *
 * 字段数量不固定（sqlite 只有文件，其余有 7 个），用 auto-fill 让它
 * 自己排：宽了自动多一列，窄了退成一列。比写死列数稳。
 */
.df-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 9px 12px;
}

.df-cell {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.df-cell > span {
  color: var(--faint);
  font-size: var(--fs-caption);
  font-weight: 700;
  letter-spacing: 0.06em;
  line-height: var(--lh-tight);
  text-transform: uppercase;
}

.df-cell input {
  width: 100%;
}

/* 文件路径那格占两列，路径长 */
.df-cell.wide {
  grid-column: span 2;
}

.df-act {
  justify-content: flex-end;
}

/* 勾选格：标签在上、勾选在下，和其它格对齐 */
.df-checkbox {
  display: flex;
  align-items: center;
  gap: 6px;
  height: var(--ctl-h);
  color: var(--muted);
  font-size: var(--fs-meta);
}

.df-checkbox input {
  width: 13px;
  height: 13px;
  margin: 0;
  accent-color: var(--ok);
}

.df-error {
  margin: 0;
  color: var(--danger);
  font-size: var(--fs-meta);
  line-height: var(--lh-tight);
  white-space: pre-wrap;
}

.df-foot {
  display: flex;
  align-items: center;
  gap: 6px;
}

.df-hint {
  margin-left: auto;
  color: var(--dim);
  font-size: var(--fs-caption);
}
</style>
