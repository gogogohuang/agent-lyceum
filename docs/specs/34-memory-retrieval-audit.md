# 34. 記憶相關性檢索：審計與設計（#212 minimum scope）

狀態：設計複審第 1 版，未實作。來源行號以 main@30e53ea 的 `src/` 為準。
技術棧：Node ≥20、TypeScript ESM，lockfile 鎖定 TypeScript 7.0.2、yaml 2.9.1、Zod 4.6.7、Vitest 4.1.12（`package.json:35,59-70`、`pnpm-lock.yaml:9-38`）。新增依賴為零。
依賴：#209（`wake-metrics.jsonl`）與 #211（`src/context-select.ts`、`dispatcher.max_optional_bytes`）已經在 main。#217（`memory_search`）之後會重用本文的檢索函式。

## 0. 結論先講

- 現在一次 wake 只注入每個記憶目錄的 **`MEMORY.md` 索引**（每個目錄最多 4 KB），**從不注入條目檔內容**。條目檔要由 agent 自己去讀（§1.3）。
- 本案新增的東西：依本次處理的信件與初始大 task 原文做關鍵字比對，挑出 Top-K 個**條目檔**，把內容摘錄（每項最多 2 KB）當成 **optional** `ContextItem` 交給 #211 selector。索引區塊維持 required，不被取代。
- 檢索單位是「條目檔」（記憶目錄裡、`MEMORY.md` 以外的 `.md` 檔）。索引行只當作那個檔案的標題來源。
- 權限：可檢索的根目錄就是現在 prompt 已經注入索引的那幾個目錄（`prompt.ts:802`），沒有別的。檢索在 dispatcher 行程裡跑，不受 agent sandbox 管，所以**範圍要由函式自己強制**：先固定授權根目錄，再綁定 traversal 與開啟的 fd，通過驗證才讀內容。
- 預設關閉。沒開時不呼叫檢索，也不新增任何 step，所以 prompt 和 metrics 列跟現在逐位元組相同。開了但沒有命中時 prompt 也不增加內容，**不會退回注入全部記憶**。

## 1. 審計（現況）

### 1.1 儲存位置與層級

| 層 | 路徑來源 | 誰能寫 | 備註 |
|---|---|---|---|
| global | `agents.<n>.memory.global`（project.yaml 優先，否則 team.yaml），`config.ts:222-228` | 該 agent | 跨專案 |
| project | `agents.<n>.memory.project`，`config.ts:230-235` | 該 agent | 跨 task |
| task | `<home>/projects/<p>/task-memory/<run-id>/<agent>`，`paths.ts:68-69,83` | 該 agent | 只屬於這個 run |
| shared（instance ≥ 2） | 角色的 global／project，`ResolvedAgent.sharedMemory`，`config.ts:79`、`instances.ts:276,294-295` | 只有 instance 1 | 對 instance ≥ 2 是唯讀 |
| `_shared`（handoff） | `task-memory/<run-id>/_shared`，`policy.ts:108-116` | 只有 lead | 不是 agent 記憶。整個 run 只把 `_shared/MEMORY.md` 當 handoff notes 注入（`prompt.ts:791-800`） |

`memoryDirs(a)` 依序回傳 global、project、task 中有設定的目錄（`policy.ts:104-106`）。

### 1.2 寫入與讀取的權限邊界

- 寫入：自己的 `memoryDirs` 在 `allowDirs` 裡（`policy.ts:225-226`）。其他 agent 的 `memoryDirs` 都放進 `deny`（`policy.ts:253`）。shared memory 只放在 `readDirs`（`policy.ts:271`）。sandbox 也把每個 agent 的記憶列成受保護路徑（`sandbox-invocation.ts:93`）。
- 讀取：`WritePolicy` 只限制寫入（專案 lesson `protected-tree-and-shared-write-safety`）。agent 能不能讀別人的記憶，取決於 runtime。**prompt 實際授權的範圍**是 `[...sharedMemory, ...memoryDirs(agent)]`，也就是 `prompt.ts:802` 注入索引的那幾個目錄。本設計就以這個集合作為「已授權」的定義。
- records（`shared/common/records`）與 COMMON.md 是專案層的 mandatory context，以 `pushFixed` 注入（`prompt.ts:766-784`），不屬於記憶，也不在檢索範圍內。

### 1.3 現在注入什麼

- user prompt：對 `prompt.ts:802` 列出的每個目錄，`memoryBlock` 只讀 `MEMORY.md`，最多 `MEMORY_INDEX_LIMIT` = 4 KB（`prompt.ts:29-40,87`），包成 `<memory scope dir index>`。每個區塊都是 `required: true, priority: 0` 的 ContextItem，id 是 `memory:<dir>`（`prompt.ts:811-819`）。
- system prompt：`## Memory` 一節只列出目錄路徑和規則（team `prompt.ts:626-646`，solo `prompt.ts:305-317`）。
- `call`：`buildCallUserPrompt` 只注入索引（`prompt.ts:476-484`），不走 selector。
- 條目檔內容**從不注入**。#211 的稽核也把所有記憶索引列成 required（`prompt.ts:744-746`），唯一的 optional 項目是 queued 信件標題（`prompt.ts:862-878`）。

### 1.4 既有 metadata

- 檔案系統：`memory-tidy.ts` 的 `listMemoryFiles` 遞迴列出檔案，帶 `rel`、`bytes`、`mtime`（ISO 字串），並跳過 `.tidy-state.json`（`memory-tidy.ts:47-77`）。tidy 會把檔案搬進 `.archive/<stamp>/`（`ARCHIVE_DIR`，`memory-tidy.ts:18`）。`findMissingPaths` 跳過 `.archive/` 和非 `.md` 檔（`memory-tidy.ts:225-243`）。
- 內容格式：agent-lyceum **沒有定義、也沒有解析**記憶檔的 frontmatter。協定只要求「`MEMORY.md` 每個條目一行，指向一個檔案」（`prompt.ts:638`）。實際檔案常見 Claude Code auto-memory 的 frontmatter（`name`、`description`、`metadata.type`），但那是 runtime 慣例，不是本工具的格式。
- invalidated／superseded：**記憶檔沒有這兩種標記**，`src/` 裡沒有程式判讀。records 有 `status: active|superseded` 和 `supersedes`（`records.ts:21,56`，規則文字在 `prompt.ts:241`），但 records 不是記憶。唯一實際存在的「失效」機制是 tidy 把檔案封存到 `.archive/`。

### 1.5 檢索單位

**一個條目 = 已授權根目錄底下一個 regular `.md` 檔**，排除 `MEMORY.md`、以 `.` 開頭的檔名或目錄（含 `.archive/`、`.tidy-state.json`），以及 symlink。如果 `MEMORY.md` 裡有一行連到該檔（`[text](rel.md)`），那一行就當作該條目的標題來源。只出現在索引、沒有對應檔案的行**不是**條目。

## 2. 設計

### 2.1 檢索模組與授權讀取

`src/memory-retrieval.ts` 負責授權對象、解析、評分與排序。Node 檔案快照放在 `src/memory-retrieval-fs.ts`。純函式 `rankMemorySnapshot(keywords: readonly string[], snapshot: MemorySnapshot, settings: MemoryRetrievalSettings, names?: readonly string[]): Omit<MemoryRetrievalResult, "durationMs">` 由 dispatcher（Linux 或測試注入）與 macOS helper 共用。測試注入快照與單調時鐘。

```ts
export type MemoryScope = "global" | "project" | "task" | "shared-global" | "shared-project";
type MemoryRoot = { scope: MemoryScope; dir: string }; // dispatcher 內部
export interface MemoryRetrievalWeights { title: number; tag: number; path: number; content: number }
export interface MemoryRetrievalSettings { topK: number; weights: MemoryRetrievalWeights }
export const MEMORY_RETRIEVAL_DEFAULTS = { topK: 5, weights: { title: 3, tag: 3, path: 3, content: 1 } };
type MemoryReadSkip = "unsupported" | "unsafe_path" | "identity_changed" | "not_regular" | "io";
type MemorySkip = MemoryReadSkip | "invalid_frontmatter";
export type MemorySkips = Partial<Record<MemorySkip, number>>;
type PinnedMemoryRoot = { dir: string; fd: number; dev: bigint; ino: bigint };
type MemoryRead =
  | { ok: true; buf: Buffer; mtimeMs: number; truncated: boolean }
  | { ok: false; reason: MemoryReadSkip };
type MemorySnapshot = {
  indexes: { scope: MemoryScope; buf: Buffer }[];
  files: { scope: MemoryScope; rel: string; path: string; read: Extract<MemoryRead, { ok: true }> }[];
  scanTruncated: boolean;
  skips: MemorySkips;
};
export interface MemoryRetrievalDeps {
  snapshot?: (roots: readonly MemoryRoot[]) => MemorySnapshot; // 注入僅限信任的程式碼／測試
  now?: () => number; // 預設 performance.now
}
export interface RetrievedMemory {
  id: string; // scope:rel（rel 以 / 分隔）
  scope: MemoryScope;
  rel: string;
  path: string; // 索引顯示用絕對路徑，不作為授權憑據
  score: number;
  reasons: string[]; // field:keyword，依 title, tag, path, content，再依關鍵字出現順序
  mtimeMs: number;
  excerpt: string;
  excerptTruncated: boolean;
}
export interface MemoryRetrievalResult {
  entries: RetrievedMemory[]; // 已排序，取 Top-K，無零分
  candidates: number; // 通過授權與失效過濾、實際評分的條目數
  scanTruncated: boolean;
  skips: MemorySkips;
  durationMs: number;
}
export function retrieveMemory(query: string, agent: ResolvedAgent, settings: MemoryRetrievalSettings,
  deps?: MemoryRetrievalDeps): MemoryRetrievalResult;
```

`retrieveMemory` 先呼叫 `extractKeywords(text)`。無關鍵字直接回空結果，省略 I/O。否則內部呼叫 `memoryRetrievalRoots(agent)`，按 `prompt.ts:802` 順序取 shared global、shared project，再以 `memoryDirs(agent)` 的順序取 global、project、task。只接受 dispatcher 解析後的 `ResolvedAgent`。#217 request 只能交查詢及角色／instance 身分，adapter 必須從當前已授權的 run／project 解析身分後取得該 agent，拒絕未授權身分與 raw roots。I/O 注入點不列入工具 API。

#### 根與 fd 綁定

`pinMemoryRoot(dir): PinnedMemoryRoot | { reason: MemoryReadSkip }`、`listPinnedDirectory(root, components)` 與 `readPinnedMemoryFile(root, components, limit): MemoryRead` 屬於內部檔案層。`components` 只能來自 traversal 或常數 `["MEMORY.md"]`，每段先拒絕空字串、`.`、`..`、分隔符與 NUL。不得由索引連結開檔，索引只用來把既有候選的 rel 對到標題。

1. 先由 dispatcher 對設定的 root 做 `path.resolve(dir)`，用所得的絕對路徑固定 root，從受信任的 OS 根開始，拒絕 root 路徑沿途的 symlink。用 `open` + `O_DIRECTORY`、`fstat({bigint:true})` 取得並持有 root fd，按 dev/ino 去重，只保留第一個。可選檢索遇到 symlink 設定路徑時跳過並計數，既有 required 索引行為維持相容。禁止用 `realpath` 的產物取代已授權設定路徑來取得新 root。
2. Linux 逐段從已開啟的父目錄 fd 開 `/proc/self/fd/<parentFd>/<oneComponent>`，每個 child 都加 `O_NOFOLLOW|O_NONBLOCK`，目錄再加 `O_DIRECTORY`。保留 fd 到其下操作結束，以 `opendirSync("/proc/self/fd/<dirFd>")` 列該 inode。取 leaf 後在讀之前讀取 root 與 leaf 的 proc fd link，拒絕非絕對、已刪除、已改名（相對路徑與預期不符）或跑出 root 的目標。root 的 proc 路徑也須仍等於設定的 root 路徑。缺 proc fd 或必要 flags 時回 `unsupported`。
3. macOS 隔離目錄操作的 cwd：`src/memory-retrieval-darwin.ts` 是一次檢索最多啟動一次的 Node helper，由內部 `runDarwinMemoryRetrieval(roots, keywords, settings)` 用同一個 Node 執行檔 `process.execPath`、安裝包內固定的相鄰編譯產出、`spawnSync`（`shell:false`，無使用者 argv，以空環境執行，避免繼承 `NODE_OPTIONS` 等注入設定，stdin JSON，stderr 不轉錄）。正式發行用相鄰 `dist/memory-retrieval-darwin.js`；已知 source 開發模式用固定相鄰的 `.ts` 與 repo 現有 `tsx` 的信任入口（顯式 `--import` URL，由套件位置解析；不得轉傳 `process.execArgv`），找不到即回 `unsupported`。測試透過注入呼叫 FS 核心；整合再驗證編譯產物。固定 timeout 2 秒、`killSignal:"SIGKILL"`、`maxBuffer: 4 MiB`，無孫行程，timeout、非零退出、格式錯誤或半份 stdout 只回空檢索及固定 `io`。stdin 是內部 `{ roots, keywords, settings }`。helper 使用相同 snapshot／rank 函式，stdout 回一份 JSON：每個 entry 只送 scope、rel、score、mtimeMs、excerpt、excerptTruncated 和 `{ field, keywordIndex }` reasons，加上 scan 結果計數。父端驗證已傳入的 scope、rel 每段、安全整數 count/score、有限 mtime、rel ≤ 4096 UTF-8 bytes、excerpt ≤ 2048 UTF-8 bytes、reasons ≤ 512 且 keyword index 在陣列內、entry 數 ≤ Top-K。從原 root 與 rel 重建 path／id，並把 keyword 索引還原為 reason；失敗丟棄整份。
   - Darwin 必須使用原子拒絕所有 symlink 元件的 `O_NOFOLLOW_ANY = 0x20000000`（macOS SDK `sys/fcntl.h:158`）。`darwinNoFollowAvailable()` 在 helper 開始時以 OS 的 `/var` symlink 作負例：先確認是 symlink，開 `/var/.` 必須得 `ELOOP`，另用 `/` 作可成功以 root flags 開啟的正例。相對 open 再加入 `O_RESOLVE_BENEATH = 0x1000`（同 header :128），在隔離模式也可讀的固定目錄 `/bin` 測試 `.` 可開、`../bin` 必須回 Darwin `ENOTCAPABLE`（若 libuv 無名稱，則 `errno === -107`；SDK `sys/errno.h:265`）。負例在 pathname gate 之前直接測 OS flags。Darwin 的 `O_NOFOLLOW_ANY` 已含 leaf no-follow；加上 `O_NOFOLLOW` 會回 `EINVAL`，不能合用。能力檢查失敗回 `unsupported`，不可降級成一般路徑讀取。
   - 在 helper 內用絕對路徑開 root；`chdir(root.dir)` 後 `stat(".")` 必須與 root fd 同 dev/ino，否則跳過。由固定 root cwd 一次相對開啟候選或目錄，帶 `O_NOFOLLOW_ANY|O_RESOLVE_BENEATH|O_NONBLOCK`，目錄再加 `O_DIRECTORY`。列目錄時先取得 dir fd，再 `chdir(rel || ".")` 並驗證 `stat(".")` 與 dir fd 相同後才 `opendirSync(".")`，所以即使 chdir 時遇到替換，也只會列已開啟的目錄 inode。每次列完、出錯或拒絕都回 root 路徑且重驗 root cwd 的 dev/ino；恢復失敗就停止該 root，不以其他 cwd 繼續。
4. **兩平台的 leaf check order**：開啟（Linux anchored parent 或 Darwin anchored cwd 加原子 no-follow）→ `fstat` 要求普通檔且 `nlink === 1` → 用 `realpathSync.native(root.dir)` 與該結果的 stat 確認 root 仍是原 inode，再用 `realpathSync.native` 得到候選當前正規路徑且 `path.relative(canonicalRoot, candidate)` 非空、非絕對、第一段不是 `..` → 對正規路徑的 `stat({bigint:true})` 必須與 fd 的 dev/ino 相同 → 只對原 fd 讀取，絕不重新以字串路徑開檔。Linux 同時須通過步驟 2 的 fd-link 檢查。檔案時間取該 fd 的 `fstat`。使用固定大小 buffer loop，最多讀 limit bytes，讀滿 limit 即保守標為截斷（避免檔案在 fstat 後成長），`finally` 關閉 fd／Dir。祖先換成外部 symlink 時，Linux 的逐段 no-follow 或 Darwin 的原子 no-follow 拒絕；若在 leaf open 前換回，仍只能開已驗證根之下的普通檔。若先開檔再換回，檢查不會把另一個 inode 認作已開的 fd。後驗比對僅作加強，安全性來自開啟當下的 OS 限制。
5. skip 分類：平台／能力不足 `unsupported`；symlink（含元件 open 的 `ELOOP`）、非法元件、硬連結、越界（含 Darwin `ENOTCAPABLE`）或目錄元件變成非目錄（`ENOTDIR`）為 `unsafe_path`；fd/path 身分差異、已移動或已刪除 `identity_changed`；FIFO／special file `not_regular`；其餘失敗 `io`。僅累計，沒有路徑、errno 字串或拒絕內容。正常被掃描規則排除的 dotfile、非 .md 不算錯。Windows 回 `unsupported`。設定的 root 若不存在（釘住 root 時 ENOENT）不貢獻任何內容，也不計入 skip；symlink 或懸空 symlink 的 root 仍是 `unsafe_path`。

#### 走訪與失效過濾

走訪以 root 順序做 DFS，先為每層收集有界名稱、以 code-unit 排序，再逐項走訪。用目錄 fd 或已綁定的 cwd 讀 dirent。跳過以 `.` 開頭的名稱（含 .archive）、symlink、special file、所有 `MEMORY.md` 條目；根的 `MEMORY.md` 另走同一安全讀取函式取 4 KiB 索引。限制按整次檢索共用：`MAX_SCAN_FILES = 1000` 計候選 .md（含讀取失敗）；`MAX_SCAN_DIRENTS = 4096` 計所有讀出的項目（含隱藏與非 .md）；`MAX_SCAN_DEPTH = 16` 計 root 下的相對目錄深度，root 為 0。達 dirent cap 時整個未完成收集的目錄不使用，停止走訪，避免依賴 readdir 順序；到 file cap 即停止；深度到頂跳過更深目錄，三者都設 `scanTruncated: true`。每檔 `ENTRY_READ_LIMIT = 64 * 1024`，摘錄 `RETRIEVED_ENTRY_LIMIT = 2048`，關鍵字上限 `MAX_KEYWORDS = 128`。

`parseMemoryFrontmatter(buf: Buffer, truncated: boolean): { kind: "plain" | "valid"; body: string; data: Record<string, unknown> } | { kind: "invalid" }` 的檢查順序：

1. 用 UTF-8 檢查開頭（可有 BOM）；以 LF／CRLF 分行。無首行獨立 `---` 就是 plain。若有，必須找到下一個獨立 `---` 的完整行；若最後一行未換行，只在已讀到 EOF 才承認它。達讀取上限仍無確定的結束行就是 invalid。
2. 只解析這段 header。用 `yaml.parseDocument`、`uniqueKeys: true`、`toJS({ maxAliasCount: 0 })`；header 的 UTF-8 解碼失敗、parse errors、warnings、alias 轉換失敗、非 mapping 值均為 invalid（空 header 視為空 mapping）。在效力過濾與評分之前，invalid 一律計 `invalid_frontmatter` 並跳過，路徑／標題不能讓它重新參與評分。
3. `status` 或 `metadata.status` 是 `superseded` 或 `invalidated`，或 `invalidated: true`／`metadata.invalidated: true` 的檔，先排除。其他檔案未帶這些欄位仍有效。再呼叫 `filterSuperseded(entries)`：只以同一個已去重 root（每個 scope 最多一個）的 `supersedes: string[]` 在有效快照內建立有向邊；名稱對應 `id`、`name` 或 basename 去 .md。零個或多個目標、self-reference 皆忽略。找 strongly connected components，丟掉每個循環分量內的邊，保留對外的邊。對剩餘 DAG 做拓撲走訪（可選同時 ready 的節點時按 id）；只有未被排除的來源可排除目標。被排除的來源不再蓋掉後續條目。無需遷移或寫回。

**關鍵字抽取 `extractKeywords`**：
1. 先做 `normalize("NFKC")`，再 `toLowerCase()`（不依 locale）。
2. 切段：連續的 CJK（`\p{Script=Han}`、`Hiragana`、`Katakana`、`Hangul`）視為一段，取**相鄰兩字的 bigram**；長度只有 1 的段丟掉。其餘文字依 `[^\p{L}\p{N}]+` 切開，所以 `-`、`_`、`.`、`/` 都是分隔符；長度少於 3 個 code point 的 token 丟掉。
3. 丟掉固定停用詞：`STOPWORDS` 內的 `about, after, all, also, and, any, are, been, before, being, but, can, could, for, from, had, has, have, into, its, may, more, must, only, other, should, than, that, the, their, them, then, there, these, they, this, those, use, was, were, what, when, where, which, who, will, with, would, you, your`。郵件標題不列入停用詞（#346）：`stripMailHeadings` 只移除郵件的 `REQUIRED_SECTIONS` 標題行，查詢與條目本文都適用。已知郵件類型時依類型移除；否則須在圍欄程式碼之外找到該類型的全部必要標題，才視為郵件。同樣的字詞在郵件正文與一般 Markdown 仍可命中。
4. 依第一次出現的順序去重，最多取 `MAX_KEYWORDS` 個。

camelCase 不拆（`memoryDirs` 會變成 `memorydirs`）。這是已知限制，見 §7。

**欄位**（每個欄位的文字都用同一套正規化與切詞規則切成 token 集合，欄位端不限前 128 詞）：
- `title`：`MEMORY.md` 裡指向此檔的那一行（連結文字加後面的說明），再加上 frontmatter 的 `name`、`description`、`title`。
- `tag`：frontmatter 的 `tags`、`metadata.tags`（字串陣列），以及 `type`、`metadata.type`。
- `path`：`rel`。
- `content`：去掉 frontmatter 的本文（以 `ENTRY_READ_LIMIT` 為上限）。

**評分**：每個唯一關鍵字 k、每個欄位 f，只要 k 在 f 的 token 集合裡，就加 `weights[f]` 一次，並記一條 reason `f:k`。權重為 0 的欄位不記 reason。score 為 0 的條目剔除。只命中內建中文通用詞（前端、後端、實作、確認、契約、狀態、評估，以及與它們同時出現的 `api`）或其跨詞 bigram 的條目也剔除；整個查詢都是通用詞時不套用（#346）。分數本身不變。

**別名與最低相關門檻（#352）**：查詢含內建登入同義詞（`login`、`signin`、`authentication`、`authenticate`、`登入`，以及有連字號的 `sign-in`／`log-in`）時，欄位若沒有任務原詞但有其他同義詞，加該欄位權重一次，reason 記筆記裡實際出現的詞。只靠 `content` 命中的條目需有 2 個不同的非通用詞；查詢只有 1 至 2 個非通用詞，或命中的詞（不含 `fix`、`update`、`修復` 等動作詞）至少占本文非通用詞的三分之一時，需 1 個。命中的詞是罕見專名時也只需 1 個：`distinctNames` 從查詢原文取出句中大小寫混合的詞（排除通用詞、動作詞、別名、星期與月份，超過 3 個則全部不用），並以 `rankMemorySnapshot` 的選填參數 `names` 傳入，macOS helper 的輸入也帶同一欄位；每個來源分開計算，每 20 份有效筆記最多 1 份提到（至少允許 1 份，最多 3 份），且這些筆記的本文寫法都與查詢相同；`scanTruncated` 時不適用。命中 `title`、`tag` 或 `path` 的條目不受此限。通用詞除 #346 的清單外，加上 `backend` 與 `status`，不需中文通用詞同時出現；`api` 在查詢含任一其他通用詞時也算通用詞。通用詞與專有 bigram 在本文中實際相連（狀態機）時才一併計數。`extractKeywords` 不變；`retrievalKeywords` 與欄位切詞會先把 `sign-in`／`log-in` 合併成一個詞。規則不可由使用者設定，`MemoryRetrievalSettings` 沒有對應欄位，依據與已知代價見[評估](../evaluations/ctx-tool-352-relevance.md)。

排序：`score` 由大到小 → `mtimeMs` 由大到小 → `id` 由小到大（code unit，與 `compareContextItemIds` 相同，`context-select.ts:43`）。最後取前 `topK` 個。`durationMs = now() 結束 − now() 開始`。query 抽不出任何關鍵字時，直接回傳空結果，不讀任何檔。

**錯誤**：預期的檔案拒絕、平台與 helper 故障以 skip 回報；個別檔出錯就跳過。整次（含 helper）由 caller 計時；時鐘出錯或差值非有限非負數時 `durationMs` 為 0。未預期例外交給 §2.3 的 builder 邊界；#217 的 adapter 日後要設同類邊界。

### 2.2 設定（opt-in）

`project.yaml`，放在 `dispatcher` 底下，與 `max_optional_bytes` 同一層（`schema.ts:135-139`，鍵在 `:139`）：

```yaml
dispatcher:
  memory_retrieval:
    enabled: true          # 必填；false 等同不寫
    top_k: 5               # 選填，整數 1..50
    weights: { title: 3, tag: 3, path: 3, content: 1 }   # 選填，每個鍵選填，整數 0..100
```

zod（`DispatcherPartial` 加一個鍵；物件本身與 `weights` 都要 `.strict()`）：

```ts
memory_retrieval: z.object({
  enabled: z.boolean(),
  top_k: z.number().int().min(1).max(50).optional(),
  weights: z.object({ title: W, tag: W, path: W, content: W }).strict().optional(), // W = z.number().int().min(0).max(100).optional()
}).strict()
  .refine((v) => !v.weights || Object.values({ ...MEMORY_RETRIEVAL_DEFAULTS.weights, ...v.weights }).some((n) => n > 0),
          { message: "at least one weight must be greater than 0", path: ["weights"] })
  .optional(),
```

`DispatcherSettings` 加上 `memory_retrieval?: { enabled: boolean; top_k?: number; weights?: Partial<MemoryRetrievalWeights> }`。它不放進 `DISPATCHER_DEFAULTS`，跟 `max_optional_bytes` 一樣，在 `config.ts:470-472` 旁補一行 sources，所以 `doctor --resolved` 只在使用者寫了這個鍵時列出。在 `src/schema.ts` 另加純函式 `resolveMemoryRetrieval(d: DispatcherSettings): MemoryRetrievalSettings | null`，沒開（不寫或 `enabled: false`）時回傳 `null`。

- 舊 `project.yaml` 不含這個鍵，照常載入，結果是 `null`。
- 錯誤訊息沿用 zod 加檔名的既有格式，例如 `dispatcher.memory_retrieval.top_k: Number must be less than or equal to 50`。
- **舊 binary 讀到新檔案**：`DispatcherPartial` 是 `.strict()`，所以會報 `Unrecognized key "memory_retrieval"` 並拒絕載入。這和 `max_optional_bytes` 的既有行為相同，README 的相容段落要補上這個鍵（`README.md:86`）。

### 2.3 接進 prompt（`src/prompt.ts`）

- `src/prompt.ts` 定義 `type MemoryQueryWakeKind = "initial-pointer" | "handled-task" | "reply-only" | "other"` 與純函式 `buildMemoryRetrievalQuery(handled: readonly Message[], taskText: string | undefined, kind: MemoryQueryWakeKind): string`。依 current 順序組合每封的 subject + LF + body，信件間用 LF。只有 `initial-pointer` 把唯一 initial mail 的 body 換成完整 taskText，subject 保留。沒有可驗證的完整內容就使用原信。reply-only 只用實際處理的 reply／failure（含同批），成員受派工作及 follow-up 也只用其處理的信。未處理信及通用 `<user_task>` 不併入；成功換成原文時一併移除 preview pointer。
- `src/run-session.ts` 加 `memoryQuerySource(handled: readonly Message[]): { kind: MemoryQueryWakeKind; taskText?: string }`（RunSession 私有方法，以 `opts.task`、`state`、`project`、`runDir` 判斷）。先判 reply-only，再查是否未 reopen 且唯一處理的信為 user → 本 run lead 的 task（無 `reply_to`、thread 等於 id）。比對 dispatcher 產生的 pointer-only envelope：新 run 用 `opts.task`；初始信仍等待處理的 resume 才用固定 `runDir/task.md` 的 `readRegularFileCappedNoFollow`，上限 `TASK_FILE_MAX + 1`（另 1 byte 容許存檔補 LF），拒絕截斷及錯誤。先以初始信固定 notice 首行做廉價 gate，再重用 `taskMessageBody` 重建 subject/body 並精確比對（以 `mailbox.ts:65-67,91` 的 trim 規則比較 body；resume 在保留 LF 與移除一個尾端 LF 的版本中選 byte count 與 preview 皆吻合者）。只使用 dispatcher 已有的 `PreparedTask.content` 或 run copy 的完整本文，從不讀取 mail 指定的路徑。`userTask()` 的 64 KiB prompt 上限（`run-session.ts:849-853`）獨立維持；完整 task 在新 run 可從 `opts.task` 取得，resume 只在上述 gate 後讀到原 task 檔上限。其餘依 `type` 回 `handled-task` 或 `other`。
- `UserPromptBuildOpts` 加 `memoryRetrieval?: { settings: MemoryRetrievalSettings; querySource: () => { kind: MemoryQueryWakeKind; taskText?: string }; deps?: MemoryRetrievalDeps }`。 `UserPromptBuildResult` 加 `retrieval?: MemoryRetrievalResult | { error: "exception" }`；沒開時欄位不存在。builder 在索引迴圈後且 `current` 已切出、`<messages>` 尚未加入時，在同一個 try 內呼叫 `querySource()`、`buildMemoryRetrievalQuery(current, taskText, kind)`、`retrieveMemory(query, agent, settings, deps)` 及私有 `retrievedMemoryItems(entries): { item: ContextItem; lines: AttrLine[] }[]`。最後一項成功才一次提交已建好的 steps；任一步 throw 就捨棄暫存項目並回傳 `{ error: "exception" }`，其餘 prompt 照常。querySource 以同次 wake 的 `unread` closure 傳入，關閉時沒有 retrieval opts，也不做額外讀取。
- 每一項：
  - `id = "memret:" + entry.id`
  - `source: "memory"`
  - `required: false`
  - `priority = entry.score * 100 + (99 - rank)`：rank 從 0 起算，topK ≤ 50，所以分數順序不變，同分時維持檢索的順序（mtime → id）
  - `lines = ["", '<memory_entry scope="…" file="…" score="…" note="optional context retrieved by keyword match; read the file for the rest">', excerpt（被截斷時加一行 `[memory excerpt truncated]`）, "</memory_entry>"]`
  - `content = lines.join("\n")`，不設 `framingBytes`，和 `memory:` 項目同一個慣例（`prompt.ts:806-807`）
  
  屬性值要用 `attr()` 跳脫。不另外包外層標籤，所以全部被排除時也不會留下空殼。
- **不另做預算**：`max_optional_bytes` 為 null 時，Top-K 全部納入；有預算時由 `selectContext`（`context-select.ts:53`）決定。queued 標題的 priority 是 `1000 - qi`，所以 score ≥ 10 的記憶會排在它們前面。這是刻意的，見 §7。
- `run-session.ts:892-900` 的呼叫先取 `resolveMemoryRetrieval(project.dispatcher)`；非 null 才傳 settings 與 `querySource: () => this.memoryQuerySource(unread)`。retry／redo 沿用同一份 `userParts`，所以**每個 wake 只檢索一次**，花的時間算進既有的 `contextBuildMs`。
- 不受影響的路徑：`call`（`buildCallUserPrompt`）、tidy、system prompt。records、COMMON、handoff、`MEMORY.md` 索引仍然是 fixed 或 required，沒有改動。

**關閉時逐位元組相同的論證**：關閉時 `opts.memoryRetrieval` 不存在，所以不呼叫檢索、不 `pushItem`。`steps` 與現在完全相同，`emitUserPromptSteps` 的輸出也就相同，`selection.included`／`excluded`（→ metrics 的 `includedContext`）也相同。metrics 列不加新鍵。**開啟但沒命中**：一樣沒有任何 `pushItem`，所以 prompt 和關閉時逐位元組相同。metrics 有容量才多出 `memoryRetrieval` 物件，正常無命中時 `retrieved: []`。

### 2.4 可觀測性（`wake-metrics.jsonl`）

在 `src/wake-metrics.ts` 定義：

```ts
export type WakeMemoryRetrievalMetric =
  | { error: "exception" }
  | {
      durationMs: number;
      candidates: number;
      scanTruncated?: true;
      telemetryTruncated?: true;
      skips?: MemorySkips;
      retrieved: { id: string; score: number; reasons: string[] }[]; // Top-K 之後，依檢索順序
    };
// WakeMetricRow 增加 memoryRetrieval?: WakeMemoryRetrievalMetric
export const MEMORY_RETRIEVAL_METRICS_MAX_BYTES = 16 * 1024;
```

1. `run-session.ts` 在 `emitWakeMetricBestEffort({ build })` 內先組現有的 base row。檢索 refs 以 `memret:` 前綴辨識，單獨傳給 `attachMemoryRetrievalMetric(base, retrieval, { included, excluded }, failures): WakeMetricRow`。base 仍有原本所有欄位與非檢索 refs，且保留實際 prompt bytes／timing。關閉時直接走原組裝；builder 的 typed error 走輕量 `{ error: "exception" }`。
2. 以 `Buffer.byteLength(JSON.stringify(row), "utf8")` 量 line body（扣除 append 的 LF）。實際 base 大小為 B；舊 code 的 refs 無整列固定上限，對原已可讀的列，base 最大為 reader 的 `WAKE_METRICS_MAX_LINE_BYTES = 65_536`（`wake-metrics-read.ts:17,284-286,402-422`）。增量預算為 `min(16_384, 65_536 - B)`。增量計 JSON key、轉義、逗號、陣列，以及重複 id（`retrieved` 與 `includedContext/excludedContext`）的實際序列化成本。共享 65,536 常數由 writer 匯出，reader 轉匯出舊名稱，避免 writer 引入 reader。
3. 每項最多 16 條 reasons，每條 `cutUtf8` 到 64 bytes；丟掉不符合既有 1..1024 code-unit ref id 上限的 retrieval id（包括 `memret:` 前綴），兩處一起丟。任何削減先設 `telemetryTruncated: true`，每次重算行長。尚超額時，先依最低排名到最高排名清空 reasons（只要符合就停）；仍超額才由最低名次逐項移除整組 id/score 與對應 ref，直到符合。id 不以切短方式改寫。無法容納最小 summary／error 時回原 base，記既有 collector 固定標籤 `memory_retrieval_budget`（沒有路徑）；原就超限的 base 也同樣保留，不承諾補救既有大列。建構 extension 若 throw，保留 base、記固定 `memory_retrieval_metrics`。兩標籤沿用既有 best-effort logger，失敗不阻斷 wake。
4. `parseWakeMemoryRetrievalMetric(v: unknown)` 加在 `wake-metrics-read.ts` 的 attempt row 解析。延續 #211 選填欄位慣例，欄位缺席是舊列；有欄位時驗證 error union 或完整 success shape、duration 同現有 reader、有限非負安全整數計數、固定 skip keys、true-only flags、最多 50 refs、id 長度、正整數 score（上限 51,200）和 reasons 上限。格式錯誤丟整列。舊 binary reader 忽略新欄位，原 reader 的行長限制也守住。被 skip 的檔案只計類型；輸出只含已授權相對 id、分數和查詢端關鍵字，省略摘錄、絕對路徑及 frontmatter。

`state.json`、`WakeRecord`、`status --json` 與現有 run log 格式不變。診斷落在 sidecar 和既有 `metrics_error`，`eval wakes` 不新增彙總欄位。

## 3. Slices

每個 commit 跑 `npm run typecheck` 加上該 slice 的 vitest 檔。完整 `npm test`、lint、`check:docs` 只在最後整合時跑。分支：`feat/212-memory-retrieval`，不 push。

**Slice A：檢索及授權 I/O（node-engineer → cli-reviewer，權限過濾須審查）**

- 可動 `src/memory-retrieval.ts`、`src/memory-retrieval-fs.ts`、`src/memory-retrieval-darwin.ts`、`test/memory-retrieval.test.ts`、`test/memory-retrieval-fs.test.ts`（皆新增）；其餘不動。本 slice 可獨立合併，尚無 dispatcher 呼叫。
- 驗收：固定 snapshot 與 `now`（無亂數、mtime 顯式設定），測排序、同快照、權重與每欄最多一次、零分、Top-K、空關鍵字不做 I/O、dotfile/索引排除、invalidated，以及 `excludes entries named in supersedes`、`ignores self and cycle edges but applies external supersedes edges`、`skips truncated and malformed frontmatter that would score by path`（`quartzsync.md` 兩個 fixtures，未閉合的有效失效欄位在 64 KiB 內，但 closing 在 cap 後；另一份 YAML 不合法）。另測 `stops at MAX_SCAN_FILES and marks truncated`、`bounds directory entries and depth even without markdown files`。
- 真實暫存 FS 測 `retrieval-never-reads-outside-roots`、`does not hang on a FIFO`、`skips an ancestor swapped between validation and open, including swap back`（在 read helper 內部注入同步 hook，先換祖先為 symlink，再分測留在原地、open 返回後立刻復原、open 前復原；讀取 spy 只允許最後一種安全 fd，並另給 post-open 異 inode 模擬確保拒絕）、`fails closed when descriptor anchoring is unavailable`；加入正例，平台探查的 false positive 與全部 skip 都使測試失敗。用 scratch root、可控 FS hooks 與 spawn seam，禁止讀取真實設定或呼叫 runtime。Darwin 真實 fixture 直接進 helper 的 FS 核心或用有界 Node 子程序；Linux 要用真實 proc fd。qa 整合時以 `npm run build` 的實際產物加 scratch config 驗證 macOS helper，測 fixed timeout／partial stdout／異常 exit 的安全降級。

```
npx vitest run test/memory-retrieval.test.ts test/memory-retrieval-fs.test.ts
```

**Slice B：設定、prompt 接線、metrics（node-engineer → cli-reviewer；schema／config 進人工審查）**

- 可動 `src/schema.ts`、`src/config.ts`（sources）、`src/prompt.ts`、`src/run-session.ts`（`memoryQuerySource` 與原 prompt／attempt row 邊界）、`src/wake-metrics.ts`、`src/wake-metrics-read.ts`、`test/memory-retrieval-prompt.test.ts`（新）、`test/context-budget.test.ts`、`test/wake-metrics-read.test.ts`。不得改 `src/status.ts`、`src/context-select.ts`、`src/memory-tidy.ts`、`src/policy.ts`、adapters、mail schema 或 state schema。
- 驗收：`old project.yaml without memory_retrieval loads unchanged`、`rejects top_k out of range and all-zero weights with the key path`、`off: prompt byte-identical with key absent and enabled false`（原 golden 與原 attempt row）、`on with no match: prompt byte-identical to off and no fallback`、`on: retrieved entries become optional memory items after the index blocks`、`budget excludes retrieved items via selector only`、`never offers another agent's memory or shared _shared/records`、`retrieval exception leaves the wake running and records error`。用 fake runtime／attempt collector 與注入的 snapshot/clock；另讓 query source 與 item 建構各自 throw，斷言沒有半批 steps。
- 查詢 fixture 名稱 `retrieves quartzsync after the preview of a 16672-byte initial task`：透過 `prepareTask`／`taskMessageBody` 建立恰好 16,672 bytes 的 task file，唯一能匹配的 `quartzsync` 放在第十行之後，用重複停用詞和 ASCII 空白補足位元組，避免先吃滿 128 個 unique tokens；比對真實 mail preview 未含詞、初始 wake 的 Top-K／prompt 含命中。覆蓋將同一封初始信留給 resume，及 `resumed initial pointer can match beyond the userTask prompt cap`（詞在 offset >64 KiB）。`reply-only wake queries handled replies without original task text` 要加有詞的原 task 與未處理信；兩者不命中。
- Metrics fixture 名稱 `max-settings long-path retrieval row parses with the real wake metrics reader`：50 條、約 480 bytes 的相對路徑（含需要 JSON escape／非 ASCII 的字元）、每項有 16 條可達 64 bytes 的 reasons、出現在 selector refs，使用真實 writer／`readWakeMetricsFile` 的預設 line cap。斷言先移除 reasons、保留能容納的最高排名 id/score、兩份 refs 一致、`telemetryTruncated: true`、base timing／attribution／原 #211 refs 原值保留、`overLongLines === 0`。另以貼近 65,536 bytes 的 base 測有空間放 marker 與完全放不下的兩種邊界，及 `reader accepts legacy rows and rejects malformed memoryRetrieval`、`metrics carry authorized ids and no excerpts or refused paths`。

```
npx vitest run test/memory-retrieval-prompt.test.ts test/context-budget.test.ts test/wake-metrics-read.test.ts test/prompt-golden.test.ts
```

**Slice C：文件（docs-writer → docs-reviewer）**
- 可以動：`docs/commands.md`、`docs/commands.zh-TW.md`：在 §313 的 #211 段落之後加一段「Memory retrieval (#212)」，說明設定鍵、預設值、scope、失效及掃描上限、symlink／平台能力不足會跳過、零命中、pointer／reply 規則。補 sidecar 欄位和 truncation 診斷，描述 `eval wakes` 相容即可。`README.md`／`README.zh-TW.md`：只在相容段落（`README.md:86` 與其中文對應段）補上 `dispatcher.memory_retrieval`。
- 驗證：
```
npm run check:docs
```

整合（qa）：`npm run typecheck && npm run lint && npm test && npm run check:docs`。

## 4. Dimension coverage

1. **相容與格式**：舊 project.yaml／team.yaml、run／state.json 保持原格式，不遷移。舊 binary 遇新 project 設定鍵拒絕載入，移除鍵可回退；舊 reader 忽略 sidecar 新欄位。CLI、`status --json` 保持相同。
2. **檔案與行程安全**：本功能無寫入。OS 在 fd open 強制祖先路徑驗證，應用再驗證 fd 身分、root、檔案類型；比對在讀任何 payload 前完成。Darwin helper 單次、有界、無 shell，binary／script 由 dispatcher 選定；runtime 工具規則、guard 和 prompt 不充當該檢索的授權控管。
3. **並發與復原**：獨立唯讀快照、不另持鎖或存 checkpoint；祖先換位拒絕，半寫 header 拒絕。下一個 wake 或 resume 重新計算。既有 Ctrl-C、timeout、mail claim 及 odd exit 契約保持；在 Darwin 同步查詢中的 Ctrl-C 最多待該 helper 停止後回到既有 dispatcher 檢查。helper timeout／非零／半輸出隔離。JSONL 沿用既有 append／torn tail 策略。
4. **平台與可維運**：macOS 用 kernel flags 與隔離 cwd，Linux 用 proc fd；Windows 或缺能力回固定 skip。最多 4096 dirents、深度 16、1000 × 64 KiB 加最多五份索引；Darwin 額外一次有界程序。Claude Code、Codex、Cursor 共用 prompt call site，無 adapter 差異。缺權限或能力在 sidecar 有分類，doctor 透過 resolved config 指出設定來源。無新增依賴。
5. **可測試與可維護**：以純評分、注入的 FS／時鐘及實際暫存 fixture 分工；重用 `cutUtf8`、`compareContextItemIds` 同等排序、`taskMessageBody` 及 `REQUIRED_SECTIONS`。fake runtime 端到端，無真實 home。
6. **可觀測與可診斷**：sidecar 報 retained IDs、score、查詢端原因、時間、掃描／序列化削減及 skip 計數。原有 status、state、mail、violations 契約沿用；本功能不寫入 violations 或 mail。既有 metrics_error 承載固定量測失敗碼。
7. **隱私**：拒絕項只留類別／總數，診斷欄位不含候選內容或絕對路徑。項目保留範圍內的相對 id 供歸因。

## 5. 決策與替代方案

- lead 已定：專案層級設定、預設關閉、`top_k: 5`、每項摘錄 2 KiB；`call` 及 `eval wakes` 彙總排除。拒絕 agent override、額外 context budget 或調整 CLI，保持合併及遷移成本最小。
- lead 已定：查詢僅處理的信，初始 pointer-only 例外改用原 task；reply-only 不帶原 task。拒絕將原 task 重複附給所有回覆，避免同一原文主導每次評分。
- 保留 required 索引，按條目檔做 optional 檢索；拒絕直接用短索引行作條目並取代原索引，會影響未開啟時的相容性及評分。
- 拒絕任意 roots、path precheck 後直接讀及只做 post-open realpath+stat。前兩者沒有約束 open，第三種的 realpath 與 stat 仍可分兩次換入祖先；原子開啟／fd traversal 才是授權依據。拒絕在 dispatcher 改行程 cwd 或引入 native addon，以免干擾平行工作或新增平台編譯依賴。
- 拒絕模糊子字串與 CJK 逐字比對，減少高頻誤命中。拒絕存記憶內容或雜湊入 metrics，避免外洩與無意義的診斷欄位。
- 保留 `top_k` 最大 50，使用 writer budget；降低 top_k 也無法保證任意 base row 有空間。拒絕提高 reader 上限，舊 binary 仍可能整列丟棄。

## 6. 開放問題

無待決設計選項。qa 在複審後負責驗證 macOS 發行包和 Linux fd traversal；未取到證據時維持 fail-closed 契約，交由 lead 判斷是否接受平台驗證缺口。

## 7. Risks

- scope 定義沿用現有 prompt 授權，包含 shared base 和自己的 global/project/task。拒絕擴到 COMMON、records、handoff 或其他 agent。既有 required 索引保留原流程，本案的硬化僅覆蓋新選擇性掃描（含用於評分的索引）；拒絕順手改 legacy prompt，以保住 opt-out 相容。
- 安全設計假設 dispatcher 安裝物、設定來源與 OS mount namespace 受信任。設定路徑有 symlink（含使用 `/tmp`、`/var` 等別名）或條目有多重 hard link 時寧可 skip，拒絕 canonicalize 後把目標另當授權根。macOS 會多一個最多 2 秒的 helper，異常則此次無 optional memory。拒絕共享／長駐 helper 與 dispatcher cwd 修改；Linux proc fd、最低 macOS 能力及編譯產物仍需整合驗證。
- 走訪設 4096 dirents、16 層、1000 個候選、64 KiB／檔，可能在大目錄看不到部分命中。拒絕無界讀取或依 readdir 原順序任取前綴；skip 與 `scanTruncated` 說明影響。無鎖，普通本文可能恰讀到舊版或部分寫入；拒絕用新鎖阻塞 wake。未解明的 header 永遠跳過，拒絕當無 metadata 繼續評分。
- 初始 resume 以固定 run copy 重建 envelope，正規化只依現有序列規則。檔案缺失或不符就僅用處理的原信，拒絕採用 mail 內路徑或將 preview 推論為原文。
- camelCase 不拆，單 CJK 字也不列入；可能漏掉變體，拒絕在本案新增特殊詞典。supersedes 的模糊名稱／self／循環內邊忽略，避免用任意排序誤淘汰。
- 排分高的記憶可擠下 queued 標題（score ≥ 10），但 handled mail 仍照原有規則顯示。拒絕建立獨立預算或修改 selector。
- 16 KiB serial 增量預算會少記 reasons 或部分檢索 refs，或者留原 base 加固定診斷。拒絕刪除原 attribution 或擴大行上限。功能預設關閉，未經驗證的 runtime／平台效能不可當作完成證據。
