import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import vitestConfig from "../../../vitest.config.js";

// `npm run verify` runs Vitest (its `include`) and `node --test <globs>`
// (`test:scripts`). A test file neither matches (a .test.tsx, a test/ folder,
// a scripts/ subfolder) never runs while CI stays green.

const root = fileURLToPath(new URL("../../../", import.meta.url));
const scripts = (JSON.parse(readFileSync(`${root}package.json`, "utf8")) as { scripts: Record<string, string> }).scripts;
const skipped = new Set(["node_modules", "dist", ".git", "outputs"]);

const nodeTestGlobs = (scripts["test:scripts"] ?? "")
  .split(/\s+/)
  .filter((token) => !token.startsWith("-") && /[*?]|\.test\./.test(token));
const runnerGlobs = [...(vitestConfig.test?.include ?? []), ...nodeTestGlobs];
const collected = new Set(runnerGlobs.flatMap((pattern) => globSync(pattern, { cwd: root })));

describe("every committed test file is run by npm run verify", () => {
  it("collects the existing tests", () => {
    expect(collected.size).toBeGreaterThan(0);
  });

  it.each([
    "**/*.test.{ts,tsx,mts,cts,js,mjs,cjs}",
    "**/*.spec.{ts,tsx,mts,cts,js,mjs,cjs}",
    "**/test_*.py",
  ])("%s", (naming) => {
    const committed = globSync(naming, {
      cwd: root,
      exclude: (path) => path.split(/[\\/]/).some((part) => skipped.has(part)),
    });
    expect(committed.filter((file) => !collected.has(file)).sort()).toEqual([]);
  });
});
