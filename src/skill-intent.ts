// Evidence constraints apply even when a keyword or role hint matched.
const perf = /效能|速度|載入緩慢|回應太慢|頁面很慢|latency|performance|load time|slow (?:login|page)/i;
const query = /查詢耗時|查詢計畫|查詢瓶頸|query plan|database query latency|SQL trace|診斷\s*SQL|SQL\s*診斷|\bdiagnose\s+(?:the\s+)?SQL\b|\bSQL diagnostics?\b/i;
const slowQuery = /慢(?:速)?查詢|\bslow quer(?:y|ies)\b/gi;
const uncertainZh = /(?:無|沒有(?:發現|觀察到)?|未發現|未觀察到|排除(?:了)?|排查|是否|若|如果|假設性?|可能|疑似)(?:有|存在|出現|發現|是|的)?\s*$/;
const uncertainEn = /\b(?:no|without|if|whether|possible|potential|hypothetical|suspected|check for|look for|investigate|rule[ds]? out)\s+(?:there (?:is|are) |we (?:find|see) )?(?:a |any |the )?$/i;
const uncertainAfter = /^\s*(?:(?:已經?)?(?:被)?排除|待排查|(?:has been |have been |was |were |is |are )?(?:ruled out|unconfirmed|suspected|pending investigation)\b)/i;

function hasSlowQuery(task: string) {
  // Qualify each mention separately so a later trace can confirm it.
  for (const match of task.matchAll(slowQuery)) {
    const before = task.slice(Math.max(0, match.index - 128), match.index);
    if (uncertainZh.test(before) || uncertainEn.test(before)) continue;
    if (!uncertainAfter.test(task.slice(match.index + match[0].length))) return true;
  }
  return false;
}

const database = /\bsql\b|database quer|資料庫查詢|慢查詢|索引診斷/i;
export function intentFit(task: string, description: string) {
  if (database.test(description)) {
    if (query.test(task) || hasSlowQuery(task)) return "evidence";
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

// Only for extracting positive implementation requests. Keep the original text for
// scope, explicit instructions and all other capabilities.
export function testOnlyScope(text: string): boolean {
  // A follow-up can cite completed code and a later independent review.
  if (/(?:這次|本次|目前)只(?:做|執行|需)唯讀驗證|\b(?:this is a |current task: )verification-only (?:regression )?test\b/i.test(text))
    return true;
  return /(?:^|[。！？\n])\s*只(?:新增|修改)\s*[\w./-]+\.(?:test|spec)\.[\w-]+\s*(?:[，。]|$)|^\s*(?:-\s*)?(?:allowed:\s*)?(?:add|edit|modify)\s+[\w./-]+\.(?:test|spec)\.[\w-]+\s+only[.]?\s*$/im.test(text);
}

export function implementationRequests(text: string): string {
  if (testOnlyScope(text))
    return "";
  // A response-only explanation is a prose deliverable. Keep independent code requests intact.
  text = text.replace(
    /\b(?:add|create|write)\s+(?:a\s+|an\s+)?read[- ]only\s+(?:delivery\s+)?(?:note|summary|description|explanation|report)\b|(?:新增|建立|撰寫)\s*唯讀(?:交付)?(?:說明|摘要|報告)/gi,
    " ",
  );
  return text.replace(/但(?:是)?|\b(?:but|instead)\b/gi, ";").replace(
    /(?:不要|不得|不可|禁止|請勿|勿|無需|無須|不用)\s*(?:自行|嘗試)?\s*(?:修復|修正|實作|重構|新增|建立|開發|除錯)[^，。；！？、,;.!?\n]*|\b(?:do not|don't|don’t|must not|never|without)\s+(?:try to )?(?:fix(?:ing)?|repair(?:ing)?|implement(?:ing)?|refactor(?:ing)?|debug(?:ging)?)\b[^,;.!?\n]*/gi,
    " ",
  );
}

// A quoted transcription target is data. Preserve instructions outside the quote.
export function taskActions(text: string): string {
  // A test listed among protected files is not a requested test deliverable.
  return text.replace(
    /[\w./-]+\.(?:test|spec)\.\w+(?=[`'"]?(?:,\s*[\w./-]+)*(?: and everything else)?\s*(?:(?:stays?|remains?) unchanged\b|保持不變))/gi,
    " ",
  ).replace(
    /((?:抄錄|照抄|轉錄|逐字複製|\btranscribe\b|\bcopy verbatim\b)[^。！？.!?\n「“"]{0,48})(?:「[^」\n]*」|“[^”\n]*”|"[^"\n]*")/gi,
    "$1 ",
  );
}
