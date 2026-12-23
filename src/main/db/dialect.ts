/**
 * 方言表的入口。
 *
 * 实现已经搬到 `src/shared/db-sql.ts` —— 渲染进程也要拼同样的 SQL，
 * 两处各写一份必然漂移（之前就漂了：渲染进程漏了 escapeLike，
 * postgres 的 ::text 转换只在主进程这份里有，而实际执行走的是渲染进程拼的）。
 *
 * 这里只做转发，保持 `drivers/sql.ts` 与 `dialect.test.ts` 的 import 路径不变。
 *
 * 扩展名必须写全 `.ts`：单测用 `node --test` 直接跑 TS（Node 24 的类型剥离），
 * 它的 ESM 解析不像打包器那样会自动补扩展名，漏了就是 ERR_MODULE_NOT_FOUND。
 */
export {
  DIALECTS,
  buildFilteredSelect,
  buildSelectAll,
  buildWhere,
  escapeLike,
  inlineParams,
  placeholderOf
} from '../../shared/db-sql.ts'

export type {
  Dialect,
  FilterGroupInput,
  FilterInput,
  LikeCast,
  TableRef
} from '../../shared/db-sql.ts'
