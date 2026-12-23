/**
 * 各数据库的方言差异与 SQL 生成。
 *
 * 纯函数，不引 electron、不引 node —— 主进程与渲染进程共用同一份。
 *
 * 为什么放在 shared：
 *   之前主进程（`src/main/db/dialect.ts`）和渲染进程（`DbPage.vue`）各有一份
 *   拼 WHERE 的实现，两边已经漂移了 —— 渲染进程那份漏了 `escapeLike`，
 *   而且 postgres 的 `::text` 转换只在主进程那份里有，但实际执行走的是渲染进程
 *   拼出来的语句。统一到这里之后，两边调的是同一个函数，不可能再漂。
 *
 * 设计原则：**只用来「生成 SQL」，不用来「解析 SQL」**。
 * 用户手写的 SQL 原样透传给数据库，让数据库自己解析 —— 它最懂自己的语法，
 * 而解析器对各家方言支持不全，遇到复杂语句反而会拦住执行。
 *
 * 方言表只服务四件事：
 *   1. 点表时生成 `SELECT * FROM ...`
 *   2. 点「下一页」时拼分页
 *   3. 标识符加引号（表名/列名有特殊字符或关键字时）
 *   4. 筛选条件生成带占位符的 WHERE
 */

import type { DbFilterOp, DbKind } from './contract'

/**
 * 列的类型类别，用来决定 LIKE 要不要先转文本。
 *
 * 这里用字符串而不是从 DbColumn.type 直接取，是为了让本文件不依赖
 * DbColumn 的完整形状 —— 调用方可能只有类型、没有整列定义。
 */
export type LikeCast = 'number' | 'boolean' | 'time' | 'text' | 'json' | 'binary' | 'other' | ''

export interface Dialect {
  /**
   * 给标识符加引号。
   *
   * **必须分两个参数传 schema 和表名**，不要把 `schema.table` 拼成一个字符串
   * 再靠 split('.') 拆 —— 表名本身可能含点号（`flyway_release_history_v2.2.0`
   * 是真实存在的表名），拆错就会生成
   * `` `db`.`table_v2`.`2`.`0` `` 这种非法 SQL。
   */
  quote: (name: string, schema?: string) => string
  /**
   * 生成分页片段。
   *
   * mssql 的 `OFFSET ... FETCH NEXT` 必须配合 `ORDER BY` 才合法，
   * 调用方在拼 SQL 时要保证有排序子句 —— 所以这里把 `ORDER BY` 也一起
   * 写进去（按第一列或主键），避免生成非法语句。
   */
  paginate: (limit: number, offset: number, orderBy?: string) => string
  /** 当前时间函数，用于快速查询模板。 */
  now: string
  /** 把原始类型归一成界面显示用的简化类型。 */
  normalizeType: (raw: string) => string
  /**
   * 生成 LIKE 条件。
   *
   * `cast` 为真时先把列转成文本再比 —— 数字列（bigint / int）直接
   * `LIKE` 在 Postgres 上是类型错误（`operator does not exist: bigint ~~ unknown`），
   * MySQL 靠隐式转换能跑但语义不对（912 因为含 1 被「包含 1」命中）。
   */
  like: (quotedColumn: string, placeholder: string, cast: boolean) => string
}

/** 一张表的定位：schema 与表名分开传，不拼成一个字符串。 */
export interface TableRef {
  schema: string
  name: string
}

/**
 * 通用引号：把内部同种引号加倍。
 *
 * SQL 标准是 `"`，MySQL 系是反引号，SQL Server 是方括号。
 * 内部出现的引号字符要转义，否则表名里带引号会拼出非法 SQL。
 *
 * schema 与表名分别加引号，中间用点连接 —— 两者内部的点号都不会被误拆。
 */
function quoteWith(open: string, close: string, escape: (name: string) => string) {
  return (name: string, schema?: string): string => {
    const quotedName = `${open}${escape(name)}${close}`
    if (!schema) return quotedName
    return `${open}${escape(schema)}${close}.${quotedName}`
  }
}

const quoteDouble = quoteWith('"', '"', (name) => name.replace(/"/g, '""'))
const quoteBacktick = quoteWith('`', '`', (name) => name.replace(/`/g, '``'))
const quoteBracket = quoteWith('[', ']', (name) => name.replace(/]/g, ']]'))

/** 归一常见类型：把各家五花八门的写法收成几类，界面据此配色。 */
function normalizeCommon(raw: string): string {
  const text = raw.toLowerCase().trim()
  // 空串表示「驱动没给类型」，返回空让界面不显示标签 —— 比显示 other 诚实
  if (!text) return ''

  if (/^(int|integer|bigint|smallint|tinyint|serial|bigserial|number)/.test(text)) return 'number'
  if (/^(decimal|numeric|money|float|double|real)/.test(text)) return 'number'
  if (/^(bool|bit)/.test(text)) return 'boolean'
  if (/^(date|time|timestamp|datetime|year)/.test(text)) return 'time'
  if (/(json|jsonb)/.test(text)) return 'json'
  if (/(blob|binary|bytea|image|varbinary)/.test(text)) return 'binary'
  if (/(char|text|string|varchar|nvarchar|clob|uuid|enum)/.test(text)) return 'text'
  return 'other'
}

export const DIALECTS: Record<DbKind, Dialect> = {
  postgres: {
    quote: quoteDouble,
    paginate: (limit, offset) => `LIMIT ${limit} OFFSET ${offset}`,
    now: 'NOW()',
    normalizeType: normalizeCommon,
    like: (column, placeholder, cast) =>
      cast ? `${column}::text ILIKE ${placeholder}` : `${column} ILIKE ${placeholder}`
  },

  mysql: {
    quote: quoteBacktick,
    paginate: (limit, offset) => `LIMIT ${limit} OFFSET ${offset}`,
    now: 'NOW()',
    normalizeType: normalizeCommon,
    // MySQL 的 LIKE 默认不区分大小写（取决于 collation），不需要 ILIKE
    like: (column, placeholder, cast) =>
      cast ? `CAST(${column} AS CHAR) LIKE ${placeholder}` : `${column} LIKE ${placeholder}`
  },

  /*
   * MariaDB 与 MySQL 语法几乎一致（它是 MySQL 的分叉）。
   * 唯一的实用差异：MariaDB 默认 collation 区分大小写的情况更常见，
   * 所以 LIKE 也用普通形式 —— 由数据库的 collation 决定行为，不强行 ILIKE。
   */
  mariadb: {
    quote: quoteBacktick,
    paginate: (limit, offset) => `LIMIT ${limit} OFFSET ${offset}`,
    now: 'NOW()',
    normalizeType: normalizeCommon,
    like: (column, placeholder, cast) =>
      cast ? `CAST(${column} AS CHAR) LIKE ${placeholder}` : `${column} LIKE ${placeholder}`
  },

  /*
   * SQL Server 差异最大：
   *   - 标识符用方括号
   *   - 分页必须 OFFSET ... FETCH NEXT，而且必须有 ORDER BY
   *   - 字符串拼接是 + 不是 ||
   */
  mssql: {
    quote: quoteBracket,
    paginate: (limit, offset) =>
      offset > 0
        ? `OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`
        : `OFFSET 0 ROWS FETCH NEXT ${limit} ROWS ONLY`,
    now: 'GETDATE()',
    normalizeType: normalizeCommon,
    like: (column, placeholder, cast) =>
      cast
        ? `CAST(${column} AS NVARCHAR(MAX)) LIKE ${placeholder}`
        : `${column} LIKE ${placeholder}`
  },

  sqlite: {
    quote: quoteDouble,
    paginate: (limit, offset) => `LIMIT ${limit} OFFSET ${offset}`,
    now: "datetime('now')",
    normalizeType: normalizeCommon,
    // SQLite 的 LIKE 默认不区分大小写（仅 ASCII）
    like: (column, placeholder, cast) =>
      cast ? `CAST(${column} AS TEXT) LIKE ${placeholder}` : `${column} LIKE ${placeholder}`
  },

  /*
   * MongoDB 不走 SQL 这条路 —— 这里只放占位实现，避免 Record<DbKind, Dialect>
   * 缺键。真正查询在 drivers/mongo.ts 里，界面也切到另一套。
   */
  mongodb: {
    quote: quoteDouble,
    paginate: () => '',
    now: 'new Date()',
    normalizeType: normalizeCommon,
    like: (column) => column
  }
}

/**
 * 拼「浏览整表」的 SQL。
 *
 * table 收 `{schema, name}` 而不是一个字符串 —— 表名里可能有点号
 * （`flyway_release_history_v2.2.0`），拼成一个字符串再拆会拆错。
 *
 * 分页参数由调用方给，这里只负责按方言拼装。
 * orderBy 可选：有主键时传主键，翻页结果才稳定（否则同一 OFFSET 可能重复/漏行）。
 */
export function buildSelectAll(
  kind: DbKind,
  table: TableRef,
  options: { limit: number; offset: number; orderBy?: string }
): string {
  const dialect = DIALECTS[kind]
  const target = dialect.quote(table.name, table.schema)
  const order = options.orderBy ? `ORDER BY ${dialect.quote(options.orderBy)}` : ''
  const page = dialect.paginate(options.limit, options.offset)
  return `SELECT * FROM ${target} ${order} ${page}`.replace(/\s+/g, ' ').trim()
}

/** 把 LIKE 的通配符转义：用户输入里的 % 和 _ 要当字面量。 */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

/**
 * 把一个参数值渲染成 SQL 字面量。
 *
 * 只用于**界面显示** —— 真正的执行永远走参数化，值不会拼进 SQL 字符串。
 * 字符串里的单引号按 SQL 标准加倍转义。
 */
function literalOf(value: unknown): string {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * 把参数内联进 SQL，**仅供界面显示**。
 *
 * 为什么需要它：
 *   「执行的 SQL」那一行如果显示 `LIKE ?`，用户会以为参数没传进去 ——
 *   实际上参数一直在走参数化绑定，只是显示的是模板。这里把值填回去，
 *   让人一眼看到真正在跑什么。
 *
 * 这个函数**绝不能**用在执行路径上：内联就是拼字符串，拼了就回到注入面。
 *
 * 按方言认占位符：postgres `$1`、mssql `@p1`、其余 `?`。
 * `?` 要跳过字符串字面量里的（`LIKE '50%?'` 那个 ? 不是占位符）。
 */
export function inlineParams(sql: string, params: unknown[], kind: DbKind): string {
  if (!params || params.length === 0) return sql

  if (kind === 'postgres') {
    return sql.replace(/\$(\d+)/g, (whole, index: string) => {
      const at = Number(index) - 1
      return at >= 0 && at < params.length ? literalOf(params[at]) : whole
    })
  }

  if (kind === 'mssql') {
    return sql.replace(/@p(\d+)/g, (whole, index: string) => {
      const at = Number(index) - 1
      return at >= 0 && at < params.length ? literalOf(params[at]) : whole
    })
  }

  /*
   * `?` 是按顺序对应的，只能逐个替换。
   * 用正则同时匹配「字符串字面量」和「?」，字符串原样保留 ——
   * 否则 `LIKE '%?%'` 里的问号会被误当成占位符，后面的参数全部错位。
   */
  let next = 0
  return sql.replace(/'(?:[^']|'')*'|\?/g, (match) => {
    if (match !== '?') return match
    if (next >= params.length) return match
    const value = literalOf(params[next])
    next += 1
    return value
  })
}

/**
 * 判断某类型在 LIKE 前是否需要转文本。
 *
 * 数字/布尔/时间都不是「字符串」，直接 LIKE 要么报错（Postgres）、
 * 要么靠隐式转换得出反直觉结果（MySQL 把 912 当成含 "1"）。
 * 转成文本之后，「包含」才真的是「文本里含这段」。
 *
 * 文本类不需要转（转了反而可能破坏索引使用），JSON/二进制/未知类型
 * 也不转 —— 那些列用「包含」本身就少见，不额外猜。
 */
function needsCast(type: string | undefined): boolean {
  if (!type) return false
  return type === 'number' || type === 'boolean' || type === 'time'
}

/** 一条筛选条件的形状。`type` 是列的归一类型，缺省时按不转文本处理。 */
export interface FilterInput {
  column: string
  op: DbFilterOp
  value: string
  /** 列的归一类型（DbColumn.type）。有它才能判断要不要 CAST。 */
  type?: string
}

/** 一组条件，组内 AND。 */
export interface FilterGroupInput {
  filters: FilterInput[]
}

/** 一条条件是否可用（有列名，且需要值时确实填了值）。 */
function isUsable(item: FilterInput): boolean {
  if (!item.column) return false
  // notnull / null 不需要值；其余必须填了值
  if (item.op === 'notnull' || item.op === 'null') return true
  return item.value !== ''
}

/**
 * 把一组条件拼成 `A AND B AND C`（不含外层括号）。
 *
 * 返回 null 表示这组没有可用条件。
 * `params` 是共享的累加器 —— 占位符序号要跨组连续（`$1`、`$2`…），
 * 每组各自从 1 开始的话 postgres / mssql 会错位。
 */
function buildGroupClause(kind: DbKind, group: FilterGroupInput, params: unknown[]): string | null {
  const dialect = DIALECTS[kind]
  const parts: string[] = []

  for (const filter of group.filters) {
    if (!isUsable(filter)) continue
    const column = dialect.quote(filter.column)

    if (filter.op === 'notnull') {
      parts.push(`${column} IS NOT NULL`)
      continue
    }
    if (filter.op === 'null') {
      parts.push(`${column} IS NULL`)
      continue
    }
    if (filter.op === 'contains') {
      // 通配符转义后再加两侧的 %，否则用户输入里的 % 会变成通配
      params.push(`%${escapeLike(filter.value)}%`)
      parts.push(dialect.like(column, placeholderOf(kind, params.length), needsCast(filter.type)))
      continue
    }
    params.push(filter.value)
    const operator = filter.op === 'eq' ? '=' : filter.op === 'gt' ? '>' : '<'
    parts.push(`${column} ${operator} ${placeholderOf(kind, params.length)}`)
  }

  return parts.length > 0 ? parts.join(' AND ') : null
}

/**
 * 把筛选条件拼成 WHERE 片段。
 *
 * 关键点：**值一律用占位符**，不拼进 SQL 字符串。
 * 表名/列名来自驱动元数据（可信），但值是用户输入 —— 拼进去就是注入面。
 * 调用方拿 `params` 一起交给驱动做参数化查询。
 *
 * 结构是「组内 AND、组间 OR」：
 *   - 单组：`A AND B`（不加多余括号，读起来干净）
 *   - 多组：`(A AND B) OR (C)` —— **每组都加括号**，不依赖 SQL 优先级
 *
 * 为什么不省略括号：`AND` 优先级高于 `OR`，`A AND B OR C` 实际是
 * `(A AND B) OR C`。显式加括号让生成的语句和界面上的分组一一对应，
 * 用户看到什么就是什么，不用在脑子里算优先级。
 *
 * 空条件返回 null，调用方据此不拼 WHERE。
 */
export function buildWhere(
  kind: DbKind,
  groups: FilterGroupInput[]
): { clause: string; params: unknown[] } | null {
  const params: unknown[] = []
  const clauses: string[] = []

  for (const group of groups) {
    const clause = buildGroupClause(kind, group, params)
    if (clause) clauses.push(clause)
  }

  if (clauses.length === 0) return null
  if (clauses.length === 1) return { clause: clauses[0]!, params }

  return { clause: clauses.map((item) => `(${item})`).join(' OR '), params }
}

/**
 * 占位符写法。
 *
 * PostgreSQL 是 `$1`，MySQL / MariaDB / SQLite 是 `?`，SQL Server 是 `@p1`。
 * 位置从 1 开始。
 */
export function placeholderOf(kind: DbKind, index: number): string {
  if (kind === 'postgres') return `$${index}`
  if (kind === 'mssql') return `@p${index}`
  return '?'
}

/**
 * 拼「浏览整表 + 筛选」的 SQL。
 *
 * 和 buildSelectAll 的区别是带 WHERE。筛选条件是可视化的产物，
 * 但生成的 SQL 会原样显示给用户 —— 看得见才能信。
 */
export function buildFilteredSelect(
  kind: DbKind,
  table: TableRef,
  options: {
    limit: number
    offset: number
    orderBy?: string
    /** 条件组：组内 AND，组间 OR。 */
    groups: FilterGroupInput[]
  }
): { sql: string; params: unknown[] } {
  const dialect = DIALECTS[kind]
  const target = dialect.quote(table.name, table.schema)
  const where = buildWhere(kind, options.groups)
  const order = options.orderBy ? `ORDER BY ${dialect.quote(options.orderBy)}` : ''
  const page = dialect.paginate(options.limit, options.offset)

  const sql = `SELECT * FROM ${target} ${where ? `WHERE ${where.clause}` : ''} ${order} ${page}`
    .replace(/\s+/g, ' ')
    .trim()

  return { sql, params: where?.params ?? [] }
}
