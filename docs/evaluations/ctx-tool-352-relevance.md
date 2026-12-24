# 評估：共用檢索的別名、最低相關門檻與摘錄長度（#352）

在 #359 的固定案例上，每次只改一個變因，逐案比較首查命中、無關誤取與預算後召回。全程離線，不使用模型或網路。

## 1. 結論

| 變因 | 決定 | 主要依據 |
|---|---|---|
| 別名 | 採用：登入概念一組 | `synonym-miss` 由未命中變成第一名 |
| 最低相關門檻 | 採用：只靠內文命中時，需要 2 個不同的詞；短筆記改看命中比例 | `no-relevant-memory` 由誤取 1 筆變成零筆 |
| 罕見專名例外（#406 後續） | 採用：內文只命中一個詞，但它是罕見專名時可入選 | `body-only-one-word` 首查恢復命中，沒有增加任何誤取 |
| 摘錄長度 | 維持 2048 bytes | 1024 bytes 救回一案，也弄丟另一案的答案 |

固定的 22 案由 18 案通過變成 20 案，沒有任何一案的首查召回或預算後召回下降。另外增加的 12 案由 6 案通過變成 10 案，其中 1 案因門檻而退步（見第 5 節）。

兩個套件使用同一個評分器（`packages/lyceum-ctx-tool/src/core/memory-retrieval.ts`），所以規則同時作用於獨立的 ctx-tool、Lyceum 記憶檢索與 persona 的記憶訊號。沒有新增任何設定、字典或標籤。

## 2. 重現方式

```bash
# 重新執行六組變體，並與已提交的報告比較
npx vitest run test/ctx-eval-352.test.ts

# 改寫報告；改寫後請逐案檢查 diff
npx vitest run test/ctx-eval-352.test.ts -u

# 規則的單元測試、兩條路徑一致性與 persona 順序
npx vitest run test/memory-relevance.test.ts
```

| 路徑 | 內容 |
|---|---|
| `test/ctx-eval/__baseline__/report.json` | #359 基準，本案未修改 |
| `test/ctx-eval/__baseline__/352-relevance.json` | 本案的逐案報告：各變體的排序、命中詞、預算後結果與摘錄交付 |
| `test/ctx-eval/relevance-cases.ts` | 另外增加的 12 案，與固定案例分開統計 |

報告中，某變體與 `original` 完全相同時記為 `same as original`。

macOS 每次讀檔都要啟動 helper 程序，本機執行六組變體約需 4 分 40 秒。

## 3. 固定條件與變體

案例為 #359 fixture v1，K=5，權重 title/tag/path/content = 3/3/3/1，預設預算 8000 bytes。測試會確認這些條件與基準相同，也會確認 `original` 能逐案重現 `report.json`。

| 變體 | 別名 | 門檻 | 罕見專名 | 摘錄上限 |
|---|---|---|---|---|
| `original` | 關 | 關 | 關 | 2048 |
| `aliases` | **開** | 關 | 關 | 2048 |
| `minRelevance` | 關 | **開** | 關 | 2048 |
| `excerpt1024` | 關 | 關 | 關 | **1024** |
| `withoutNames`（#406 的出貨行為） | 開 | 開 | 關 | 2048 |
| `combined`（目前出貨行為） | 開 | 開 | **開** | 2048 |

`aliases`、`minRelevance`、`excerpt1024` 與 `original` 比較，`combined` 與 `withoutNames` 比較，每次都只差一個變因。罕見專名是門檻的例外，門檻關閉時沒有作用，所以不與 `original` 單獨比較。

變體透過內部函式 `setMemoryRetrievalRulesForEval` 切換，只影響評估用的程序。套件進入點不匯出它，公開的 `MemoryRetrievalSettings` 與 `RequestS0` 也沒有對應欄位；呼叫端自行在設定加上 `rules` 時，`contextCandidates` 會拒絕，其他函式會忽略。摘錄上限只接受 1 到 2048 的整數。

`report.json` 目前記錄的是 #346 合併後的結果（18/22）。#346 已經用內建通用詞清單濾掉保證金案例，因此這兩案在本案的 `original` 就是零筆，不算本案的改善。

## 4. 固定 22 案的結果

| 變體 | 通過 | P@5 | R@5 | MRR | 預算後召回 | 無關誤取 |
|---|---|---|---|---|---|---|
| `original` | 18 | 0.941 (n=17) | 0.861 | 0.889 | 0.769 | 1/4 |
| `aliases` | 19 | 0.944 (n=18) | 0.917 | 0.944 | 0.824 | 1/4 |
| `minRelevance` | 19 | 1 (n=16) | 0.861 | 0.889 | 0.769 | 0/4 |
| `excerpt1024` | 18 | 0.941 (n=17) | 0.861 | 0.889 | 0.769 | 1/4 |
| `withoutNames` | 20 | 1 (n=17) | 0.917 | 0.944 | 0.824 | 0/4 |
| `combined` | 20 | 1 (n=17) | 0.917 | 0.944 | 0.824 | 0/4 |

`combined` 與 `withoutNames` 在這 22 案逐案完全相同，測試會擋下任何差異。

R@5、MRR 與預算後召回的 n 都是 18。未授權與過期內容的命中在所有變體都是 0。

只有兩案有變化，其餘 20 案在所有變體的排序與預算後結果都相同：

| 案例 | 原始 | 修改後 | 生效的變因 |
|---|---|---|---|
| `synonym-miss` | 未命中 | `auth-flow.md`，4 分，第一名，預算後保留 | 別名 |
| `no-relevant-memory` | 誤取 `db-migrations.md`（內文 `update`，1 分） | 零筆 | 門檻 |

仍未通過的兩案都不是這些變因能解決的：

| 案例 | 原因 |
|---|---|
| `truncated-read` | 關鍵詞在 64 KB 讀取上限之後 |
| `plain-docs-relevant` | 零設定探索找不到來源，結果標為 `not_explored` |

### 未命中與預算排除

| 標示 | 意思 |
|---|---|
| `not_matched` | 已搜尋，沒有詞命中，或只命中中文通用詞 |
| `low_confidence` | 有命中，但被本案的規則擋下：內文命中太少，或只命中 `backend`、`status` 這類本案新增的通用詞 |
| `budget_excluded` | 已進前五名，被選用內容預算排除 |

例如 `optional-budget-exclusion` 的三筆都進前五名，160 bytes 只放得下一筆，其餘兩筆標為 `budget_excluded`。

## 5. 另外增加的 12 案

| 案例 | 原始 | #406 | 目前 | 說明 |
|---|---|---|---|---|
| `alias-zh-login` | 失敗 | 通過 | 通過 | 「登入」找到 authentication 筆記 |
| `alias-signing-key` | 通過 | 通過 | 通過 | signing key 不會帶出 authentication 筆記 |
| `body-only-two-words` | 通過 | 通過 | 通過 | 只靠內文、命中兩個詞的正例保留 |
| `body-only-one-word` | 通過 | 失敗 | **通過** | 只命中 `Falcon`，由罕見專名例外恢復，分數與原始相同 |
| `body-only-one-word-lowercase` | 通過 | 失敗 | **失敗** | **已知代價**：同一任務寫成小寫 `falcon`，沒有專名訊號 |
| `rare-name-large-corpus` | 失敗 | 失敗 | **通過** | 41 份筆記中只有一份提到 `Falcon`；只命中 `Monday` 的筆記不入選 |
| `common-name-large-corpus` | 失敗 | 通過 | 通過 | 12 份筆記都提到 `Falcon`，這個詞分不出該用哪一份，維持零筆 |
| `sentence-start-word` | 失敗 | 通過 | 通過 | 兩邊的 `Calibrate` 都只因在句首而大寫，維持零筆 |
| `generic-zh-en-deposit` | 失敗 | 通過 | 通過 | 保證金筆記原本靠中英通用詞得 10 分，現為零筆 |
| `semantic-gap` | 失敗 | 失敗 | 失敗 | 「speed up checkout」與「payment latency」沒有共同詞，也不在別名內 |
| `excerpt-conflict-budget` | 通過 | 通過 | 通過 | 見第 6.4 節 |
| `excerpt-late-evidence` | 通過 | 通過 | 通過 | 見第 6.4 節 |

`body-only-one-word` 的 `Falcon` 與 `no-relevant-memory` 的 `update` 都是「長任務只中一個內文詞」，也都只出現在一份筆記，因此單看詞頻無法分辨。#406 把兩者都濾掉。目前改用任務原文的大小寫區分，見第 6.3 節。沒有這個訊號的單詞命中仍會濾掉，並標為 `low_confidence`。

### 補查結果（不計入首查成績）

首查為空時，`resolve({ explain: true })` 會回傳搜尋過的來源與原因（例如 `project:memory`、`no_match`），呼叫端 Agent 可據此換詞再查。這裡的補查詞是人工撰寫的模擬，只證明路徑可用，不代表 Agent 真的會這樣查。

| 案例 | 首查 | 補查詞 | 補查結果 |
|---|---|---|---|
| `body-only-one-word-lowercase` | 0 筆，`no_match` | `falcon` | 找到 `misc.md`，可用 `get` 讀取 |
| `semantic-gap` | 0 筆，`no_match` | `payment latency` | 找到 `latency.md`，可用 `get` 讀取 |

SDK 目前對 `low_confidence` 與 `not_matched` 都回報 `no_match`。兩者的區分只存在於評估報告。

## 6. 規則與依據

### 6.1 別名

一組內建同義詞：`login`、`signin`、`authentication`、`authenticate`、`登入`。有連字號的 `sign-in`、`log-in` 會先合併為 `signin`、`login` 再切詞，只算一個詞，不會另外算到 `sign` 或 `log`。因此 `sign-in fails` 與 `login fails` 的門檻相同，標題同為 `sign-in` 時得 3 分。

- 同一欄位中，別名只在任務原詞沒有命中時計分，而且只計一次。
- `reasons` 列出筆記裡實際出現的詞，例如任務寫 sign-in 時會看到 `title:authentication`。
- 刻意排除有歧義的詞：`auth`（也指授權）、`sign`（也指簽章）、`認證`（也指證照）。
- 沒有連字號的 `log in`、`sign in` 不處理，因為「write the log in JSON」這類句子會誤中。
- 只涵蓋評估案例用到的登入概念，其他同義詞仍會漏掉。

### 6.2 最低相關門檻

條目符合下列任一項才會入選：

1. 標題、標籤或路徑至少命中一個詞。
2. 只靠內文時，至少命中 2 個不同的非通用詞。下列情況命中 1 個即可：
   - 任務本身只有 1 至 2 個非通用詞。
   - 命中的詞是罕見專名（見第 6.3 節）。
   - 筆記很短，命中的詞至少占內文非通用詞的三分之一。`fix`、`update`、`run`、`修復`、`修正`、`執行`、`修改` 是動作，不是主題，不能用來湊這個比例。

兩項都仍須符合 #346 的規則：只命中通用詞不算，標題、標籤或路徑命中也一樣。除了 #346 的清單，`backend` 與 `status` 也視為通用詞，不論任務有沒有中文通用詞，兩者都出自 #352 的真實案例。`api` 只在任務另有通用詞時才算通用詞，所以 `api pagination` 仍可只靠 `api` 命中。

例如「會員頁 backend status API」與「Assess member page backend API status」都不會帶出只寫著 backend status API 的筆記。任務全由通用詞組成時（例如 `backend status API`），代表任務就是在問這些詞，所以照常計分。

代價是：任務有其他主題詞時，標題只寫 `backend` 或 `status` 的筆記不會單靠這些詞入選。

門檻計算的是詞數，不是分數，因此不受 `weights.content` 影響。
短筆記的例外來自 `test/solo-run.test.ts`：任務「change src/Button.tsx to use the rsuite Button」必須帶出內文只有 `rsuite lint rule` 的 persona 筆記，「修復後端 API 測試」必須帶出 `後端 API 測試 task-marker`。兩者都只命中一個非通用詞，但剛好占內文的三分之一。任務記憶與 persona 記憶用同一條規則，沒有另設例外。代價是：三個詞以內的短筆記，只要命中一個非動作詞就會入選，可能帶出無關的短筆記。

**為什麼是 2：**

- 1 就是原行為，擋不住 `update`。
- 先試過「命中任務一半的詞，上限 5 個」，會擋掉既有測試中命中兩個內文專有詞的正例，因此不採用。
- 門檻 2 能通過所有固定案例。「任務只有 1 至 2 個詞」的例外保留了 `stopword-346-retry-control` 與 `camelcase-identifier`，#359 的試算曾在這兩案退步。
- 中文以相鄰兩字切詞，「狀態機」會切成「狀態」與「態機」。通用詞與專有詞在筆記內文中實際相連時一併計入，才能保留 #346 的 `狀態機` 正例。兩者分開出現時不計入，例如「前端說明。端點說明。」不算 `前端點`。

這個值只依據合成案例，尚未用真實 run 校準。很長的任務仍可能湊到兩個普通英文詞而誤取。

### 6.3 罕見專名例外

內文只命中一個詞時，下列條件全部成立才入選。分數、排序與 `reasons` 的算法都不變。

**任務原文把它寫成專名：**

- 同時有大寫與小寫字母，例如 `Falcon`、`GitHub`。全大寫的 `YAML` 不算。
- 出現在句中：前面是詞加空格、逗號或中文。句首、清單項目開頭與「標籤：」之後的大寫不算，這就是 `Falcon` 與 `Update` 的差別。
- 所在的行不是標題式大寫，也就是大小寫混合的詞不多於一般詞。
- 任務沒有用其他寫法寫過同一個詞。
- 不是通用詞、動作詞、登入別名、星期或月份。
- 任務中符合以上條件的專名不超過 3 個。列出許多產品的任務，通常不是針對其中一個。

**它在該來源中罕見，而且寫法一致：**

- 每 20 份筆記最多 1 份提到，至少允許 1 份，最多 3 份。標題、標籤與路徑的提及也計入，已失效的筆記不計。
- 提到它的筆記，內文每一處的寫法都與任務相同。只要有一處小寫，就視為一般詞。
- 掃描沒有被截斷。截斷時無法判斷是否罕見，因此停用例外。

各來源分開計算，所以某個範圍的內容不會影響另一個範圍的結果。計算只使用已授權並讀入的筆記。macOS helper 會一併收到任務中的專名，結果與程序內評分相同。

沒有使用產品名稱清單，也沒有新增設定。3 與 20 只依據合成案例，尚未用真實 run 校準。

已知限制：

- 任務以小寫書寫，或專名只在句首時，仍找不到，例如「Falcon payout reports arrive late」。
- 任務句中刻意大寫的介面名稱（例如「the Settings page」）與專名無法區分。若只有一份筆記提到，而且寫法相同，就會入選。
- 計畫帶有提示（hint），且任務與提示合計超過關鍵字上限時，查詢會改用小寫關鍵字組成，例外不生效。
- 直接呼叫 `rankMemorySnapshot` 而不傳第四個參數 `names` 時，例外不生效。

### 6.4 摘錄長度

獨立 ctx-tool 的 `resolve` 交付的是 handle，摘錄長度不影響它的預算後召回，固定案例因此沒有差異。會受影響的是直接嵌入摘錄的宿主，例如 Lyceum。報告的 `excerptDelivery` 以相同預算模擬這種交付，不含外框 bytes：

| 案例 | 2048 bytes | 1024 bytes |
|---|---|---|
| `excerpt-conflict-budget`（預算 2500） | 只放得下衝突的一方 | 雙方都在 |
| `excerpt-late-evidence`（答案在約 1500 bytes 處） | 看得到答案 | 答案被截掉 |

兩個方向各有一案變差，沒有證據支持改動，所以維持 2048。代價是嵌入摘錄且預算很小時，仍可能只交付衝突的一方。

## 7. 兩條路徑與 persona（AC10）

- 同一批檔案經平台讀取程序與程序內評分，命中、分數與原因相同。
- Lyceum 端的 `context-quality` 案例沒有參與規則設計，結果同樣改善：`synonym-miss` 由未命中變成命中；`no-relevant-memory` 的誤取由 2 筆減為 1 筆，剩下的 `mirror-bathroom.md` 是路徑命中，符合入選條件。
- 測試中的六個 persona 任務，候選順序都與規則關閉時相同。

記憶訊號的**分數**仍可能改變，會有兩種影響：

- 只靠一個內文詞的 persona 記憶不再加分，除非符合短筆記或罕見專名的例外。罕見專名的記憶訊號與規則關閉時相同。`mail-headings` 測試中的分數與順序都和原本相同。
- 別名命中可能讓 persona 越過選擇門檻。測試中的 identity 在「Fix the login and sign-in redirect」由未選中變成選中，順序不變。

此外，計畫提示（hint）只有一個詞，而且只在較長筆記的內文出現時，該筆記不再入選。

## 8. 未驗證的部分

- **真實任務效果：未知。** 本案沒有執行真實任務，狀態記錄在 #274。
- **token 與任務成本：未知。** 本文的 bytes 只用於預算判斷，不能換算成 token 或成本。
- 所有案例都是合成或去識別化的小型樣本，數字不代表真實專案的召回率。
