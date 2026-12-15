export const DEFAULT_RETRY_LIMIT = 2;

export function retryLimit(setting?: number): number {
  return setting ?? DEFAULT_RETRY_LIMIT;
}
