# #378 首屏三問辨讀驗收（凍結 v1）

## 測試條件

- Chromium，CSS viewport 390×844 與 1440×900，100% zoom，預設字級，繁體中文；各案例先測亮色，再補暗色與鍵盤展開證據。
- 來源固定為 `test/web-run-overview.test.ts` 的 base 與 cases，使用本機測試資料，禁止連接真實 run。
- 每裝置 20 位未看過答案的使用者，兩組不同受試者，共 40 位。每人各做全部案例一次，順序以受試者編號循環位移（案例列表順序固定如下），不展示答案、不提示。無真人資料，樣本目前 0。
- 三問同時提供：上一個已結束輪次的負責者、輪次與結果？現在狀態及負責者？下一步已知是什麼（或未知/無後續）？
- 以錄影時間軸（至少 60 fps）記錄 t0（導覽／注入 snapshot）、t1（首屏三欄完整可讀，無捲動或展開）、t2（首次三問皆答對）。允許修正，記錄第一次作答是否有任一錯誤；30 秒內仍未全對記為未完成且以 30 秒計入延遲。t1 缺失記首屏失敗，不排除該筆。
- 逐案逐裝置記錄 t1−t0、t2−t1（毫秒），分別計算 nearest-rank p90（排序後第 ceil(0.9*n) 筆）、首次任一錯答人數 / 20；p90 辨讀 ≤3000 ms 為目標。錯答率如實報告。若首屏失敗或無樣本，不能宣稱達標。

## 瀏覽器 fixture 重現

使用外層瀏覽器 harness 將 `/events` 替換為 SSE snapshot，保持既有 Web UI 其他請求不變。以測試檔中的 base（Solo 首案）或 cases 的 run 原樣放入下列 JSON 外殼，對每個案例重新載入頁面，網址 hash 選該模式與 fixture 專案。live=down 時 snapshot 後觸發 EventSource error（不發新 snapshot），等待斷線提示再開始計時。事件資料不需讀完整 run。

```js
// run 為該測試案例的 run；mode = run.solo_agent ? "solo" : "team"
const report = {
  schema_version: 1,
  project: { name: "fixture", dir: "/fixture", lead: "frontend" },
  agents: [],
  run,
};
const event = {
  type: "snapshot",
  projects: [{
    name: "fixture",
    frame: { schema_version: 1, report, runs: { fixture: report } },
  }],
};
// SSE body: "data: " + JSON.stringify(event) + "\n\n"
// hash: #!solo/fixture/fixture or #!team/fixture/fixture
```

可直接從測試檔匯出 fixture（Node 22，於 repo 根目錄執行），避免手抄資料：

```sh
node --experimental-strip-types --input-type=module <<'JS' > /tmp/issue-378-fixtures.json
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
const source = readFileSync("test/web-run-overview.test.ts", "utf8");
const base = source.slice(source.indexOf("const at ="), source.indexOf('describe("run overview"'));
const cases = source.slice(source.indexOf("const ended:"), source.indexOf('describe("event snapshots"'));
const fixtures = new Function(stripTypeScriptTypes(base + cases) +
  '\nreturn [{ id: "solo", run: base, live: "up" }, ...cases];')();
console.log(JSON.stringify(fixtures, null, 2));
JS
```

每次截圖保留 viewport、案例 ID、瀏覽器版本與 commit。確認三個 summary 的 bounding rect 全部位於 viewport 與 main 可視區，且明文無截斷；以 Tab、Enter、Space 逐一展開，確認證據內容、hash 不變，SSE frame 更新後狀態正確。另以 quota snapshot 含三種 runtime 各兩個 window，驗證摘要仍在首屏。重連時在新 snapshot 前維持過期，更新後恢復。換另一 tab 重複檢查。

## 凍結答案與逐案結果

「待測」表示 t1−t0 p90 / t2−t1 p90 / 首次錯答率均未取得實測；兩尺寸分別記錄。所有案例皆標待測，不以單元測試取代真人辨讀。

| ID | 上一步 | 現在 | 下一步 | 390×844 | 1440×900 |
|---|---|---|---|---|---|
| solo | 第 1 輪 frontend 成功 | 執行中 · frontend | 未知 | 待測 | 待測 |
| team | 第 1 輪 backend 失敗 | 執行中 · backend、frontend | 未知 | 待測 | 待測 |
| reviewing | 第 1 輪 frontend 成功 | 執行中 · frontend-reviewer | 未知 | 待測 | 待測 |
| review | 第 1 輪 frontend 成功 | 待人工審查 · 人工 | 人工審查 | 待測 | 待測 |
| ask | 第 1 輪 frontend 成功 | 等待回答 · 人工 | 回答 1 個問題 | 待測 | 待測 |
| failed | 第 1 輪 backend 失敗 | 失敗 · backend | 未知 | 待測 | 待測 |
| interrupted | 第 1 輪 frontend 成功 | 已中斷 · 負責者未知 | 未知 | 待測 | 待測 |
| completed | 第 1 輪 frontend 成功 | 完成 | 無後續 | 待測 | 待測 |
| old | 無已結束輪次紀錄 | 已結束 · 結果未驗證 | 未知 | 待測 | 待測 |
| conflict | 第 1 輪 frontend 成功 | 狀態衝突 · 負責者未知 | 未知 | 待測 | 待測 |
| terminal-conflict | 第 1 輪 frontend 成功 | 狀態衝突 · 負責者未知 | 未知 | 待測 | 待測 |
| offline | 第 1 輪 frontend 成功 | 資料過期 · 目前未知 | 未知 | 待測 | 待測 |
| gone | 第 1 輪 frontend 成功 | 程序已不存在 · 目前未知 | 未知 | 待測 | 待測 |
| scheduled | 第 1 輪 frontend 成功 | 失敗 · 負責者未知 | 額度續跑待處理 | 待測 | 待測 |
| idle | 第 1 輪 frontend 成功 | 執行中 · 負責者未知 | 未知 | 待測 | 待測 |
| waiting-unknown | 第 1 輪 frontend 成功 | 等待中 · 資料不足 | 未知 | 待測 | 待測 |

原始紀錄欄位：受試者匿名 ID、裝置、案例、t0、t1、t2、第一次三答文字、第一次錯答數、首屏是否完整、是否逾時。所有真人原始紀錄：待測。

## 離線統計工具

把真人原始紀錄存成 JSONL（一行一筆），於 repo 根目錄執行。工具不連網，也不寫檔：

```sh
node scripts/issue-378-stats.mjs records.jsonl
```

欄位格式如下，`<…>` 須填入實測值：

```text
{"participant":"<匿名代號>","device":"<390x844 或 1440x900>","case":"<案例 ID>","t0":<ms>,"t1":<ms 或 null>,"t2":<ms 或 null>,"first_answers":["<上一步>","<現在>","<下一步>"],"first_wrong":<0–3>,"first_screen_complete":<true 或 false>,"timed_out":<true 或 false>}
```

- 時間為同一錄影時間軸上的整數毫秒。首屏失敗時 `t1` 填 `null`、`first_screen_complete` 填 `false`；未全對時 `t2` 填 `null`、`timed_out` 填 `true`。
- 三答照第一次作答原文填寫，未作答（含 30 秒截止時仍未答）填空字串並計為錯答，因此逾時紀錄的 `first_wrong` 至少為 1；首次全對卻記為逾時會被拒絕。`first_wrong` 由人工對照凍結答案判定，工具只檢查明顯矛盾。
- 輸出逐案逐裝置的 p90、首次錯答人數、首屏失敗與逾時數。缺 `t1` 的紀錄保留在樣本中，排在延遲最末；p90 落在該筆時顯示「無法計算」。
- 每裝置恰 20 人各做完 16 案例、無首屏失敗，且 32 組的 t2−t1 p90 都 ≤3000 ms，才判定達標。錯答率只如實列出，不設門檻。
- 結束碼：0 達標；1 未達標或樣本不符；2 輸入無效（逐行列出原因，不產生統計）。
- 工具無法確認資料是否來自真人，也不檢查案例順序、亮暗色與計時是否正確，須保留錄影由人工核對。
