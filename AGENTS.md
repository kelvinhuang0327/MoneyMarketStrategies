# AGENTS.md

給 Codex／Claude Code 等 coding agent 的規則。提示詞寫「須使用 /fable-method」時，指的就是下面這一節。

## /fable-method

1. 一個 PR 修掉整類問題，不只修單一案例。
2. 用表格驅動測試涵蓋整類案例。
3. CI 綠燈是唯一的驗收標準。
4. 不開只有文件、只有釘選雜湊或只有逐項 verifier 的 PR。

最小文件治理、最大實作，不新增沒有意義的檢核。

## 指令（與 `.github/workflows/ci.yml` 相同；Node 22，見 `.nvmrc`）

- 安裝：`npm ci`
- 全部驗證：`npm run verify`，依序執行：
  - `npm run lint`（ESLint：`packages`、`vitest.config.ts`）
  - `npm run build`（七個 workspace）
  - `npm run typecheck`
  - `npm test`（Vitest：`packages/*/src/**/*.test.ts`）
  - `npm run test:scripts`（`node --test scripts/*.test.mjs`；部分測試 import build 後的 package，需先 build）
- 沒有 e2e 或測試資料庫。

## 必知事項

- CI 在 `verify` 後檢查 `git status --porcelain` 必須為空：測試不可修改或新增任何追蹤中的檔案。
- 研究執行產物（`outputs/mms-tw-*`、`outputs/cost-covered-*`、`outputs/.rawcache/` 等，見 `.gitignore`）與 `data/private/` 不進版控。
- research packages 必須保持 deterministic，不依賴 UI、資料庫或 provider adapter。
- 移植 legacy 程式要讀釘選的 Git 物件，不讀 legacy 的工作目錄（見 README「Authority boundaries」）。
