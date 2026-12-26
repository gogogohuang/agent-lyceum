// Evidence constraints apply even when a keyword or role hint matched.
const perf = /效能|速度|載入緩慢|回應太慢|頁面很慢|latency|performance|load time|slow (?:login|page)/i;
const query = /慢(?:速)?查詢|查詢耗時|查詢計畫|查詢瓶頸|slow quer|query plan|database query latency|SQL trace/i;
const negatedSlowQuery = /(?:無|沒有(?:發現|觀察到)?|未發現|未觀察到)\s*慢(?:速)?查詢|\b(?:no|without)\s+(?:any\s+)?slow quer(?:y|ies)\b/gi;
const database = /\bsql\b|database quer|資料庫查詢|慢查詢|索引診斷/i;
export function intentFit(task: string, description: string) {
  if (database.test(description)) {
    if (query.test(task.replace(negatedSlowQuery, " "))) return "evidence";
    if (perf.test(task)) return "defer";
  }
  if (
    perf.test(task) &&
    /oauth|authentication|redesign|認證|改版|登入流程|重新設計/i.test(description) &&
    !/認證耗時|auth(?:entication)? latency|改版需求|redesign requested/i.test(task)
  )
    return "defer";
  return "neutral";
}
