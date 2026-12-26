import { spawnSync } from "node:child_process";
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { stderr } from "node:process";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_PATH = resolve(
  PROJECT_ROOT,
  "packages/paper-trading/src/forwardEvidenceStatusReport.ts",
);
const REPORT_PATH = resolve(
  PROJECT_ROOT,
  "packages/paper-trading/dist/forwardEvidenceStatusReport.js",
);
const BUILD_REQUIRED_EXIT_CODE = 4;

async function reportIsCurrent() {
  try {
    const [source, report] = await Promise.all([stat(SOURCE_PATH), stat(REPORT_PATH)]);
    return report.mtimeMs >= source.mtimeMs;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

if (!(await reportIsCurrent())) {
  stderr.write("請先執行 npm run build\n");
  process.exitCode = BUILD_REQUIRED_EXIT_CODE;
} else {
  const result = spawnSync(process.execPath, [REPORT_PATH, ...process.argv.slice(2)], {
    cwd: PROJECT_ROOT,
    stdio: "inherit",
  });
  process.exitCode = result.status ?? 1;
}
