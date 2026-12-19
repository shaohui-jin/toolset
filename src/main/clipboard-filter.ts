/**
 * 剪贴板内容的敏感判定。
 *
 * 单独一个文件，不引 electron —— 这样能被 node 直接测。
 * 判定逻辑是这一层最容易出错、也最需要测试的部分。
 *
 * 这条规则的代价是不对称的：
 *   - 漏判（把密码记进历史）后果严重，且不可挽回
 *   - 误判（少记一条正常内容）只是少一条记录
 * 所以宁可误判。
 */

/**
 * 像凭据的东西。这些模式对应真实的凭据格式，不是猜的：
 *   - PEM 私钥头
 *   - 常见 Token 前缀（ghp_ / xoxb- / sk- / AKIA）
 *   - JWT（三段 base64）
 *   - 「password=xxx」这类键值对
 *
 * 键值那条规则刻意排除了代码写法：
 * `const token = getToken()` 这种在代码里太常见，判成敏感会把整段代码
 * 都拒之门外。所以要求值看起来像凭据本身（长且无空格、无括号）。
 */
const SENSITIVE_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\bsk-[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /*
   * 键值对。三条限制避开代码：
   *   1. 值至少 8 个字符（短值多半是变量名或占位符）
   *   2. 值里不能有空格、括号（代码里的表达式会带这些）
   *   3. 键名要独立成词（前面不能紧贴字母，避开 myToken）
   */
  /(?<![\w.])(?:password|passwd|pwd|secret|token|apikey|api[_-]?key)\s*[:=]\s*["']?[^\s(){}[\];,]{8,}["']?(?![A-Za-z0-9_(])/i
]

/** 只检查前 8KB：敏感内容几乎总在开头，扫全文对长文本是浪费。 */
const SAMPLE_BYTES = 8192

export function looksSensitive(text: string): boolean {
  if (!text) return false
  const sample = text.length > SAMPLE_BYTES ? text.slice(0, SAMPLE_BYTES) : text
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(sample))
}
