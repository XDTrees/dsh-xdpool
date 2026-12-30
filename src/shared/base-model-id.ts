/** Strip a trailing "(level)" thinking suffix so lookups hit the base id. */
export function baseModelId(model: string): string {
  return model.replace(/\([^()]+\)\s*$/u, '').trim()
}
