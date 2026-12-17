// Dependency-direction guard for the seven @mms packages (M12 audit).
//
// The production graph is a DAG with three leaves (contracts,
// research-kernel, execution-gateway). Nothing enforced it before: the
// Vitest alias map resolves every @mms/* name for every test file, two
// tsconfig reference lists had already drifted from package.json, and
// three test files import "upwards" against the production direction.
// This guard pins the allowed graph in one table and fails closed on
// drift in any of: package.json dependencies, tsconfig references
// (per-package and root), the root build order, the Vitest alias list,
// production imports, test imports, relative imports leaving a package,
// and node: imports in the pure (deterministic, IO-free) packages.
//
// Test-only upward imports are not silently allowed: each is listed in
// TEST_ONLY_EXCEPTIONS with its exact edges, and a stale exception (the
// file no longer imports that edge) also fails, so the list can only
// shrink. scripts/ is the composition root and may import any package.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ALLOWED_DEPENDENCIES = Object.freeze({
  contracts: Object.freeze([]),
  "research-kernel": Object.freeze([]),
  "execution-gateway": Object.freeze([]),
  "experiment-registry": Object.freeze(["contracts", "research-kernel"]),
  "strategy-simulator": Object.freeze(["research-kernel"]),
  "research-runner": Object.freeze(["contracts", "experiment-registry", "research-kernel"]),
  "paper-trading": Object.freeze(["execution-gateway"]),
});

// Production code in these packages must stay deterministic and IO-free:
// no node: imports at all. paper-trading is the IO layer and is exempt.
export const PURE_PACKAGES = Object.freeze([
  "contracts",
  "research-kernel",
  "execution-gateway",
  "experiment-registry",
  "strategy-simulator",
  "research-runner",
]);

// Integration tests that import against the production direction. Each
// entry is the exact set of upward edges that file may use; moving the
// test to the topmost package it imports removes the entry.
export const TEST_ONLY_EXCEPTIONS = Object.freeze({
  "packages/contracts/src/predictionRetrainingResult.test.ts":
    Object.freeze(["research-kernel", "strategy-simulator"]),
  "packages/research-kernel/src/twStrategyResearchRunner.test.ts":
    Object.freeze(["strategy-simulator"]),
  "packages/research-kernel/src/twStrategyTransactionCostSensitivity.test.ts":
    Object.freeze(["strategy-simulator"]),
});

const PACKAGE_NAMES = Object.keys(ALLOWED_DEPENDENCIES);
const SPECIFIER = /(?:from\s+|import\s*\(\s*|vi\.mock\(\s*|import\s+)["']([^"']+)["']/g;

function readJson(root, relativePath) {
  return JSON.parse(readFileSync(path.join(root, relativePath), "utf8"));
}

function sorted(values) {
  return [...values].sort();
}

function sameSet(left, right) {
  const a = sorted(left);
  const b = sorted(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function specifiersOf(source) {
  return [...source.matchAll(SPECIFIER)].map((match) => match[1]);
}

function checkAcyclic(violations) {
  const visiting = new Set();
  const done = new Set();
  const visit = (name, trail) => {
    if (done.has(name)) return;
    if (visiting.has(name)) {
      violations.push(`allowed dependency graph has a cycle: ${[...trail, name].join(" -> ")}`);
      return;
    }
    visiting.add(name);
    for (const dependency of ALLOWED_DEPENDENCIES[name] ?? []) visit(dependency, [...trail, name]);
    visiting.delete(name);
    done.add(name);
  };
  for (const name of PACKAGE_NAMES) visit(name, []);
}

export function checkPackageDependencyDirection(root) {
  const violations = [];
  checkAcyclic(violations);

  const onDisk = sorted(
    readdirSync(path.join(root, "packages"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name),
  );
  if (!sameSet(onDisk, PACKAGE_NAMES)) {
    violations.push(
      `packages/ on disk [${onDisk.join(", ")}] does not match the allowed graph [${sorted(PACKAGE_NAMES).join(", ")}]; add new packages to ALLOWED_DEPENDENCIES deliberately`,
    );
  }

  // Root wiring: build order must be topological, root tsconfig must
  // reference every package, Vitest aliases must cover exactly the graph.
  const rootPackage = readJson(root, "package.json");
  const buildOrder = [...(rootPackage.scripts?.build ?? "").matchAll(/--workspace @mms\/([\w-]+)/g)]
    .map((match) => match[1]);
  if (!sameSet(buildOrder, PACKAGE_NAMES)) {
    violations.push(`root build script workspaces [${buildOrder.join(", ")}] do not cover exactly the seven packages`);
  }
  const buildPosition = new Map(buildOrder.map((name, index) => [name, index]));
  for (const [name, dependencies] of Object.entries(ALLOWED_DEPENDENCIES)) {
    for (const dependency of dependencies) {
      if ((buildPosition.get(dependency) ?? -1) > (buildPosition.get(name) ?? -1)) {
        violations.push(`root build order builds ${name} before its dependency ${dependency}`);
      }
    }
  }
  const rootReferences = (readJson(root, "tsconfig.json").references ?? [])
    .map((reference) => path.basename(reference.path));
  if (!sameSet(rootReferences, PACKAGE_NAMES)) {
    violations.push(
      `root tsconfig references [${sorted(rootReferences).join(", ")}] do not cover exactly the seven packages`,
    );
  }
  const vitestSource = readFileSync(path.join(root, "vitest.config.ts"), "utf8");
  const aliasNames = [...vitestSource.matchAll(/"([\w-]+)"/g)]
    .map((match) => match[1])
    .filter((name) => PACKAGE_NAMES.includes(name));
  if (!sameSet(aliasNames, PACKAGE_NAMES)) {
    violations.push(`vitest alias list [${sorted(aliasNames).join(", ")}] does not cover exactly the seven packages`);
  }

  const exceptionUse = new Map(
    Object.entries(TEST_ONLY_EXCEPTIONS).map(([file, edges]) => [file, new Set(edges)]),
  );

  for (const name of PACKAGE_NAMES) {
    const allowed = ALLOWED_DEPENDENCIES[name];
    const manifest = readJson(root, `packages/${name}/package.json`);
    if (manifest.name !== `@mms/${name}`) {
      violations.push(`packages/${name}/package.json name is "${manifest.name}", expected "@mms/${name}"`);
    }
    const declared = Object.keys(manifest.dependencies ?? {}).map((dependency) =>
      dependency.replace(/^@mms\//, ""));
    if (!sameSet(declared, allowed)) {
      violations.push(
        `packages/${name} declares dependencies [${sorted(declared).join(", ")}], allowed graph says [${sorted(allowed).join(", ")}]`,
      );
    }
    const references = (readJson(root, `packages/${name}/tsconfig.json`).references ?? [])
      .map((reference) => path.basename(reference.path));
    if (!sameSet(references, allowed)) {
      violations.push(
        `packages/${name} tsconfig references [${sorted(references).join(", ")}] do not match its allowed dependencies [${sorted(allowed).join(", ")}]`,
      );
    }

    const sourceDirectory = path.join(root, "packages", name, "src");
    for (const file of readdirSync(sourceDirectory).filter((entry) => entry.endsWith(".ts"))) {
      const relativeFile = `packages/${name}/src/${file}`;
      const isTest = file.endsWith(".test.ts");
      const source = readFileSync(path.join(sourceDirectory, file), "utf8");
      for (const specifier of specifiersOf(source)) {
        if (specifier.startsWith("@mms/")) {
          const target = specifier.slice("@mms/".length).split("/")[0];
          if (target === name) {
            violations.push(`${relativeFile} imports its own package @mms/${name}; use a relative import`);
          } else if (!PACKAGE_NAMES.includes(target)) {
            violations.push(`${relativeFile} imports unknown package ${specifier}`);
          } else if (allowed.includes(target)) {
            // Declared production direction; fine in prod and tests.
          } else if (isTest && exceptionUse.get(relativeFile)?.has(target)) {
            exceptionUse.get(relativeFile).delete(target);
          } else {
            violations.push(
              `${relativeFile} imports @mms/${target}, which is not an allowed ${isTest ? "test" : "production"} dependency of ${name} [${sorted(allowed).join(", ")}]`,
            );
          }
        } else if (specifier.startsWith("node:") && !isTest && PURE_PACKAGES.includes(name)) {
          violations.push(
            `${relativeFile} imports ${specifier}; ${name} is a pure package and production code must stay IO-free`,
          );
        } else if (specifier.startsWith(".") && !isTest) {
          const resolved = path.normalize(path.join("packages", name, "src", specifier));
          if (!resolved.startsWith(`packages/${name}/`)) {
            violations.push(`${relativeFile} relative import "${specifier}" leaves packages/${name}`);
          }
        }
      }
    }
  }

  for (const [file, unused] of exceptionUse) {
    for (const edge of unused) {
      violations.push(
        `stale TEST_ONLY_EXCEPTIONS entry: ${file} no longer imports @mms/${edge}; remove the exception`,
      );
    }
  }

  return violations;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const violations = checkPackageDependencyDirection(root);
  for (const [name, dependencies] of Object.entries(ALLOWED_DEPENDENCIES)) {
    process.stdout.write(`${name} -> ${dependencies.length ? dependencies.join(", ") : "(leaf)"}\n`);
  }
  if (violations.length > 0) {
    for (const violation of violations) process.stderr.write(`VIOLATION: ${violation}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write("package dependency direction: OK\n");
  }
}
