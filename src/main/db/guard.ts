/**
 * 危险语句检测。
 *
 * 纯函数，不引 electron —— 能被 node 直接测。
 *
 * 用途是**执行前提醒**，不是禁止。用户明确要求不做只读限制，
 * 但「点一下就 DROP TABLE」和「点一下弹个确认」的成本差很远，
 * 后者几乎不影响手感却能挡住手滑。
 *
 * 判据的难点在于别被「看起来像但不是」的东西骗到：
 *   - 注释里的 DROP（`-- DROP TABLE x`）
 *   - 字符串字面量里的 DROP（`INSERT INTO log VALUES ('DROP')`）
 *   - 列名里带 delete（`SELECT deleted_at FROM users`）
 * 所以先剥掉注释与字面量，再匹配关键字。
 */

/** 危险动作。返回命中的类型，没命中返回 null。 */
export type DangerKind = 'drop' | 'truncate' | 'delete-all' | 'update-all' | 'alter' | 'grant'

export interface DangerInfo {
  kind: DangerKind
  /** 给人看的一句话，直接显示在确认框里。 */
  message: string
}

/**
 * 剥掉注释与字符串字面量，只留语句骨架。
 *
 * 不做完整词法分析 —— 只要够判断关键字就行。三种都要处理：
 *   - `-- 行注释` 到行尾
 *   - `/* 块注释 *\/`
 *   - `'字符串'` 与 `"标识符"`（后者可能是列名，但里面的关键字也不该算）
 */
export function stripNoise(sql: string): string {
  let out = ''
  let i = 0
  const n = sql.length

  while (i < n) {
    const ch = sql[i]!
    const next = sql[i + 1]

    // 行注释
    if (ch === '-' && next === '-') {
      while (i < n && sql[i] !== '\n') i++
      continue
    }

    // 块注释
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i += 2
      continue
    }

    // 单引号字符串：内部连续两个单引号是转义
    if (ch === "'") {
      i++
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      out += " '' "
      continue
    }

    // 双引号标识符 / 反引号标识符：内容不参与关键字判断
    if (ch === '"' || ch === '`') {
      const quote = ch
      i++
      while (i < n) {
        if (sql[i] === quote) {
          i++
          break
        }
        i++
      }
      out += ' "" '
      continue
    }

    out += ch
    i++
  }

  return out
}

/**
 * 判断这段 SQL 有没有危险动作。
 *
 * 只检查第一条语句：多语句（`a; b`）时取第一条，因为大多数客户端
 * 一次只执行一条。真要多语句执行，每条都过一遍更稳妥 —— 这里保持简单。
 */
export function detectDanger(sql: string): DangerInfo | null {
  const bare = stripNoise(sql).trim()
  if (!bare) return null

  const first = bare.split(';')[0]!.trim().toUpperCase()
  if (!first) return null

  if (/^DROP\s+(TABLE|DATABASE|SCHEMA|INDEX|VIEW)/.test(first)) {
    return { kind: 'drop', message: '这条语句会删除表或库，数据不可恢复' }
  }
  if (/^TRUNCATE\b/.test(first)) {
    return { kind: 'truncate', message: '这条语句会清空整张表，数据不可恢复' }
  }
  if (/^ALTER\s+TABLE/.test(first)) {
    return { kind: 'alter', message: '这条语句会修改表结构' }
  }
  if (/^GRANT\b|^REVOKE\b/.test(first)) {
    return { kind: 'grant', message: '这条语句会修改权限' }
  }

  /*
   * DELETE / UPDATE 要看有没有 WHERE。
   * 没有 WHERE 等于动全表 —— 这是最容易手滑的一种。
   */
  if (/^DELETE\s+FROM\b/.test(first) && !/\bWHERE\b/.test(first)) {
    return { kind: 'delete-all', message: '这条 DELETE 没有 WHERE，会删除整张表的数据' }
  }
  if (/^UPDATE\b/.test(first) && !/\bWHERE\b/.test(first)) {
    return { kind: 'update-all', message: '这条 UPDATE 没有 WHERE，会改动整张表的数据' }
  }

  return null
}
