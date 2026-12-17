import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ALLOWED_DEPENDENCIES,
  TEST_ONLY_EXCEPTIONS,
  checkPackageDependencyDirection,
} from "./checkPackageDependencyDirection.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const names = Object.keys(ALLOWED_DEPENDENCIES);

// A minimal synthetic repo that satisfies the guard, mutated per case so
// each violation class is proven to fail closed on its own.
function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), "mms-dep-guard-"));
  const write = (relativePath, content) => {
    const target = path.join(directory, relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const writeJson = (relativePath, value) => write(relativePath, `${JSON.stringify(value, null, 2)}\n`);

  writeJson("package.json", {
    scripts: {
      build: names.map((name) => `npm run build --workspace @mms/${name}`).join(" && "),
    },
  });
  // Build order in ALLOWED_DEPENDENCIES key order is not topological for
  // every edge, so emit a known-good order instead.
  const buildOrder = [
    "contracts", "research-kernel", "execution-gateway", "experiment-registry",
    "strategy-simulator", "research-runner", "paper-trading",
  ];
  writeJson("package.json", {
    scripts: {
      build: buildOrder.map((name) => `npm run build --workspace @mms/${name}`).join(" && "),
    },
  });
  writeJson("tsconfig.json", {
    files: [],
    references: names.map((name) => ({ path: `./packages/${name}` })),
  });
  write("vitest.config.ts", `const aliases = [${names.map((name) => `"${name}"`).join(", ")}];\n`);

  for (const [name, dependencies] of Object.entries(ALLOWED_DEPENDENCIES)) {
    writeJson(`packages/${name}/package.json`, {
      name: `@mms/${name}`,
      dependencies: Object.fromEntries(dependencies.map((dependency) => [`@mms/${dependency}`, "0.0.0"])),
    });
    writeJson(`packages/${name}/tsconfig.json`, {
      references: dependencies.map((dependency) => ({ path: `../${dependency}` })),
    });
    write(`packages/${name}/src/index.ts`, "export {};\n");
  }
  // The three documented test-only upward imports, at their exact paths.
  for (const [file, edges] of Object.entries(TEST_ONLY_EXCEPTIONS)) {
    write(file, `${edges.map((edge) => `import "@mms/${edge}";`).join("\n")}\n`);
  }
  return {
    directory,
    write,
    writeJson,
    dispose: () => rmSync(directory, { recursive: true, force: true }),
  };
}

test("the real repository satisfies the dependency-direction guard", () => {
  assert.deepEqual(checkPackageDependencyDirection(root), []);
});

test("the synthetic baseline fixture satisfies the guard", () => {
  const repo = fixture();
  try {
    assert.deepEqual(checkPackageDependencyDirection(repo.directory), []);
  } finally {
    repo.dispose();
  }
});

const violations = [
  ["production import against the direction", (repo) =>
    repo.write("packages/contracts/src/up.ts", 'import "@mms/research-kernel";\n')],
  ["new test-only upward import without an exception", (repo) =>
    repo.write("packages/research-kernel/src/new.test.ts", 'import "@mms/paper-trading";\n')],
  ["stale exception after the upward import is removed", (repo) =>
    repo.write(
      "packages/research-kernel/src/twStrategyResearchRunner.test.ts",
      "export {};\n",
    )],
  ["declared dependency outside the allowed graph", (repo) =>
    repo.writeJson("packages/contracts/package.json", {
      name: "@mms/contracts",
      dependencies: { "@mms/research-kernel": "0.0.0" },
    })],
  ["tsconfig references drifting from allowed dependencies", (repo) =>
    repo.writeJson("packages/experiment-registry/tsconfig.json", { references: [] })],
  ["root tsconfig missing a package", (repo) =>
    repo.writeJson("tsconfig.json", {
      files: [],
      references: names.filter((name) => name !== "research-runner")
        .map((name) => ({ path: `./packages/${name}` })),
    })],
  ["build order building a package before its dependency", (repo) =>
    repo.writeJson("package.json", {
      scripts: {
        build: ["research-runner", ...names.filter((name) => name !== "research-runner")]
          .map((name) => `npm run build --workspace @mms/${name}`).join(" && "),
      },
    })],
  ["node: import in a pure package", (repo) =>
    repo.write("packages/strategy-simulator/src/io.ts", 'import { readFileSync } from "node:fs";\n')],
  ["relative import leaving the package", (repo) =>
    repo.write("packages/contracts/src/escape.ts", 'import "../../research-kernel/src/index.js";\n')],
  ["self import through the package name", (repo) =>
    repo.write("packages/contracts/src/self.ts", 'import "@mms/contracts";\n')],
  ["unknown @mms package", (repo) =>
    repo.write("packages/contracts/src/unknown.ts", 'import "@mms/nope";\n')],
  ["package on disk missing from the allowed graph", (repo) =>
    repo.write("packages/extra/src/index.ts", "export {};\n")],
];

for (const [label, mutate] of violations) {
  test(`guard fails closed on: ${label}`, () => {
    const repo = fixture();
    try {
      mutate(repo);
      assert.notEqual(
        checkPackageDependencyDirection(repo.directory).length,
        0,
        `expected a violation for ${label}`,
      );
    } finally {
      repo.dispose();
    }
  });
}

test("paper-trading, the IO layer, may import node: modules", () => {
  const repo = fixture();
  try {
    repo.write("packages/paper-trading/src/io.ts", 'import { readFile } from "node:fs/promises";\n');
    assert.deepEqual(checkPackageDependencyDirection(repo.directory), []);
  } finally {
    repo.dispose();
  }
});
