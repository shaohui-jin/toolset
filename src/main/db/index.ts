import { safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import type {
  DbCatalog,
  DbColumn,
  DbInstance,
  DbInstanceInput,
  DbKind,
  DbQueryResult,
  DbTestResult
} from '../../shared/contract'
import {
  DEFAULT_PORTS,
  createDriver,
  describeConnectError,
  emptyCatalog,
  type DbConnectConfig,
  type SqlDriver
} from './drivers/sql'
import { createMongoDriver, isDocumentKind, type DocDriver } from './drivers/mongo'

/**
 * 数据库连接管理。
 *
 * 与 Jenkins / 接口文档同构：实例存本机、密码用 safeStorage 加密、
 * 明文只出现在主进程内。
 *
 * 连接是**懒建 + 复用**的：第一次查询时连，之后复用同一个 driver。
 * 每次查询都重连的话，MySQL 那种握手要几百毫秒，体验很差。
 */

/* ---------- 存储（由 index.ts 注入） ---------- */

/** 落盘格式。passwordEnc 是 safeStorage 加密后的 base64。 */
export interface StoredDbInstance {
  id: string
  name: string
  kind: DbKind
  host: string
  port: number
  database: string
  username: string
  passwordEnc: string
  ssl: boolean
}

export interface DbStore {
  read: () => Promise<StoredDbInstance[]>
  write: (items: StoredDbInstance[]) => Promise<void>
}

let store: DbStore | null = null
let memory: StoredDbInstance[] = []

export function useDbStore(next: DbStore): void {
  store = next
}

async function readAll(): Promise<StoredDbInstance[]> {
  if (!store) return [...memory]
  try {
    const items = await store.read()
    // 落盘内容来自磁盘，逐字段收一遍，损坏的条目直接丢掉而不是让后面全崩。
    return items.filter(
      (item) => item && typeof item.id === 'string' && typeof item.kind === 'string'
    )
  } catch {
    return []
  }
}

async function writeAll(items: StoredDbInstance[]): Promise<void> {
  memory = items
  if (store) await store.write(items)
}

function toPublic(item: StoredDbInstance): DbInstance {
  return {
    id: item.id,
    name: item.name,
    kind: item.kind,
    host: item.host,
    port: item.port,
    database: item.database,
    username: item.username,
    hasPassword: Boolean(item.passwordEnc),
    ssl: Boolean(item.ssl)
  }
}

export async function listInstances(): Promise<DbInstance[]> {
  return (await readAll()).map(toPublic)
}

/* ---------- 实例增删改 ---------- */

const KINDS: DbKind[] = ['postgres', 'mysql', 'mariadb', 'mssql', 'sqlite', 'mongodb']

function normalizeKind(value: unknown): DbKind {
  const kind = String(value ?? '') as DbKind
  if (!KINDS.includes(kind)) throw new Error(`不支持的数据库类型：${String(value)}`)
  return kind
}

export async function saveInstance(input: DbInstanceInput): Promise<DbInstance[]> {
  const name = input.name.trim()
  if (!name) throw new Error('连接名不能为空')

  const kind = normalizeKind(input.kind)
  const port = Number(input.port) || DEFAULT_PORTS[kind]
  const database = input.database.trim()

  if (kind === 'sqlite') {
    if (!database) throw new Error('SQLite 需要选一个数据库文件')
  } else {
    if (!input.host.trim()) throw new Error('主机不能为空')
    if (!database) throw new Error('数据库名不能为空')
  }

  const items = await readAll()
  const existing = items.find((item) => item.id === input.id)

  let passwordEnc = existing?.passwordEnc ?? ''
  const password = input.password.trim()
  if (password) {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('系统不支持凭据加密，无法安全保存密码')
    }
    passwordEnc = safeStorage.encryptString(password).toString('base64')
  }

  const next: StoredDbInstance = {
    id: existing?.id ?? randomUUID(),
    name,
    kind,
    host: input.host.trim(),
    port,
    database,
    username: input.username.trim(),
    passwordEnc,
    ssl: Boolean(input.ssl)
  }

  const merged = existing
    ? items.map((item) => (item.id === next.id ? next : item))
    : [...items, next]
  await writeAll(merged)

  // 改了配置就把旧连接扔掉，下次查询用新参数重连
  await dropConnection(next.id)

  return merged.map(toPublic)
}

export async function removeInstance(id: string): Promise<DbInstance[]> {
  await dropConnection(id)
  const next = (await readAll()).filter((item) => item.id !== id)
  await writeAll(next)
  return next.map(toPublic)
}

/* ---------- 连接池 ---------- */

/**
 * 一个连接。
 *
 * 两种驱动形状不同，所以用联合类型：
 *   - sql:    SQL 系（postgres / mysql / mariadb / mssql / sqlite）
 *   - mongo:  文档库
 * 上层按 `kind` 分流，不试图统一两者的接口。
 */
interface Connection {
  kind: DbKind
  sql?: SqlDriver
  mongo?: DocDriver
}

const connections = new Map<string, Connection>()

async function resolveConfig(id: string): Promise<DbConnectConfig> {
  const item = (await readAll()).find((entry) => entry.id === id)
  if (!item) throw new Error('找不到这个连接，先在上面选一个')

  let password = ''
  if (item.passwordEnc) {
    try {
      password = safeStorage.decryptString(Buffer.from(item.passwordEnc, 'base64'))
    } catch {
      throw new Error('密码解不开（系统凭据变了），请重新填写一次')
    }
  }

  return {
    kind: item.kind,
    host: item.host,
    port: item.port,
    database: item.database,
    username: item.username,
    password,
    ssl: item.ssl
  }
}

async function getConnection(id: string): Promise<Connection> {
  const cached = connections.get(id)
  if (cached) return cached

  const config = await resolveConfig(id)

  try {
    if (isDocumentKind(config.kind)) {
      const mongo = await createMongoDriver({
        host: config.host,
        port: config.port,
        database: config.database,
        username: config.username,
        password: config.password,
        ssl: config.ssl
      })
      const connection: Connection = { kind: config.kind, mongo }
      connections.set(id, connection)
      return connection
    }

    const sql = await createDriver(config)
    const connection: Connection = { kind: config.kind, sql }
    connections.set(id, connection)
    return connection
  } catch (error) {
    throw new Error(describeConnectError(config.kind, error))
  }
}

async function dropConnection(id: string): Promise<void> {
  const cached = connections.get(id)
  if (!cached) return
  connections.delete(id)
  await cached.sql?.close().catch(() => undefined)
  await cached.mongo?.close().catch(() => undefined)
}

export async function disconnect(id: string): Promise<null> {
  await dropConnection(id)
  return null
}

/* ---------- 查询与元信息 ---------- */

export async function testConnection(id: string): Promise<DbTestResult> {
  const connection = await getConnection(id)
  try {
    if (connection.mongo) {
      const version = await connection.mongo.version()
      const databases = await connection.mongo.listDatabases()
      const tables = databases[0] ? await connection.mongo.listCollections(databases[0]) : []
      return { ok: true, version, tableCount: tables.length }
    }
    const driver = connection.sql!
    const version = await driver.version()
    const tables = await driver.listTables('')
    return { ok: true, version, tableCount: tables.length }
  } catch (error) {
    // 测试失败要把连接扔掉，否则下次还用这个坏连接
    await dropConnection(id)
    const config = await resolveConfig(id)
    throw new Error(describeConnectError(config.kind, error))
  }
}

export async function catalog(id: string, database?: string): Promise<DbCatalog> {
  const connection = await getConnection(id)
  try {
    if (connection.mongo) {
      const databases = await connection.mongo.listDatabases()
      const current = database && databases.includes(database) ? database : (databases[0] ?? '')
      const tables = current ? await connection.mongo.listCollections(current) : []
      // document: true 让界面切到文档那套 UI
      return { databases, current, tables, document: true }
    }

    const driver = connection.sql!
    const databases = await driver.listDatabases()
    const current = database && databases.includes(database) ? database : (databases[0] ?? '')
    const tables = await driver.listTables(current)
    return { databases, current, tables }
  } catch (error) {
    const config = await resolveConfig(id)
    throw new Error(describeConnectError(config.kind, error))
  }
}

/**
 * 读某张表的列定义。
 *
 * schema 与 name 分开传：表名可能含点号（`flyway_release_history_v2.2.0`），
 * 拼成一个字符串再拆会拆错。
 */
export async function columns(id: string, schema: string, name: string): Promise<DbColumn[]> {
  const connection = await getConnection(id)
  try {
    if (connection.mongo) {
      return await connection.mongo.sampleFields(schema, name)
    }
    return await connection.sql!.listColumns(schema, name)
  } catch (error) {
    const config = await resolveConfig(id)
    throw new Error(describeConnectError(config.kind, error))
  }
}

/**
 * 执行查询。
 *
 * SQL 系原样透传给数据库，不做任何改写 —— 数据库最懂自己的语法。
 * 文档库收的是 JSON 过滤器，走 mongo 驱动。
 *
 * `params` 用于筛选条件生成的占位符，不拼进 SQL 字符串。
 */
export async function query(
  id: string,
  input: string,
  options?: {
    limit?: number
    offset?: number
    database?: string
    collection?: string
    params?: unknown[]
  }
): Promise<DbQueryResult> {
  const text = String(input ?? '').trim()
  if (!text) throw new Error('查询内容不能为空')

  const connection = await getConnection(id)
  const limit = Math.min(Math.max(options?.limit ?? 500, 1), 5000)
  const offset = Math.max(options?.offset ?? 0, 0)

  try {
    if (connection.mongo) {
      const database = options?.database ?? ''
      const collection = options?.collection ?? ''
      if (!database || !collection) throw new Error('请先在左边选一个集合')
      return await connection.mongo.query(text, { database, collection, limit, offset })
    }

    return await connection.sql!.query(text, { limit, offset, params: options?.params })
  } catch (error) {
    const config = await resolveConfig(id)
    throw new Error(describeConnectError(config.kind, error))
  }
}

/** 供测试与早期调用：没有实例时的空目录。 */
export function empty(): DbCatalog {
  return emptyCatalog()
}
