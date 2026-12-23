import { createRequire } from 'node:module'
import type { DbCatalog, DbColumn, DbKind, DbQueryResult, DbTable } from '../../../shared/contract'
import { DIALECTS } from '../dialect'

/**
 * SQL 系数据库的统一封装。
 *
 * 三种库（postgres / mysql / sqlite）的驱动 API 差别不小，但这里只暴露
 * 一个接口给上层，差异全在这个文件里消化：
 *
 *   ┌──────────┬──────────────────┬─────────────────────────────┐
 *   │          │ 连接             │ 查询结果形状                │
 *   ├──────────┼──────────────────┼─────────────────────────────┤
 *   │ postgres │ pg.Pool          │ { rows, fields }            │
 *   │ mysql    │ mysql2/promise   │ [rows, fields]              │
 *   │ sqlite   │ node:sqlite      │ 同步返回，StatementSync     │
 *   └──────────┴──────────────────┴─────────────────────────────┘
 *
 * `node:sqlite` 是实验性 API，这里用一层薄封装隔离 —— 将来换
 * better-sqlite3 只改 createSqlite 一处。
 */

/** 连接参数。password 只在主进程内使用，不出现在任何返回值里。 */
export interface DbConnectConfig {
  kind: DbKind
  host: string
  port: number
  database: string
  username: string
  password: string
  ssl: boolean
}

export interface SqlDriver {
  /** 服务端版本，用于确认连上了什么。 */
  version(): Promise<string>
  /** 列出库。sqlite 只有一个 main。 */
  listDatabases(): Promise<string[]>
  /** 列出某库下的表与视图。 */
  listTables(database: string): Promise<DbTable[]>
  /** 读某张表的列定义。 */
  /**
   * 读某张表的列定义。
   *
   * schema 与 name 分开传：表名可能含点号，拼成一个字符串再拆会拆错。
   */
  listColumns(schema: string, name: string): Promise<DbColumn[]>
  /**
   * 执行 SQL。原样透传，不做解析。
   *
   * `params` 用于参数化查询 —— 筛选条件拼出来的 WHERE 用占位符，
   * 值从这里传，不拼进 SQL 字符串。
   */
  query(
    sql: string,
    options: { limit: number; offset: number; params?: unknown[] }
  ): Promise<DbQueryResult>
  /** 关闭连接池 / 文件句柄。 */
  close(): Promise<void>
}

/* ---------- 工具 ---------- */

/** 把驱动返回的字段类型转成界面用的简化类型。 */
function typeOf(kind: DbKind, raw: string): string {
  return DIALECTS[kind].normalizeType(raw)
}

/**
 * PostgreSQL 的 OID → 类型名。
 *
 * pg 驱动在 `field.dataTypeID` 里给的是 OID 数字码（23 = int4、25 = text…），
 * 直接丢给按名字匹配的 normalizeType 会全部落成 other，界面上就不显示类型了。
 * 只列常用的 —— 认不出的返回空串，界面上不显示类型标签，比显示 "other" 诚实。
 */
const PG_OIDS: Record<number, string> = {
  16: 'boolean',
  17: 'bytea',
  20: 'int8',
  21: 'int2',
  23: 'int4',
  25: 'text',
  114: 'json',
  700: 'float4',
  701: 'float8',
  1042: 'char',
  1043: 'varchar',
  1082: 'date',
  1083: 'time',
  1114: 'timestamp',
  1184: 'timestamptz',
  1700: 'numeric',
  2950: 'uuid',
  3802: 'jsonb'
}

function pgTypeName(oid: number): string {
  return PG_OIDS[oid] ?? ''
}

/**
 * MySQL 的字段类型码 → 类型名。
 *
 * mysql2 在 `field.type` 里给的是协议层数字码（3 = LONG、253 = VAR_STRING…），
 * 同样不能直接当类型名用。只列常用的。
 */
const MYSQL_TYPES: Record<number, string> = {
  0: 'decimal',
  1: 'tinyint',
  2: 'smallint',
  3: 'int',
  4: 'float',
  5: 'double',
  7: 'timestamp',
  8: 'bigint',
  9: 'mediumint',
  10: 'date',
  11: 'time',
  12: 'datetime',
  13: 'year',
  15: 'varchar',
  16: 'bit',
  245: 'json',
  246: 'decimal',
  247: 'enum',
  248: 'set',
  249: 'tinyblob',
  250: 'mediumblob',
  251: 'longblob',
  252: 'blob',
  253: 'varchar',
  254: 'char',
  255: 'geometry'
}

function mysqlTypeName(code: number): string {
  return MYSQL_TYPES[code] ?? ''
}

/**
 * 把值转成可跨 IPC 传递的形式。
 *
 * 驱动返回的东西里有 Date、Buffer、BigInt、以及 pg 的 numeric 字符串。
 * 结构化克隆认 Date 和 Buffer，但 BigInt 到渲染进程会丢精度，
 * 所以统一转成字符串或数字，由界面自己决定怎么显示。
 */
function cell(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return value.toISOString()
  if (Buffer.isBuffer(value)) return `<binary ${value.length} bytes>`
  if (typeof value === 'object') return JSON.stringify(value)
  return value
}

/** 执行耗时。同步驱动（sqlite）也要给个值，不然界面显示空。 */
function elapsed(started: number): number {
  return Math.max(0, Date.now() - started)
}

/* ---------- PostgreSQL ---------- */

async function createPostgres(config: DbConnectConfig): Promise<SqlDriver> {
  // 动态 import：只有真连这个库时才加载驱动，不拖慢启动
  const { Pool } = await import('pg')

  const pool = new Pool({
    host: config.host,
    port: config.port,
    database: config.database || undefined,
    user: config.username || undefined,
    password: config.password || undefined,
    ssl: config.ssl ? { rejectUnauthorized: false } : undefined,
    // 连接池不用太大：这是个手动查询工具，不是应用服务器
    max: 4,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000
  })

  // 连接池里的错误不能变成未捕获异常把主进程带崩
  pool.on('error', () => undefined)

  return {
    async version() {
      const result = await pool.query<{ version: string }>('SELECT version() AS version')
      return result.rows[0]?.version ?? '未知'
    },

    async listDatabases() {
      const result = await pool.query<{ datname: string }>(
        'SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname'
      )
      return result.rows.map((row) => row.datname)
    },

    async listTables(database) {
      const result = await pool.query<{
        schema: string
        name: string
        kind: string
      }>(
        `SELECT table_schema AS schema, table_name AS name, table_type AS kind
           FROM information_schema.tables
          WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
          ORDER BY table_schema, table_name`
      )
      void database
      return result.rows.map((row) => ({
        name: `${row.schema}.${row.name}`,
        label: row.name,
        kind: row.kind === 'VIEW' ? ('view' as const) : ('table' as const),
        schema: row.schema
      }))
    },

    async listColumns(schema, name) {
      const result = await pool.query<{
        column_name: string
        data_type: string
        is_nullable: string
        column_default: string | null
      }>(
        `SELECT column_name, data_type, is_nullable, column_default
           FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = $2
          ORDER BY ordinal_position`,
        [schema || 'public', name]
      )

      const keys = await pool.query<{ column_name: string }>(
        `SELECT kcu.column_name
           FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu
             ON tc.constraint_name = kcu.constraint_name
            AND tc.table_schema = kcu.table_schema
          WHERE tc.constraint_type = 'PRIMARY KEY'
            AND tc.table_schema = $1 AND tc.table_name = $2`,
        [schema || 'public', name]
      )
      const primary = new Set(keys.rows.map((row) => row.column_name))

      return result.rows.map((row) => ({
        name: row.column_name,
        rawType: row.data_type,
        type: typeOf('postgres', row.data_type),
        nullable: row.is_nullable === 'YES',
        primary: primary.has(row.column_name),
        defaultValue: row.column_default
      }))
    },

    async query(sql, options) {
      const started = Date.now()
      const result = await pool.query({
        text: sql,
        values: options.params ?? [],
        rowMode: 'array'
      })
      const fields = result.fields ?? []
      const rows = (result.rows as unknown[][]).slice(0, options.limit)
      return {
        columns: fields.map((field) => ({
          name: field.name,
          // pg 给的是 OID 数字码，不是类型名 —— 用 pg-types 转成人能读的名字
          type: typeOf('postgres', pgTypeName(field.dataTypeID))
        })),
        rows: rows.map((row) => row.map(cell)),
        rowCount: result.rowCount ?? rows.length,
        durationMs: elapsed(started),
        sql,
        params: options.params ?? []
      }
    },

    async close() {
      await pool.end().catch(() => undefined)
    }
  }
}

/* ---------- MySQL / MariaDB ---------- */

async function createMysql(config: DbConnectConfig): Promise<SqlDriver> {
  const mysql = await import('mysql2/promise')

  const pool = mysql.createPool({
    host: config.host,
    port: config.port,
    database: config.database || undefined,
    user: config.username || undefined,
    password: config.password || undefined,
    ssl: config.ssl ? { rejectUnauthorized: false } : undefined,
    connectionLimit: 4,
    connectTimeout: 10_000,
    // 让 DECIMAL / BIGINT 以字符串返回，避免 JS 数字丢精度
    supportBigNumbers: true,
    bigNumberStrings: true,
    dateStrings: true
  })

  return {
    async version() {
      const [rows] = await pool.query('SELECT VERSION() AS version')
      const list = rows as unknown as { version: string }[]
      return list[0]?.version ?? '未知'
    },

    async listDatabases() {
      const [rows] = await pool.query('SHOW DATABASES')
      const list = rows as unknown as Record<string, string>[]
      return list
        .map((row) => Object.values(row)[0] ?? '')
        .filter(
          (name) => !['information_schema', 'performance_schema', 'mysql', 'sys'].includes(name)
        )
    },

    async listTables(database) {
      const [rows] = await pool.query(
        `SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS name, TABLE_TYPE AS kind
           FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = ?
          ORDER BY TABLE_NAME`,
        [database || config.database]
      )
      const list = rows as unknown as { schema: string; name: string; kind: string }[]
      return list.map((row) => ({
        name: row.schema ? `${row.schema}.${row.name}` : row.name,
        label: row.name,
        kind: row.kind === 'VIEW' ? ('view' as const) : ('table' as const),
        schema: row.schema
      }))
    },

    async listColumns(schema, name) {
      const [rows] = await pool.query(
        `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS rawType, IS_NULLABLE AS nullable,
                COLUMN_KEY AS colKey, COLUMN_DEFAULT AS def
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
          ORDER BY ORDINAL_POSITION`,
        [schema || config.database, name]
      )
      const list = rows as unknown as {
        name: string
        rawType: string
        nullable: string
        colKey: string
        def: string | null
      }[]
      return list.map((row) => ({
        name: row.name,
        rawType: row.rawType,
        type: typeOf('mysql', row.rawType),
        nullable: row.nullable === 'YES',
        primary: row.colKey === 'PRI',
        defaultValue: row.def
      }))
    },

    async query(sql, options) {
      const started = Date.now()
      const [rows, fields] = await pool.query(sql, options.params ?? [])
      const fieldList = (fields ?? []) as { name: string; type?: number }[]
      const rowList = Array.isArray(rows) ? (rows as unknown[]) : []

      // 查询返回数组（结果集），写操作返回 ResultSetHeader（对象）
      const isResultSet = rowList.length === 0 || Array.isArray(rowList[0]) === false

      const dataRows = isResultSet
        ? (rowList as Record<string, unknown>[])
            .slice(0, options.limit)
            .map((row) =>
              fields
                ? fieldList.map((field) => cell(row[field.name]))
                : Object.values(row).map(cell)
            )
        : []

      return {
        columns: fieldList.map((field) => ({
          name: field.name,
          // mysql2 给的是协议层数字码，不是类型名
          type: typeOf('mysql', mysqlTypeName(field.type ?? -1))
        })),
        rows: dataRows,
        rowCount: dataRows.length,
        durationMs: elapsed(started),
        sql,
        params: options.params ?? []
      }
    },

    async close() {
      await pool.end().catch(() => undefined)
    }
  }
}

/* ---------- SQLite（node:sqlite） ---------- */

async function createSqlite(config: DbConnectConfig): Promise<SqlDriver> {
  /*
   * node:sqlite 是实验性 API，用 createRequire 拿是为了：
   *   1. 绕开 TypeScript 对 node:sqlite 的类型缺失（Electron 45 的 @types/node 还没覆盖）
   *   2. 集中在一处，将来换 better-sqlite3 只改这里
   */
  const require = createRequire(import.meta.url)
  const sqlite = require('node:sqlite') as {
    DatabaseSync: new (path: string) => SqliteDb
  }

  interface SqliteDb {
    prepare: (sql: string) => SqliteStmt
    exec: (sql: string) => void
    close: () => void
  }
  interface SqliteStmt {
    all: (...params: unknown[]) => unknown[]
    columns: () => { name: string; type: string | null }[]
  }

  const file = config.database
  if (!file) throw new Error('SQLite 需要选一个数据库文件')

  const db = new sqlite.DatabaseSync(file)

  return {
    async version() {
      const rows = db.prepare('SELECT sqlite_version() AS v').all() as { v: string }[]
      return `SQLite ${rows[0]?.v ?? '未知'}`
    },

    async listDatabases() {
      return ['main']
    },

    async listTables() {
      const rows = db
        .prepare(
          `SELECT name, type FROM sqlite_master
            WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
            ORDER BY name`
        )
        .all() as { name: string; type: string }[]
      return rows.map((row) => ({
        name: row.name,
        label: row.name,
        kind: row.type === 'view' ? ('view' as const) : ('table' as const),
        schema: 'main'
      }))
    },

    async listColumns(_schema, name) {
      const rows = db.prepare(`PRAGMA table_info(${quoteSqlite(name)})`).all() as {
        name: string
        type: string
        notnull: number
        dflt_value: string | null
        pk: number
      }[]
      return rows.map((row) => ({
        name: row.name,
        rawType: row.type || 'blob',
        type: typeOf('sqlite', row.type || 'blob'),
        nullable: row.notnull === 0,
        primary: row.pk > 0,
        defaultValue: row.dflt_value
      }))
    },

    async query(sql, options) {
      const started = Date.now()
      const stmt = db.prepare(sql)

      /*
       * 用 all() 而不是 run()：all 对 SELECT 返回结果集，对写操作返回空数组。
       * node:sqlite 没有 changes 属性暴露在 all() 上，写操作的影响行数拿不到 ——
       * 界面显示「0 行」比显示错误的数字好。
       *
       * params 用展开传：node:sqlite 的 all() 接受位置参数，不接受数组。
       */
      const raw = stmt.all(...(options.params ?? [])) as Record<string, unknown>[]
      const columns = (stmt.columns?.() ?? []).map((col) => ({
        name: col.name,
        type: typeOf('sqlite', col.type ?? '')
      }))

      const rows = raw
        .slice(0, options.limit)
        .map((row) =>
          columns.length > 0
            ? columns.map((col) => cell(row[col.name]))
            : Object.values(row).map(cell)
        )

      return {
        columns,
        rows,
        rowCount: raw.length,
        durationMs: elapsed(started),
        sql,
        params: options.params ?? []
      }
    },

    async close() {
      try {
        db.close()
      } catch {
        // 已经关掉了
      }
    }
  }
}

/** SQLite 的表名在 PRAGMA 里不能用占位符，只能拼 —— 所以必须转义。 */
function quoteSqlite(name: string): string {
  return `'${name.replace(/'/g, "''")}'`
}

/* ---------- SQL Server（tedious） ---------- */

async function createMssql(config: DbConnectConfig): Promise<SqlDriver> {
  const { Connection, Request, TYPES } = await import('tedious')

  const connection = new Connection({
    server: config.host,
    options: {
      port: config.port,
      database: config.database || undefined,
      encrypt: config.ssl,
      trustServerCertificate: true,
      // 内网常见自签证书；用户勾了 SSL 也不该因为证书链不完整而连不上
      rowCollectionOnRequestCompletion: true,
      useColumnNames: true
    },
    authentication: {
      type: 'default',
      options: {
        userName: config.username,
        password: config.password
      }
    }
  })

  await new Promise<void>((resolve, reject) => {
    connection.connect((error) => {
      if (error) reject(error)
      else resolve()
    })
  })

  /** 执行一条 SQL，返回行与列元数据。params 走 tedious 的参数化，不拼进字符串。 */
  const exec = (
    sql: string,
    params: unknown[] = []
  ): Promise<{ rows: unknown[][]; columns: { name: string; type: string }[]; rowCount: number }> =>
    new Promise((resolve, reject) => {
      const rows: unknown[][] = []
      let columns: { name: string; type: string }[] = []

      const request = new Request(sql, (error, rowCount) => {
        if (error) {
          reject(error)
          return
        }
        resolve({ rows, columns, rowCount: rowCount ?? rows.length })
      })

      /*
       * 参数化：SQL 里的 @p1、@p2 由 tedious 绑定值。
       * 值来自筛选条件（用户输入），必须走这条，不能拼进 SQL。
       */
      params.forEach((value, index) => {
        const name = `p${index + 1}`
        const text = value === null || value === undefined ? null : String(value)
        request.addParameter(name, TYPES.NVarChar, text)
      })

      request.on('row', (cols: { metadata: { colName: string }; value: unknown }[]) => {
        if (columns.length === 0) {
          /*
           * 只取列名。类型名从 tedious 的 metadata.type 取，但那不在它的
           * 公开类型里 —— 拿不到就留空，界面不显示类型标签，比显示错的强。
           */
          columns = cols.map((item) => ({
            name: item.metadata.colName,
            type: ''
          }))
        }
        rows.push(cols.map((item) => cell(item.value)))
      })

      connection.execSql(request)
    })

  return {
    async version() {
      const { rows } = await exec('SELECT @@VERSION AS v')
      return String(rows[0]?.[0] ?? '未知')
    },

    async listDatabases() {
      const { rows } = await exec(
        'SELECT name FROM sys.databases WHERE database_id > 4 ORDER BY name'
      )
      return rows.map((row) => String(row[0]))
    },

    async listTables(database) {
      const { rows } = await exec(
        `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE
           FROM INFORMATION_SCHEMA.TABLES
          ORDER BY TABLE_SCHEMA, TABLE_NAME`
      )
      void database
      return rows.map((row) => ({
        name: `${String(row[0])}.${String(row[1])}`,
        label: String(row[1]),
        kind: String(row[2]).includes('VIEW') ? ('view' as const) : ('table' as const),
        schema: String(row[0])
      }))
    },

    async listColumns(schema, name) {
      const useSchema = schema || 'dbo'
      const { rows } = await exec(
        `SELECT c.COLUMN_NAME, c.DATA_TYPE, c.IS_NULLABLE, c.COLUMN_DEFAULT,
                CASE WHEN pk.COLUMN_NAME IS NOT NULL THEN 1 ELSE 0 END AS is_pk
           FROM INFORMATION_SCHEMA.COLUMNS c
           LEFT JOIN (
             SELECT kcu.COLUMN_NAME
               FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
               JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
                 ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
              WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
                AND tc.TABLE_SCHEMA = '${escapeSql(useSchema)}'
                AND tc.TABLE_NAME = '${escapeSql(name)}'
           ) pk ON pk.COLUMN_NAME = c.COLUMN_NAME
          WHERE c.TABLE_SCHEMA = '${escapeSql(useSchema)}'
            AND c.TABLE_NAME = '${escapeSql(name)}'
          ORDER BY c.ORDINAL_POSITION`
      )
      return rows.map((row) => ({
        name: String(row[0]),
        rawType: String(row[1]),
        type: typeOf('mssql', String(row[1])),
        nullable: String(row[2]) === 'YES',
        primary: Number(row[4]) === 1,
        defaultValue: row[3] === null ? null : String(row[3])
      }))
    },

    async query(sql, options) {
      const started = Date.now()
      const { rows, columns, rowCount } = await exec(sql, options.params ?? [])
      return {
        columns,
        rows: rows.slice(0, options.limit),
        rowCount,
        durationMs: elapsed(started),
        sql,
        params: options.params ?? []
      }
    },

    async close() {
      connection.close()
    }
  }
}

/** 拼 SQL 字面量时转义单引号。只用于 schema/table 这类元数据，不用用户输入。 */
function escapeSql(value: string): string {
  return value.replace(/'/g, "''")
}

/* ---------- 工厂 ---------- */

export async function createDriver(config: DbConnectConfig): Promise<SqlDriver> {
  if (config.kind === 'postgres') return createPostgres(config)
  if (config.kind === 'mysql' || config.kind === 'mariadb') return createMysql(config)
  if (config.kind === 'mssql') return createMssql(config)
  return createSqlite(config)
}

/** 各库默认端口，界面新建实例时预填。 */
export const DEFAULT_PORTS: Record<DbKind, number> = {
  postgres: 5432,
  mysql: 3306,
  mariadb: 3306,
  mssql: 1433,
  sqlite: 0,
  mongodb: 27017
}

/** 空目录的兜底：连不上时给个可读的说明，而不是驱动原始报错。 */
export function describeConnectError(kind: DbKind, error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: string })?.code ?? ''

  if (kind === 'sqlite') {
    if (/unable to open|not a database|no such file/i.test(text)) {
      return `打不开这个 SQLite 文件：${text}`
    }
    return text
  }

  if (code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(text)) {
    return '连不上，检查主机、端口和防火墙'
  }
  if (code === 'ENOTFOUND' || /ENOTFOUND|EAI_AGAIN/i.test(text)) {
    return '主机名解析失败，检查地址是否正确'
  }
  if (code === 'ETIMEDOUT' || /timeout/i.test(text)) {
    return '连接超时，检查网络或 VPN'
  }
  if (/password|authentication|access denied|role .* does not exist/i.test(text)) {
    return '认证失败，检查用户名和密码'
  }
  if (/does not exist/i.test(text)) {
    return '这个数据库不存在'
  }
  if (/SSL|certificate/i.test(text)) {
    return 'SSL 握手失败，可以试试关掉 SSL'
  }
  return text
}

/** 空 catalog 的兜底形状，连不上时界面不至于炸。 */
export function emptyCatalog(): DbCatalog {
  return { databases: [], current: '', tables: [] }
}
