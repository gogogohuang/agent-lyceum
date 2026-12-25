# Context tool（`lyceum-ctx-tool`）

以 `lyceum-ctx-tool` 的唯讀查詢指令或 TypeScript SDK 載入規則、檢查驗證環境及搜尋 Markdown 記憶。`run` 會另啟 Codex，可能寫入專案。詳見[套件 README](../packages/lyceum-ctx-tool/README.md)。

## 安裝與執行

npm 套件名是 `lyceum-ctx-tool`，裝好後的指令名是 `lyceum-ctx`。需要 Node.js 22 以上。

```sh
npx lyceum-ctx-tool@latest inspect
```

用 `npx` 時要寫套件名，不是指令名。`npx lyceum-ctx` 不能用，因為沒有叫這個名字的套件。`@latest` 可避開舊的快取版本。要裝進專案就執行 `npm install -D lyceum-ctx-tool`，之後就能用 `npx lyceum-ctx <指令>`。

## run

請在信任的一般 Git clone 根目錄執行（不支援 linked worktree）。先登入 Codex CLI 0.179.0，確認可使用 `gpt-6.3-astra`。Codex 沿用本機權限。

```sh
npx lyceum-ctx-tool@0.5.0 run "請檢查 api/retry.js 的重試上限"
```

任務中只放一個現存檔案的相對路徑，前後留空白。這個例子會將 `AGENTS.md`、`api/AGENTS.md` 和任務交給 Codex。缺少任一層規則或完整提示超過 32 KiB 時，指令會在啟動前退出（代碼 3）。`run` 不讀取 ctx 設定，也不搜尋記憶。以下自動探索說明適用於查詢指令。

## 零設定

在任何專案根目錄直接執行，不用先設定。工具會掃描目錄（最深 3 層、不跟隨 symlink、略過 `node_modules`、`.git`、`dist`）並自動分類：`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`.cursorrules`、`.github/copilot-instructions.md` 當成規則；名為 `memory`、含 `MEMORY.md`，或有兩份以上帶 YAML frontmatter 的 Markdown 筆記的目錄，當成可搜尋的記憶；再附上本機驗證事實。用 `inspect` 看實際找到什麼。掃描提前停止（2000 個項目或 8 個記憶目錄）時會回報 `discovery_incomplete` 警告；記憶的 id 由路徑產生，例如 `memory-docs-notes`。自動探測對 repo 的信任程度和 `AGENTS.md` 相同，來源不明的 repo 請用設定檔固定來源。只有想改變預設時才需要建立 `.ctx/config.json`；有設定檔、來源旗標，或 SDK 的 `config: false` 時，自動探測會關閉。

## 設定專案

在專案根目錄建立下面三樣東西，只有設定檔是必要的。

```
your-project/
├── AGENTS.md              # 一定要載入的規則
├── memory/                # Markdown 筆記，YAML frontmatter 選用
│   ├── MEMORY.md          # 索引，選用
│   └── retry-jitter.md
└── .ctx/config.json
```

```json
{
  "version": 1,
  "roots": { "repo": "..", "memory": "../memory" },
  "sources": [
    { "id": "project", "kind": "rules", "root": "repo", "file": "AGENTS.md", "required": true },
    { "id": "checks", "kind": "environment", "root": "repo" },
    { "id": "decisions", "kind": "memory", "root": "memory", "scope": "project" }
  ],
  "budget": 8000
}
```

`roots` 的相對路徑從設定檔所在的資料夾算起，這裡是 `.ctx/`，所以 `..` 就是專案根目錄。工具只會在工作目錄，或用 `--cwd` 指定的目錄裡找 `.ctx/config.json`。

來源有三種：

| 種類 | 載入的內容 |
|---|---|
| `rules` | 指定的一個檔案，一律納入。`required: true` 時，即使超過預算也會保留。 |
| `environment` | 某個目錄的本機驗證事實，例如套件結構與 lockfile 狀態。 |
| `memory` | Markdown 筆記，`search` 會排序、`get` 可讀取。 |

## 選最省的查法

| 已知什麼 | 怎麼做 |
|---|---|
| 檔案路徑 | 直接讀檔。這時用工具只會多出文字。 |
| 知道主題，不知道位置 | 先 `search --compact`，再用 `get` 讀需要的那一筆。 |
| 規則和背景都沒有 | 用 `brief`。已經載入的規則加上 `--loaded`。 |

## 查詢指令

下面每個範例前面都要加 `npx lyceum-ctx-tool@latest`，為了簡潔省略不寫。

### inspect

```sh
inspect
```

顯示實際生效的設定、每個來源與它的診斷。第一次用先跑它，確認每個 root 和來源都解析成功。

### brief

```sh
brief --query 'retry jitter' --format markdown --max-bytes 4000
```

產出要交給 agent 的背景。規則完整納入，接著是環境事實。記憶只以 handle 出現，不含內文：

```
### Context — project
    # Rules
    - Run `pnpm test` before claiming done.
### Context — checks
    verification_environment: ".": no local lockfile; ...
### Memory reference (data) — ctx1:decisions:5A3liIx9t35LCsHcWgA4kT:cmV0cnktaml0dGVyLm1k
    {"handle":"ctx1:decisions:...","file":"retry-jitter.md"}
```

加上 `--explain` 可看每一項為什麼被選進來。

如果已經載入某份規則，可以明確告知，輸出就會省略它的正文：

```sh
brief --loaded "AGENTS.md=$SHA256_OF_WHAT_YOU_LOADED"
```

路徑相對於工作目錄，選項可重複。只有路徑屬於已納入的規則來源，而且 SHA-256 與檔案目前的內容相符時，才會省略正文。`omitted` 會列出來源、大小、雜湊與原因 `already_loaded`。沒給雜湊、雜湊不符或前後矛盾時，仍提供完整規則並附上 `loaded_mismatch` 警告；路徑不屬於任何規則來源時則是 `loaded_unmatched`。請用實際載入的內容計算雜湊。呼叫前才對檔案重算，只能證明磁碟上現在的內容。

### search

```sh
search 'retry jitter'
```

最多回傳五筆。每筆有 `handle`、`score`、命中的原因 `reasons` 與 `excerpt` 片段。沒有結果也是有效的結果，exit code 為 0。

查詢有三個以上的詞時，只在內文命中一個詞的筆記不會列出，除非筆記本身只有幾個詞，或該詞是罕見專名。查詢在句中以大寫寫出該詞（例如「調查 Falcon 為什麼延遲」），而且只有少數筆記提到、寫法也相同時，才算罕見專名。找不到預期的筆記時，請改用更短、更具體的詞再查一次。

Agent 可加上 `--compact`，輸出會是一行 JSON，每筆只有 `file`、`score` 與 `handle`，另附診斷：

```
{"matches":[{"file":"retry-jitter.md","score":7,"handle":"ctx1:decisions:..."}],"diagnostics":[]}
```

命中項目、順序、分數、handle 與結束碼都和不加旗標時相同。`file` 相對於所屬來源的 root，所以兩個來源可能都回傳 `notes.md`，請用 handle 區分。`--compact` 不能和 `--format markdown` 併用。在[固定測試案例](evaluations/ctx-tool-389-compact.md)上，輸出的 token 少了 76%。對整個任務的影響未知。

### get

```sh
get 'ctx1:decisions:5A3liIx9t35LCsHcWgA4kT:cmV0cnktaml0dGVyLm1k' --max-bytes 4096
```

讀取 handle 背後目前的檔案，回傳 `content`、`bytes` 與 `truncated`。handle 要從 `search` 或 `brief` 取得，不要自己拼。

### audit

```sh
audit --task '修正重試上限' --task '撰寫版本說明'
```

回報 `lyceum-ctx-tool` 針對一個或多個代表性任務會選出哪些內容，以及已授權來源有哪些問題。不需安裝 Lyceum、不呼叫模型、不寫入任何檔案。`--task` 可重複；`--max-bytes` 與 `brief` 相同，限制選用內容。SDK 寫法是 `audit({ tasks, maxBytes, cwd, config, scopes })`。JSON 即 SDK 結果（schema 版本 1），只有 `durationMs` 不同。`--format markdown` 是同一份報告的另一種呈現。

| 欄位 | 內容 |
|---|---|
| `schemaVersion` | `1` |
| `selectedBy` | `lyceum-ctx-tool`。報告只說明本工具的選擇，不代表原生 agent 已載入。 |
| `tasks[]` | `task`；`direct`（`source`、`kind`、`location`、`bytes`）；`onDemand`（`source`、`file`、`handle`、`bytes`）；`excluded`（`source`、`reason`、`bytes`，可得時附 `file` 或 `handle`）；`budget`（`optionalLimit`、`requiredBytes`、`optionalBytes`、`totalBytes`） |
| `findings[]` | `code`、`certainty`（`confirmed` 或 `needs_review`）、`sources`、`evidence`（`source`、`file`、`startLine`、`endLine`、`snippet`）、`reason`，適用時附 `taskIndex`（在 `tasks` 中的位置）、`path`、`bytes` |
| `diagnostics[]` | 與 `brief` 相同的診斷，另有分析被上限截斷時的 `audit_truncated`，以及已納入的 rules 檔同時屬於被 scope 排除的來源時的 `scope_overlap`。這種檔案與 `brief` 一樣計入 `budget`，但不分析也不列出檔名。若被預算排除，`excluded` 只列出 id，原因為 `scope_overlap`。 |
| `durationMs` | 耗時 |

`location`、`file` 與 `path` 都是相對路徑：以來源的 root 為基準，但 `stale_path` 與 `path_unknown` 的 `path` 是原文寫法。被 scope 排除的來源，或檔案無法安全讀取（例如 symlink）的來源，只列出 id 與原因。

| 代碼 | 確定程度 | 意義 |
|---|---|---|
| `required_rule_missing` | confirmed | 設為必要的來源不存在、無法完整讀取或被 scope 排除 |
| `required_rules_unknown` | needs_review | 沒有設定或探索到任何必要 rules 來源，因此無法得知是否缺少規則 |
| `required_over_budget` | confirmed | 必要內容超過預算（`bytes.limit`、`bytes.required`），仍完整提供 |
| `optional_over_budget` | confirmed | 預算排除了選用項目（`bytes.limit`、`bytes.excluded`） |
| `duplicate_block` | confirmed | 同一段落或清單區塊（忽略空白與項目符號差異）在已納入的 rules 與 memory 中出現多次；少於 40 個字元的區塊忽略 |
| `stale_path` | 連結為 confirmed，其餘為 needs_review | 參照的檔案不存在。連結失效但其他 root 有相同路徑時為 needs_review。行內程式碼中的路徑也可能是範例、執行後才產生的檔案，或相對於 `src/` 等其他目錄，需要人工確認。 |
| `path_unknown` | needs_review | 參照的路徑無法檢查：超出授權 root、經過 symlink、經由目錄折返（`a/../b`）、讀取期間發生變動，或只有 memory 筆記提到且沒有 rules 或 environment root 代表 repository |
| `suspected_conflict` | needs_review | 兩個檔案有相同標題或相同的 `label: value` 標籤，內容卻不同；不判定哪一方正確 |

發現依上表代碼順序排列，再依任務、路徑與位置。路徑參照是指 Markdown 連結目標，或含 `/` 且以副檔名結尾的行內程式碼，並排除 URL、錨點、glob、預留位置、指令與絕對路徑。連結只依所在檔案的目錄判斷；行內程式碼另外會查找已納入的 rules 與 environment 來源 root。兩者都不跟隨 symlink。

audit 偵測不到：

- 只在語意上衝突、沒有相同標題或標籤的內容，這部分交給原生 agent。兩種訊號也可能標出其實不衝突的內容，例如重複的通用標題。
- `inspect` 未列出的來源中的問題：巢狀 rules 檔、使用者層級設定、Skills 與 `MEMORY.md` 索引。已被取代、作廢或隱藏的筆記不分析。
- 連結與行內程式碼以外的路徑、行內程式碼中的單純檔名，以及程式碼區塊內或 `node_modules`、`dist` 底下的內容。
- 原生 agent 實際載入的內容。

上限：100 項發現、每項 20 個位置、每段摘錄 200 bytes、1000 次路徑檢查、memory 筆記共 2 MiB 且每篇 64 KiB，另沿用既有掃描上限。結束代碼沿用下方表格：僅有發現時為 0，缺少任務或任務為空時為 2，必要來源無法完整讀取時為 3。

## 一次典型的使用

```sh
inspect                                          # 1. 確認設定
brief --query 'the task' --format markdown       # 2. 取得背景
search 'keyword'                                 # 3. 需要更深入時再搜
get '<handle>'                                   # 4. 讀完整的一則筆記
```

搭配 agent 使用時，在 prompt 前先跑 `brief`，把輸出貼進去。agent 就會拿到規則和相關筆記的 handle，需要筆記內文時再執行 `get`。

## 不用設定檔

改用旗標直接指定來源：

```sh
brief --root repo=. --rules project=repo:AGENTS.md --environment checks=repo
search --root notes=./memory --memory decisions=notes:project 'retry jitter'
```

`get` 也要帶同樣的旗標。

## 選項

| 選項 | 作用 |
|---|---|
| `--cwd <dir>` | 專案目錄，預設是目前目錄。 |
| `--config <file>` | 設定檔，預設是 `.ctx/config.json`。 |
| `--format markdown` | 輸出 Markdown，預設是 JSON。 |
| `--max-bytes <n>` | 限制選用內容的大小，不限制必要的規則。 |
| `--task <text>` | 僅 `audit`：代表性任務。可重複，至少一個。 |
| `--compact` | 僅限 `search`：每筆只輸出路徑、分數與 handle。 |
| `--loaded <file=sha256>` | 僅限 `brief`：省略已載入的規則，可重複。 |
| `--scope <scope>` | 只納入部分範圍，可重複：`global`、`project`、`task`、`shared-global`、`shared-project`。 |
| `--root`、`--rules`、`--memory`、`--environment` | 在命令列宣告來源。 |

## 結束碼

| 代碼 | 意思 |
|---|---|
| 0 | 完成。搜尋沒結果也是有效的。 |
| 1 | 內部錯誤 |
| 2 | 參數或設定無效 |
| 3 | 必要的內容沒能完整讀取，仍有部分結果可用。 |
| 4 | handle 無法解析或讀取 |

## 應用程式 SDK

直接整合時，[Context Core SDK 契約](../packages/lyceum-ctx-tool/README.md#context-core-sdk-for-application-hosts) 說明兩個套件匯出入口皆提供的 `contextCandidates` 和 `selectDelivery`，涵蓋明確授權的記憶目錄、scope、reference／excerpt 交付方式、必要項目及最終一次選擇的 UTF-8 選用內容預算。宿主應用程式負責提供當下授權及限制 reference 查詢次數。既有 CLI 指令與自動探測維持原本行為。Lyceum 每次喚醒及恢復時依當下角色重新提供授權來源，忽略 repo 自動探索與 `.ctx/config.json`。選取時計入跳脫後的記憶區塊和連接用 LF。已啟用檢索的專案 call 只查該角色的全域記憶。Review 保留固定版本的證據並計入包裝成本，tidy 將完整清單列為必讀。

獨立套件的 pack 檢查會在未安裝 Lyceum 的全新 tarball 安裝環境中編譯並執行 SDK 程式與 CLI 指令。另一項根目錄的 pack 檢查會在未安裝獨立套件的環境中安裝 Lyceum，以模擬的 runtime invoker 驗證套件內實際的 wake retrieval。兩項檢查皆納入既有 CI。從 repo 根目錄執行：

```sh
npm --prefix packages/lyceum-ctx-tool run build
npm --prefix packages/lyceum-ctx-tool run check:pack
npm run build
pnpm --dir web build
npm run check:pack
```

在 macOS 上，獨立審查使用具備所需資料的離線快取，成功安裝獨立套件並執行 SDK。作者已完成根目錄的建置與打包，但缺少相依套件的快取資料，導致安裝受阻。後續獨立審查在 macOS 上使用具備所需資料的私有離線快取，於 `6f79c3a` 通過根目錄 tarball 的實際安裝、已安裝 CLI 的 help 檢查及套件內的 wake fixture。該 wake 使用模擬的 runtime invoker。這項根目錄套件的結果僅適用於該版本。外部 agent runtime 的執行、透過線上 registry 安裝及 Linux 仍未驗證。

## 安全

- 預設設定檔只能授權工作目錄內的存取。要讀目錄外的東西，必須明確傳 `--config`，並先檢查那個檔案裡的 root。
- symlink 會被拒絕，離開所屬 root 的路徑也是。單一檔案上限是 1 MiB。
- 記憶一律標示為資料。工具絕不會執行來源裡出現的指示。
