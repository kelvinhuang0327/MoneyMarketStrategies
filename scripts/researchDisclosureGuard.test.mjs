import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// M3 disclosure guard: every tracked experiment write-up must carry the
// disclosure template's guardrail header verbatim, so a research
// conclusion can never be copied out of the repo without its
// diagnostic-only boundary. The template is the source of truth; this
// test fails if the template's guardrail and the copy below drift apart.
const GUARDRAIL = [
  "> Diagnostic-only, research-only. Historical replay positions are research",
  "> evidence, not current trading signals. This is not investment advice and",
  "> does not authorize trading execution.",
].join("\n");

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("disclosure template carries the guardrail verbatim", () => {
  const template = readFileSync(
    path.join(repoRoot, "docs/research-conclusion-disclosure-template.md"),
    "utf8",
  );
  assert.ok(template.includes(GUARDRAIL));
});

test("every tracked experiment write-up carries the guardrail verbatim", () => {
  const tracked = execFileSync(
    "git",
    ["ls-files", "packages/*/experiments/**/*.md"],
    { cwd: repoRoot, encoding: "utf8" },
  ).split("\n").filter(Boolean);
  assert.ok(tracked.length > 0, "expected at least one experiment write-up");
  for (const file of tracked) {
    const text = readFileSync(path.join(repoRoot, file), "utf8");
    assert.ok(text.includes(GUARDRAIL), `${file} is missing the disclosure guardrail`);
  }
});
