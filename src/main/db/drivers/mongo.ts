import type { DbColumn, DbKind, DbQueryResult, DbTable } from '../../../shared/contract'

/**
 * MongoDB 驱动。
 *
 * 和 SQL 系完全分开实现：查询语言不是 SQL，结果也不是「行 × 列」，
 * 而是字段不固定、可嵌套的文档。硬塞进表格会丢结构，所以：
 *   - 列表 → 集合（collection）
 *   - 查询 → JSON 过滤器 + 可选 sort/limit
 *   - 结果 → 原始 JSON 文档，界面用可折叠的树展示
 *
 * 这里刻意不引 SQL 那套 SqlDriver 接口 —— 两者的形状差太多，
 * 强行统一只会让两边都别扭。上层按 catalog.document 分流。
 */

/** 和 SqlDriver 同形的对外接口，但语义是文档库。 */
export interface DocDriver {
  version(): Promise<string>
  listDatabases(): Promise<string[]>
  listCollections(database: string): Promise<DbTable[]>
  /** 文档库没有「列」的概念，但界面要统一，这里采样一条文档的顶层字段。 */
  sampleFields(database: string, collection: string): Promise<DbColumn[]>
  /**
   * 执行查询。
   *
   * `input` 是 JSON 文本，形如 `{ "status": "active" }`。
   * 不是 SQL —— 用户在这个页面写的是 Mongo 查询。
   */
  query(
    input: string,
    options: { database: string; collection: string; limit: number; offset: number }
  ): Promise<DbQueryResult>
  close(): Promise<void>
}

export interface MongoConnectConfig {
  host: string
  port: number
  database: string
  username: string
  password: string
  ssl: boolean
}

/**
 * 把连接参数拼成 URI。
 *
 * 用 URI 而不是选项对象：mongodb 驱动的选项对象在不同版本里名字变过，
 * 而 URI 一直是稳定的。凭据要 URL 编码 —— 密码里有 @ 或 : 很常见。
 */
function buildUri(config: MongoConnectConfig): string {
  const host = config.host || '127.0.0.1'
  const port = config.port || 27017
  const auth =
    config.username || config.password
      ? `${encodeURIComponent(config.username)}:${encodeURIComponent(config.password)}@`
      : ''
  const query = config.ssl ? '?tls=true&tlsAllowInvalidCertificates=true' : ''
  return `mongodb://${auth}${host}:${port}/${query}`
}

/** 把值转成可跨 IPC 的形式。和 SQL 驱动同一套规则。 */
function cell(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return value.toISOString()
  if (Buffer.isBuffer(value)) return `<binary ${value.length} bytes>`
  if (typeof value === 'object') return JSON.stringify(value)
  return value
}

export async function createMongoDriver(config: MongoConnectConfig): Promise<DocDriver> {
  const { MongoClient } = await import('mongodb')

  const client = new MongoClient(buildUri(config), {
    serverSelectionTimeoutMS: 10_000,
    connectTimeoutMS: 10_000
  })

  await client.connect()

  return {
    async version() {
      const info = await client.db().admin().serverInfo()
      return `MongoDB ${info.version ?? '未知'}`
    },

    async listDatabases() {
      const result = await client.db().admin().listDatabases()
      // 这三个是系统库，列出来只会干扰
      return result.databases
        .map((item) => item.name)
        .filter((name) => !['admin', 'local', 'config'].includes(name))
    },

    async listCollections(database) {
      const collections = await client.db(database).listCollections().toArray()
      return collections.map((item) => ({
        name: item.name,
        label: item.name,
        kind: 'table' as const,
        schema: database
      }))
    },

    async sampleFields(database, collection) {
      /*
       * 采一条文档的顶层字段当「列」。
       *
       * 文档库没有固定 schema —— 这只是一个提示，不是定义。
       * 采样不到（空集合）就返回空数组，界面据此不显示字段区。
       */
      const sample = await client.db(database).collection(collection).findOne({})
      if (!sample) return []
      return Object.entries(sample).map(([name, value]) => ({
        name,
        rawType: typeof value,
        type: mongoType(value),
        nullable: true,
        primary: name === '_id',
        defaultValue: null
      }))
    },

    async query(input, options) {
      const started = Date.now()
      const text = input.trim()
      if (!text) throw new Error('查询条件不能为空，至少要写一个 {}')

      let filter: Record<string, unknown>
      try {
        const parsed = JSON.parse(text) as unknown
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new Error('查询条件必须是一个 JSON 对象，例如 { "status": "active" }')
        }
        filter = parsed as Record<string, unknown>
      } catch (error) {
        if (error instanceof Error && error.message.includes('JSON')) throw error
        throw new Error('查询条件不是合法的 JSON')
      }

      const cursor = client
        .db(options.database)
        .collection(options.collection)
        .find(filter)
        .skip(options.offset)
        .limit(options.limit)

      const docs = await cursor.toArray()

      /*
       * 文档库不返回「列」—— 字段不固定，表格没法表达。
       * 给一个空 columns 让界面知道走文档渲染那条路。
       */
      return {
        columns: [],
        rows: [],
        rowCount: docs.length,
        durationMs: Date.now() - started,
        sql: text,
        documents: docs.map((doc) => JSON.stringify(doc, null, 2))
      }
    },

    async close() {
      await client.close().catch(() => undefined)
    }
  }
}

/** 字段类型归一，用于界面上色。 */
function mongoType(value: unknown): string {
  if (value === null || value === undefined) return 'other'
  if (Array.isArray(value)) return 'json'
  if (value instanceof Date) return 'time'
  if (Buffer.isBuffer(value)) return 'binary'
  if (typeof value === 'object') return 'json'
  if (typeof value === 'number') return 'number'
  if (typeof value === 'boolean') return 'boolean'
  return 'text'
}

export const DEFAULT_MONGO_PORT = 27017

/** 空目录兜底。 */
export function emptyMongoCatalog(): { databases: string[]; current: string; tables: DbTable[] } {
  return { databases: [], current: '', tables: [] }
}

/** 供上层判断是否文档库。 */
export function isDocumentKind(kind: DbKind): boolean {
  return kind === 'mongodb'
}

/** 文档库的值转字符串，供上层复用。 */
export { cell as mongoCell }
