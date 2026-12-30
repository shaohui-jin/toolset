/**
 * 方言表与危险语句检测的测试。
 *
 * 这两个都是纯函数，是整个数据库功能里最容易出错、也最该被测试的部分：
 *   - 方言拼错 → 生成的 SQL 在某个库上直接语法错误
 *   - 危险检测漏判 → 手滑就删库
 *   - 危险检测误判 → 正常查询也弹确认，用起来烦
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DIALECTS,
  buildFilteredSelect,
  buildSelectAll,
  buildWhere,
  escapeLike,
  inlineParams
} from '../../../src/main/db/dialect.ts'
import { detectDanger, stripNoise } from '../../../src/main/db/guard.ts'

/* ---------- 引号 ---------- */

test('postgres 用双引号，内部双引号加倍', () => {
  assert.equal(DIALECTS.postgres.quote('users'), '"users"')
  assert.equal(DIALECTS.postgres.quote('my"table'), '"my""table"')
})

test('mysql 用反引号，内部反引号加倍', () => {
  assert.equal(DIALECTS.mysql.quote('users'), '`users`')
  assert.equal(DIALECTS.mysql.quote('my`table'), '`my``table`')
})

test('sqlite 用双引号', () => {
  assert.equal(DIALECTS.sqlite.quote('users'), '"users"')
})

test('带 schema 时分别加引号', () => {
  assert.equal(DIALECTS.postgres.quote('users', 'public'), '"public"."users"')
  assert.equal(DIALECTS.mysql.quote('orders', 'shop'), '`shop`.`orders`')
})

test('表名里的点号不被当成 schema 分隔符', () => {
  // 真实表名：flyway_release_history_v2.2.0
  assert.equal(
    DIALECTS.mysql.quote('flyway_release_history_v2.2.0', 'db'),
    '`db`.`flyway_release_history_v2.2.0`'
  )
  // 不带 schema 时整段加引号
  assert.equal(
    DIALECTS.mysql.quote('flyway_release_history_v2.2.0'),
    '`flyway_release_history_v2.2.0`'
  )
})

/* ---------- 分页 ---------- */

test('postgres / mysql / sqlite 的分页都是 LIMIT ... OFFSET', () => {
  for (const kind of ['postgres', 'mysql', 'sqlite'] as const) {
    assert.equal(DIALECTS[kind].paginate(100, 0), 'LIMIT 100 OFFSET 0')
    assert.equal(DIALECTS[kind].paginate(50, 150), 'LIMIT 50 OFFSET 150')
  }
})

/* ---------- 类型归一 ---------- */

test('类型归一：数字类', () => {
  for (const raw of [
    'int',
    'INTEGER',
    'bigint',
    'smallint',
    'serial',
    'decimal(10,2)',
    'numeric',
    'float',
    'double',
    'real'
  ]) {
    assert.equal(DIALECTS.postgres.normalizeType(raw), 'number', `期望 ${raw} → number`)
  }
})

test('类型归一：文本类', () => {
  for (const raw of ['varchar(64)', 'text', 'char(2)', 'nvarchar(255)', 'uuid', 'enum']) {
    assert.equal(DIALECTS.mysql.normalizeType(raw), 'text', `期望 ${raw} → text`)
  }
})

test('类型归一：时间、布尔、JSON、二进制', () => {
  assert.equal(DIALECTS.postgres.normalizeType('timestamp without time zone'), 'time')
  assert.equal(DIALECTS.postgres.normalizeType('datetime'), 'time')
  assert.equal(DIALECTS.postgres.normalizeType('boolean'), 'boolean')
  assert.equal(DIALECTS.postgres.normalizeType('tinyint(1)'), 'number')
  assert.equal(DIALECTS.postgres.normalizeType('jsonb'), 'json')
  assert.equal(DIALECTS.postgres.normalizeType('bytea'), 'binary')
})

test('类型归一：认不出的归到 other，不抛错', () => {
  assert.equal(DIALECTS.postgres.normalizeType('weird_custom_type'), 'other')
})

test('类型归一：空串表示驱动没给类型，返回空让界面不显示标签', () => {
  // 驱动给的是数字码时可能查不到映射，这时不该显示 "other" 这种噪音
  assert.equal(DIALECTS.postgres.normalizeType(''), '')
})

/* ---------- 拼 SELECT ---------- */

test('buildSelectAll 按方言拼出正确的浏览语句', () => {
  assert.equal(
    buildSelectAll('mysql', { schema: '', name: 'users' }, { limit: 100, offset: 0 }),
    'SELECT * FROM `users` LIMIT 100 OFFSET 0'
  )
  assert.equal(
    buildSelectAll('postgres', { schema: 'public', name: 'users' }, { limit: 50, offset: 100 }),
    'SELECT * FROM "public"."users" LIMIT 50 OFFSET 100'
  )
})

test('buildSelectAll 带排序时把 ORDER BY 放在分页前', () => {
  const sql = buildSelectAll(
    'postgres',
    { schema: '', name: 'users' },
    { limit: 100, offset: 0, orderBy: 'id' }
  )
  assert.equal(sql, 'SELECT * FROM "users" ORDER BY "id" LIMIT 100 OFFSET 0')
})

test('buildSelectAll 不产生多余空格', () => {
  const sql = buildSelectAll('sqlite', { schema: '', name: 't' }, { limit: 10, offset: 0 })
  assert.equal(sql.includes('  '), false, `不应有连续空格：${sql}`)
})

test('buildSelectAll：表名里的点号不会被当成 schema 分隔符', () => {
  // 真实表名：flyway_release_history_v2.2.0 —— 按点拆会拼成 `..._v2`.`2`.`0`
  const sql = buildSelectAll(
    'mysql',
    { schema: 'dev_nhai_product', name: 'flyway_release_history_v2.2.0' },
    { limit: 200, offset: 0 }
  )
  assert.equal(
    sql,
    'SELECT * FROM `dev_nhai_product`.`flyway_release_history_v2.2.0` LIMIT 200 OFFSET 0'
  )
  // 反例：不该出现被拆开的痕迹
  assert.equal(sql.includes('`.`2`'), false, `表名被拆开了：${sql}`)
})

/* ---------- LIKE 转义 ---------- */

test('escapeLike 转义 % _ 与反斜杠', () => {
  assert.equal(escapeLike('50%'), '50\\%')
  assert.equal(escapeLike('a_b'), 'a\\_b')
  assert.equal(escapeLike('a\\b'), 'a\\\\b')
  assert.equal(escapeLike('正常文本'), '正常文本')
})

/* ---------- 参数内联（仅显示用） ---------- */

test('inlineParams：mysql 的 ? 按顺序替换', () => {
  assert.equal(
    inlineParams('WHERE `a` LIKE ? AND `b` = ?', ['%1%', 'x'], 'mysql'),
    "WHERE `a` LIKE '%1%' AND `b` = 'x'"
  )
})

test('inlineParams：postgres 的 $n 按序号替换，不是按出现顺序', () => {
  // 同一个参数被引用两次时，两处都要填同一个值
  assert.equal(
    inlineParams('WHERE "a" = $2 AND "b" = $1', ['x', 'y'], 'postgres'),
    `WHERE "a" = 'y' AND "b" = 'x'`
  )
})

test('inlineParams：mssql 的 @pn', () => {
  assert.equal(inlineParams('WHERE [a] = @p1', ['7'], 'mssql'), "WHERE [a] = '7'")
})

test('inlineParams：跳过字符串字面量里的问号', () => {
  // `LIKE '%?%'` 里的 ? 不是占位符，否则后面的参数会整体错位
  assert.equal(
    inlineParams("WHERE `a` LIKE '%?%' AND `b` = ?", ['real'], 'mysql'),
    "WHERE `a` LIKE '%?%' AND `b` = 'real'"
  )
})

test('inlineParams：参数不足时保留占位符，不抛错', () => {
  assert.equal(
    inlineParams('WHERE a = ? AND b = ?', ['only'], 'mysql'),
    "WHERE a = 'only' AND b = ?"
  )
})

test('inlineParams：没有参数时原样返回', () => {
  assert.equal(inlineParams('SELECT * FROM t', [], 'mysql'), 'SELECT * FROM t')
})

test('inlineParams：单引号转义，数字不加引号，null 渲染成 NULL', () => {
  assert.equal(inlineParams('a = ?', ["it's"], 'mysql'), "a = 'it''s'")
  assert.equal(inlineParams('a = ?', [42], 'mysql'), 'a = 42')
  assert.equal(inlineParams('a = ?', [null], 'mysql'), 'a = NULL')
})

test('postgres 的 LIKE 用 ILIKE 实现不区分大小写', () => {
  const expr = DIALECTS.postgres.like('"name"', '$1', false)
  assert.match(expr, /ILIKE/)
})

test('LIKE 带 cast 时先把列转文本（数字列用「包含」不再报类型错）', () => {
  // 不转：数字列裸 LIKE，postgres 上 operator does not exist
  assert.equal(DIALECTS.postgres.like('"id"', '$1', false), '"id" ILIKE $1')
  assert.equal(DIALECTS.postgres.like('"id"', '$1', true), '"id"::text ILIKE $1')
  assert.equal(DIALECTS.mysql.like('`id`', '?', false), '`id` LIKE ?')
  assert.equal(DIALECTS.mysql.like('`id`', '?', true), 'CAST(`id` AS CHAR) LIKE ?')
  assert.equal(DIALECTS.mariadb.like('`id`', '?', true), 'CAST(`id` AS CHAR) LIKE ?')
  assert.equal(DIALECTS.mssql.like('[id]', '@p1', true), 'CAST([id] AS NVARCHAR(MAX)) LIKE @p1')
  assert.equal(DIALECTS.sqlite.like('"id"', '?', true), 'CAST("id" AS TEXT) LIKE ?')
})

/* ---------- 剥噪声 ---------- */

test('stripNoise 去掉行注释', () => {
  assert.equal(stripNoise('SELECT 1 -- DROP TABLE x').trim(), 'SELECT 1')
})

test('stripNoise 去掉块注释', () => {
  assert.equal(stripNoise('SELECT /* DROP TABLE */ 1').replace(/\s+/g, ' ').trim(), 'SELECT 1')
})

test('stripNoise 去掉单引号字符串内容', () => {
  const out = stripNoise("INSERT INTO log VALUES ('DROP TABLE users')")
  assert.equal(out.includes('DROP'), false, `字符串内容应被剥掉：${out}`)
})

test('stripNoise 处理字符串里的转义单引号', () => {
  const out = stripNoise("SELECT 'it''s DROP'")
  assert.equal(out.includes('DROP'), false)
})

test('stripNoise 去掉双引号标识符内容', () => {
  const out = stripNoise('SELECT "drop" FROM t')
  assert.equal(out.toLowerCase().includes('drop'), false)
})

/* ---------- 危险检测 ---------- */

test('DROP TABLE / DATABASE / INDEX 判为危险', () => {
  assert.equal(detectDanger('DROP TABLE users')?.kind, 'drop')
  assert.equal(detectDanger('drop database shop')?.kind, 'drop')
  assert.equal(detectDanger('DROP INDEX idx_name')?.kind, 'drop')
  assert.equal(detectDanger('  DROP TABLE users  ')?.kind, 'drop')
})

test('TRUNCATE 判为危险', () => {
  assert.equal(detectDanger('TRUNCATE TABLE users')?.kind, 'truncate')
  assert.equal(detectDanger('truncate users')?.kind, 'truncate')
})

test('ALTER TABLE 判为危险', () => {
  assert.equal(detectDanger('ALTER TABLE users ADD COLUMN age int')?.kind, 'alter')
})

test('DELETE 无 WHERE 判为删全表', () => {
  assert.equal(detectDanger('DELETE FROM users')?.kind, 'delete-all')
  assert.equal(detectDanger('delete from users;')?.kind, 'delete-all')
})

test('DELETE 有 WHERE 不判为危险', () => {
  assert.equal(detectDanger('DELETE FROM users WHERE id = 1'), null)
})

test('UPDATE 无 WHERE 判为改全表', () => {
  assert.equal(detectDanger('UPDATE users SET name = 1')?.kind, 'update-all')
})

test('UPDATE 有 WHERE 不判为危险', () => {
  assert.equal(detectDanger('UPDATE users SET name = 1 WHERE id = 2'), null)
})

test('普通查询不判为危险', () => {
  for (const sql of [
    'SELECT * FROM users',
    'SELECT * FROM users WHERE id = 1',
    'INSERT INTO users (name) VALUES (1)',
    'WITH t AS (SELECT 1) SELECT * FROM t',
    'SHOW TABLES',
    'EXPLAIN SELECT * FROM users'
  ]) {
    assert.equal(detectDanger(sql), null, `不该判危险：${sql}`)
  }
})

test('注释里的 DROP 不算危险', () => {
  assert.equal(detectDanger('-- DROP TABLE users\nSELECT 1'), null)
  assert.equal(detectDanger('/* DROP TABLE users */ SELECT 1'), null)
})

test('字符串字面量里的 DROP 不算危险', () => {
  assert.equal(detectDanger("INSERT INTO log VALUES ('DROP TABLE users')"), null)
})

test('列名里带 delete 不算危险', () => {
  assert.equal(detectDanger('SELECT deleted_at FROM users'), null)
})

test('空语句不判危险', () => {
  assert.equal(detectDanger(''), null)
  assert.equal(detectDanger('   '), null)
  assert.equal(detectDanger('-- 只有注释'), null)
})

test('危险信息带给人看的说明', () => {
  const info = detectDanger('DROP TABLE users')
  assert.ok(info)
  assert.ok(info.message.includes('不可恢复'))
})

/* ---------- 二期：新增方言 ---------- */

test('mariadb 用反引号，分页与 mysql 一致', () => {
  assert.equal(DIALECTS.mariadb.quote('users'), '`users`')
  assert.equal(DIALECTS.mariadb.paginate(100, 0), 'LIMIT 100 OFFSET 0')
})

test('mssql 用方括号，内部方括号加倍', () => {
  assert.equal(DIALECTS.mssql.quote('users'), '[users]')
  assert.equal(DIALECTS.mssql.quote('my]table'), '[my]]table]')
})

test('mssql 分页用 OFFSET ... FETCH NEXT', () => {
  assert.equal(DIALECTS.mssql.paginate(100, 0), 'OFFSET 0 ROWS FETCH NEXT 100 ROWS ONLY')
  assert.equal(DIALECTS.mssql.paginate(50, 150), 'OFFSET 150 ROWS FETCH NEXT 50 ROWS ONLY')
})

test('mssql 带 schema 时逐段加方括号', () => {
  assert.equal(DIALECTS.mssql.quote('users', 'dbo'), '[dbo].[users]')
})

/* ---------- 列筛选：WHERE 生成 ---------- */

test('buildWhere：空筛选返回 null', () => {
  assert.equal(buildWhere('mysql', []), null)
  assert.equal(buildWhere('mysql', [{ filters: [] }]), null)
})

test('buildWhere：contains 生成 LIKE 并转义通配符', () => {
  const result = buildWhere('mysql', [
    { filters: [{ column: 'name', op: 'contains', value: '50%' }] }
  ])
  assert.ok(result)
  assert.equal(result.clause, '`name` LIKE ?')
  assert.deepEqual(result.params, ['%50\\%%'])
})

test('buildWhere：eq / gt / lt 生成对应运算符', () => {
  const eq = buildWhere('postgres', [{ filters: [{ column: 'id', op: 'eq', value: '1' }] }])
  assert.equal(eq?.clause, '"id" = $1')

  const gt = buildWhere('postgres', [{ filters: [{ column: 'age', op: 'gt', value: '18' }] }])
  assert.equal(gt?.clause, '"age" > $1')

  const lt = buildWhere('postgres', [{ filters: [{ column: 'age', op: 'lt', value: '60' }] }])
  assert.equal(lt?.clause, '"age" < $1')
})

test('buildWhere：notnull / null 不需要值', () => {
  const notnull = buildWhere('mysql', [
    { filters: [{ column: 'email', op: 'notnull', value: '' }] }
  ])
  assert.equal(notnull?.clause, '`email` IS NOT NULL')
  assert.deepEqual(notnull?.params, [])

  const isNull = buildWhere('mysql', [{ filters: [{ column: 'email', op: 'null', value: '' }] }])
  assert.equal(isNull?.clause, '`email` IS NULL')
})

test('buildWhere：组内多个条件用 AND 连接，占位符递增', () => {
  const result = buildWhere('postgres', [
    {
      filters: [
        { column: 'name', op: 'contains', value: 'a', type: 'text' },
        { column: 'age', op: 'gt', value: '18', type: 'number' }
      ]
    }
  ])
  assert.equal(result?.clause, '"name" ILIKE $1 AND "age" > $2')
  assert.equal(result?.params.length, 2)
})

test('buildWhere：数字列用「包含」时先转文本', () => {
  // 真实场景：id 是 bigint，选「包含」输入 1 —— 不转文本的话
  // postgres 直接报 operator does not exist，mysql 则会把 912 也算命中
  const result = buildWhere('postgres', [
    { filters: [{ column: 'id', op: 'contains', value: '1', type: 'number' }] }
  ])
  assert.equal(result?.clause, '"id"::text ILIKE $1')
  assert.deepEqual(result?.params, ['%1%'])

  const mysql = buildWhere('mysql', [
    { filters: [{ column: 'id', op: 'contains', value: '1', type: 'number' }] }
  ])
  assert.equal(mysql?.clause, 'CAST(`id` AS CHAR) LIKE ?')
})

test('buildWhere：文本列不转 CAST（避免破坏索引使用）', () => {
  const result = buildWhere('mysql', [
    { filters: [{ column: 'name', op: 'contains', value: '张', type: 'text' }] }
  ])
  assert.equal(result?.clause, '`name` LIKE ?')
})

test('buildWhere：没给列类型时退回不带 CAST 的旧行为', () => {
  const result = buildWhere('mysql', [
    { filters: [{ column: 'name', op: 'contains', value: 'a' }] }
  ])
  assert.equal(result?.clause, '`name` LIKE ?')
})

test('buildWhere：占位符按库区分（postgres $n / mysql ? / mssql @pn）', () => {
  const groups = [{ filters: [{ column: 'id', op: 'eq' as const, value: '1' }] }]
  assert.equal(buildWhere('postgres', groups)?.clause, '"id" = $1')
  assert.equal(buildWhere('mysql', groups)?.clause, '`id` = ?')
  assert.equal(buildWhere('mssql', groups)?.clause, '[id] = @p1')
})

test('buildWhere：值为空的条件被跳过', () => {
  const result = buildWhere('mysql', [
    {
      filters: [
        { column: 'name', op: 'contains', value: '' },
        { column: 'age', op: 'gt', value: '18' }
      ]
    }
  ])
  // 只有 age 那条生效
  assert.equal(result?.clause, '`age` > ?')
  assert.equal(result?.params.length, 1)
})

/* ---------- 条件组：组内 AND、组间 OR ---------- */

test('buildWhere：多个组用 OR 连接，每组都加括号', () => {
  const result = buildWhere('mysql', [
    { filters: [{ column: 'status', op: 'eq', value: '1' }] },
    { filters: [{ column: 'status', op: 'eq', value: '2' }] }
  ])
  // 显式加括号，不依赖 SQL 的 AND 优先级
  assert.equal(result?.clause, '(`status` = ?) OR (`status` = ?)')
  assert.deepEqual(result?.params, ['1', '2'])
})

test('buildWhere：组内 AND + 组间 OR 组合', () => {
  const result = buildWhere('mysql', [
    {
      filters: [
        { column: 'status', op: 'eq', value: '1' },
        { column: 'type', op: 'eq', value: '2' }
      ]
    },
    { filters: [{ column: 'status', op: 'eq', value: '3' }] }
  ])
  assert.equal(result?.clause, '(`status` = ? AND `type` = ?) OR (`status` = ?)')
  assert.deepEqual(result?.params, ['1', '2', '3'])
})

test('buildWhere：单组不加多余括号', () => {
  const result = buildWhere('mysql', [
    {
      filters: [
        { column: 'status', op: 'eq', value: '1' },
        { column: 'type', op: 'eq', value: '2' }
      ]
    }
  ])
  // 只有一组时加括号没有意义，读起来还更吵
  assert.equal(result?.clause, '`status` = ? AND `type` = ?')
})

test('buildWhere：占位符跨组连续递增（postgres 不能每组从 1 开始）', () => {
  const result = buildWhere('postgres', [
    { filters: [{ column: 'a', op: 'eq', value: '1' }] },
    { filters: [{ column: 'b', op: 'eq', value: '2' }] }
  ])
  assert.equal(result?.clause, '("a" = $1) OR ("b" = $2)')
})

test('buildWhere：空组被忽略，不产生 OR () 这种非法片段', () => {
  const result = buildWhere('mysql', [
    { filters: [] },
    { filters: [{ column: 'status', op: 'eq', value: '1' }] },
    { filters: [{ column: 'name', op: 'contains', value: '' }] }
  ])
  // 只有中间那组有效 → 单组，不加括号
  assert.equal(result?.clause, '`status` = ?')
  assert.deepEqual(result?.params, ['1'])
})

test('buildFilteredSelect：拼出带 WHERE 的完整语句', () => {
  const result = buildFilteredSelect(
    'mysql',
    { schema: '', name: 'users' },
    {
      limit: 100,
      offset: 0,
      orderBy: 'id',
      groups: [{ filters: [{ column: 'name', op: 'contains', value: '张' }] }]
    }
  )
  assert.equal(
    result.sql,
    'SELECT * FROM `users` WHERE `name` LIKE ? ORDER BY `id` LIMIT 100 OFFSET 0'
  )
  assert.deepEqual(result.params, ['%张%'])
})

test('buildFilteredSelect：没有筛选时不带 WHERE', () => {
  const result = buildFilteredSelect(
    'postgres',
    { schema: 'public', name: 'users' },
    {
      limit: 50,
      offset: 0,
      orderBy: 'id',
      groups: []
    }
  )
  assert.equal(result.sql, 'SELECT * FROM "public"."users" ORDER BY "id" LIMIT 50 OFFSET 0')
  assert.deepEqual(result.params, [])
})

test('buildFilteredSelect：含点号的表名也正确', () => {
  const result = buildFilteredSelect(
    'mysql',
    { schema: 'db', name: 'flyway_release_history_v2.2.0' },
    {
      limit: 200,
      offset: 0,
      orderBy: 'installed_rank',
      groups: []
    }
  )
  assert.equal(
    result.sql,
    'SELECT * FROM `db`.`flyway_release_history_v2.2.0` ORDER BY `installed_rank` LIMIT 200 OFFSET 0'
  )
})
