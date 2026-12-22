/** Narrow untrusted worker and argument values before touching host services. */
export interface WorkerInvokeConfig {
  binaryPath?: string
  required?: boolean
  denyCredentialReads?: boolean
  toolCallTimeoutMs?: number
  indexCache?: boolean
}
export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
export function errorText(error: unknown): string {
  return String(record(error) ? error.message ?? error : error)
}
/** 取消判定：调用方已中止或底层抛出 AbortError，与权限/基础设施故障区分。 */
export function isCancellation(signal: { readonly aborted?: boolean } | undefined, error: unknown): boolean {
  return signal?.aborted === true || (record(error) && error.name === 'AbortError')
}
