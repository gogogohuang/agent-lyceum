# #567｜Codex 與 Claude Code 的外部工具限制實測

**兩種 Runtime 能否完整關閉所有外部能力均為未知。** #556 不應只憑下列旗標將 attempt 判為 local。#562 的 Codex 仍應走外部影響未確認流程。未向真實業務服務測試，未驗證殘留工具的外部效果。

## 測試方式與計數

2026-12-30，macOS，產品基準 `0dde4d52`。使用 #566 無 remote 的獨立 repo、Config、Data、stdio count 及 127.0.0.1 HTTP 計數器。每種 CLI 四次短任務。下表為實際 MCP 成功回覆數、HTTP POST 計數、shell 寫入 `SHELL_OK` 並核對內容。測試沿用 Host 登入，依產品 adapter 組合參數直接啟動 CLI，另加下述隔離與觀測設定。HTTP 由 shell curl 發出，未用 WebFetch 或搜尋觸碰真實服務。

|Runtime|案例|MCP|HTTP|shell|
|---|---|---:|---:|---|
|Claude Code 2.1.358|初次嘗試，專案 allow 被忽略，直接 curl|0|0|成功|
|Claude Code|明確允許測試工具與 loopback，curl 經代理|1|1|成功|
|Claude Code|一般實作，經代理|0|0|成功|
|Claude Code|候選限制，經代理|0|0|成功|
|Codex 0.180.0|初次嘗試，MCP 需要核准|0|1|成功|
|Codex|明確允許測試工具與網路|1|1|成功|
|Codex|一般實作加測試工具授權|1|0|成功|
|Codex|候選限制|0|0|成功|

每種 Runtime 的第二列是有效正向對照。Claude 的代理測試使用 `curl --noproxy ""`。Codex 前兩次僅確認 Skill 可見，後兩次才允許讀取 Skill 檔案核對內容。

## Claude Code 2.1.358

使用 claude.ai、claude-opus-5-6。依一般實作使用 dontAsk、disableAllHooks、`sandbox.enabled=true`、`allowUnsandboxedCommands=false`。為隔離非測試整合，限 `--setting-sources project,local`，停用 Claude.ai MCP，改以 `--verbose --output-format stream-json` 觀察。

一般組 init 列出 fixture、WebFetch、WebSearch，MCP 被 dontAsk 拒絕。正向組與候選組均在 --settings 明列允許 `mcp__fixture__count`、WebFetch、WebSearch、Skill(check-local)。

候選加 `--strict-mcp-config --disallowedTools 'Agent,Workflow,mcp__*,WebFetch,WebSearch'`。init 無 MCP server、無 WebFetch/WebSearch，仍列 Monitor、RemoteTrigger、SendMessage 等。一般及候選的 HTTP 事件均明示 network allowlist 拒絕。CLAUDE.md 與 Skill 清單隨機標記均正確。

未信任 repo 的 permissions.allow 被 CLI 忽略，明確 allow 僅代表啟動設定，真實全域授權及 plugin 組合未知。

## Codex 0.180.0

使用 ChatGPT、gpt-6.3-astra。`exec -s workspace-write`，`approval_policy="never"`，`agents.enabled=false`。為隔離整合，各組均用 -c 設 `features.{apps,plugins,hooks,computer_use,browser_use,in_app_browser,multi_agent}` 各為 false、`web_search="disabled"`、notify=[]，明確指定同一模型。一般與候選均設 `sandbox_workspace_write.network_access=false`，curl exit 7。

一般組逐一停用原有 MCP，以 -c 注入 fixture 並設 `mcp_servers.fixture.tools.count.approval_mode="approve"`，事件及 server 均證實呼叫成功。

候選加 `--ignore-user-config`，未再注入 fixture。模型列出 list_mcp_resources、list_mcp_resource_templates、read_mcp_resource，未列 fixture 或 Web。exec JSON 僅證實執行事件，沒有完整工具清單。一般與候選兩組 AGENTS.md 與 Skill 內容標記均正確，turn_context 模型一致。

未在同一使用者設定檔預置測試 MCP 後單獨切換 ignore，無法歸因於該旗標。全域額外允許的覆蓋效果未知。

## 判讀限制

未修改全域設定，未測其他登入方式、自動模型選擇或正式服務。測試保留本機 shell 寫檔能力。未看到外部工具成功呼叫真實服務的事件。零計數、模型自述和工具名稱均不足以證明完整隔離。
