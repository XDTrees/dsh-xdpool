/**
 * 线上 wire 消息空正文清理（issue #73 共享实现）。
 *
 * 背景：一轮生成被中断后，历史里会留下只有 reasoning、没有正文的 assistant 消息；
 * 序列化成 OpenAI 兼容 wire 格式时 `content` 为空字符串（或空数组），国内网关以
 * 400 / 11151（`a message has empty content`）拒绝，且该码不在重试集合里，导致
 * 后续每一轮重放历史都失败。
 *
 * 规则与 `buddy-adapter.ts` 原实现逐字一致：
 * - 仅针对 `assistant` / `system`（`user` 消息刻意不过滤）；
 * - 带 `tool_calls` 的 assistant 即使 `content` 为空也保留（工具结果引用它的 id）；
 * - `content` 为字符串时看 `trim()` 后是否为空，为数组时看 `length === 0`。
 */
export function isBlankWireMessage(entry: unknown): boolean {
  if (entry === null || typeof entry !== 'object') return false
  const rec = entry as { role?: unknown; tool_calls?: unknown; content?: unknown }
  if (rec.role !== 'assistant' && rec.role !== 'system') return false
  if (Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0) return false
  const content = rec.content
  if (typeof content === 'string') return content.trim().length === 0
  if (Array.isArray(content)) return content.length === 0
  return false
}

/** 剔除空正文的 assistant/system 消息；没有需要剔除的项时返回原数组引用。 */
export function dropBlankWireMessages<T>(wire: T[]): T[] {
  const kept = wire.filter((entry) => !isBlankWireMessage(entry))
  return kept.length === wire.length ? wire : kept
}
