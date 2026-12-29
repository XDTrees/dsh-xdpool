/**
 * 告诉客户端「这个错误别再自动重试」。
 *
 * 池子对外是个 OpenAI 兼容端点，客户端（以及中间的 SDK）看到 429 / 5xx 默认会
 * 指数退避重试。可这里的 429 已经由池子内部换过号：能换的早就换完了，再重试
 * 只会把同一批账号再打一遍，被上游记成更重的风控。5xx 同理，重试是纯粹的放大器。
 *
 * 所以错误响应上明确挂 `x-should-retry: false`（OpenAI 生态里客户端认这个头），
 * 并给一个极短的 `retry-after`：429 给 1 秒（让用户手点重试时不至于空转），
 * 5xx 给 0（立刻可重试，但不要自动）。
 */
export function noRetryHeadersFor(status: number): Record<string, string> {
  if (status === 429) return { 'x-should-retry': 'false', 'retry-after': '1' }
  if (status >= 500 && status <= 599) return { 'x-should-retry': 'false', 'retry-after': '0' }
  return {}
}
