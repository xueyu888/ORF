#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runFeedbackModuleBoundaryChecks } from "./check-feedback-module-boundaries.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceExtensions = new Set([".cjs", ".cts", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);
const ignoredDirectories = new Set([
  ".artifacts",
  ".git",
  ".orf",
  "android",
  "dist",
  "ios",
  "node_modules",
  "public",
]);

const baseline = await readJson(path.join(rootDir, "scripts", "module-boundary-baseline.json"));
const allowedLegacyServerToSrc = new Set(
  (baseline.legacyServerToSrcImports ?? []).map((entry) => importPairKey(entry.file, entry.specifier)),
);
const seenLegacyServerToSrc = new Set();

const errors = [];

const feedbackErrors = await runFeedbackModuleBoundaryChecks();
errors.push(...feedbackErrors);

const workspacePackages = await discoverWorkspacePackages();
await checkWorkspaceExportsAndTsconfigPaths(workspacePackages);
await scanRepoBoundaries(workspacePackages);

for (const key of allowedLegacyServerToSrc) {
  if (!seenLegacyServerToSrc.has(key)) {
    errors.push(`legacy server->src baseline entry is stale and should be removed from scripts/module-boundary-baseline.json: ${key}`);
  }
}

if (errors.length > 0) {
  console.error("Module boundary check failed:");
  for (const error of errors) {
    console.error(`- ${error}`);
  }
  process.exit(1);
}

console.log(
  `Module boundary check passed (${workspacePackages.length} workspace packages verified, ${seenLegacyServerToSrc.size} pending baseline server->src exemptions).`,
);

async function discoverWorkspacePackages() {
  const discovered = [];
  for (const group of ["packages", "modules"]) {
    const groupDir = path.join(rootDir, group);
    if (!(await pathExists(groupDir))) continue;
    for (const entry of await fs.readdir(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const packageDir = path.join(groupDir, entry.name);
      const manifestPath = path.join(packageDir, "package.json");
      if (!(await pathExists(manifestPath))) continue;
      const manifest = await readJson(manifestPath);
      if (!manifest.name || !manifest.exports || typeof manifest.exports !== "object") {
        errors.push(`${slash(path.relative(rootDir, manifestPath))} must declare both "name" and "exports".`);
        continue;
      }
      discovered.push({
        exports: manifest.exports,
        group,
        name: manifest.name,
        relativeDir: slash(path.relative(rootDir, packageDir)),
      });
    }
  }
  return discovered.sort((left, right) => left.relativeDir.localeCompare(right.relativeDir));
}

async function checkWorkspaceExportsAndTsconfigPaths(packages) {
  const tsconfig = await readJson(path.join(rootDir, "tsconfig.json"));
  const paths = tsconfig.compilerOptions?.paths ?? {};

  for (const pkg of packages) {
    for (const [subpath, target] of Object.entries(pkg.exports)) {
      if (typeof target !== "string") {
        errors.push(`${pkg.relativeDir}/package.json export ${subpath} must map to a string source path.`);
        continue;
      }
      const resolvedTarget = path.resolve(rootDir, pkg.relativeDir, target);
      if (!(await pathExists(resolvedTarget))) {
        errors.push(`${pkg.relativeDir}/package.json export ${subpath} points to missing file ${target}.`);
      }

      const alias = subpath === "." ? pkg.name : `${pkg.name}/${subpath.replace(/^\.\//, "")}`;
      const expectedTarget = slash(path.relative(rootDir, resolvedTarget));
      const actualTargets = paths[alias];
      if (!Array.isArray(actualTargets) || actualTargets.length !== 1 || actualTargets[0] !== expectedTarget) {
        errors.push(`tsconfig.json path "${alias}" must point only to ["${expectedTarget}"].`);
      }
    }
  }
}

async function scanRepoBoundaries(packages) {
  const modulePackageNames = new Set(packages.filter((pkg) => pkg.group === "modules").map((pkg) => pkg.name));

  for (const filePath of await listFilesInDirectory(rootDir, sourceExtensions)) {
    const relativePath = slash(path.relative(rootDir, filePath));
    const source = await fs.readFile(filePath, "utf8");
    for (const specifier of moduleSpecifiers(source)) {
      checkFileImport(relativePath, specifier, modulePackageNames);
    }
  }
}

function checkFileImport(relativePath, specifier, modulePackageNames) {
  if (relativePath.startsWith("packages/")) {
    const packageRoot = topTwoSegments(relativePath);

    for (const moduleName of modulePackageNames) {
      if (specifier === moduleName || specifier.startsWith(`${moduleName}/`)) {
        errors.push(`${relativePath} imports vertical module ${specifier}; shared packages under packages/* must not depend on modules/*.`);
        return;
      }
    }

    if (specifier.startsWith(".")) {
      const resolved = resolveRelative(relativePath, specifier);
      if (resolved.startsWith("server/")) {
        errors.push(`${relativePath} imports host server code via ${specifier}; packages/* must not depend on server/.`);
        return;
      }
      if (resolved.startsWith("src/")) {
        errors.push(`${relativePath} imports host web code via ${specifier}; packages/* must not depend on src/.`);
        return;
      }
      if (resolved.startsWith("modules/")) {
        errors.push(`${relativePath} imports vertical module code via ${specifier}; packages/* must not depend on modules/.`);
        return;
      }
      if (resolved.startsWith("packages/") && topTwoSegments(resolved) !== packageRoot) {
        errors.push(`${relativePath} imports sibling package internals via ${specifier}; import via its @orf/* package export instead.`);
        return;
      }
    }
    return;
  }

  if (relativePath.startsWith("modules/")) {
    const moduleRoot = topTwoSegments(relativePath);
    if (specifier.startsWith(".")) {
      const resolved = resolveRelative(relativePath, specifier);
      if (resolved.startsWith("server/") || resolved.startsWith("src/")) {
        errors.push(`${relativePath} imports host source via ${specifier}; modules/* may only depend on their own internals or shared @orf/* packages.`);
        return;
      }
      if (resolved.startsWith("packages/")) {
        errors.push(`${relativePath} imports package internals via ${specifier}; use @orf/* package exports instead.`);
        return;
      }
      if (resolved.startsWith("modules/") && topTwoSegments(resolved) !== moduleRoot) {
        errors.push(`${relativePath} imports another module's internals via ${specifier}; use its public @orf/* export instead.`);
        return;
      }
    }
    return;
  }

  if (!specifier.startsWith(".")) {
    return;
  }

  const resolved = resolveRelative(relativePath, specifier);

  if (relativePath.startsWith("server/") && resolved.startsWith("src/")) {
    const pairKey = importPairKey(relativePath, specifier);
    if (allowedLegacyServerToSrc.has(pairKey)) {
      seenLegacyServerToSrc.add(pairKey);
      return;
    }
    errors.push(`${relativePath} imports frontend source through ${specifier}; move shared contracts/helpers into @orf/contracts or @orf/rich-text.`);
    return;
  }

  if (resolved.startsWith("packages/") && /\/src(?:\/|$)/.test(resolved)) {
    errors.push(`${relativePath} imports workspace package internals through ${specifier}; use @orf/* package exports instead.`);
  }
}

function resolveRelative(relativeFile, specifier) {
  return slash(path.relative(rootDir, path.resolve(rootDir, path.dirname(relativeFile), specifier)));
}

function topTwoSegments(relativePath) {
  return relativePath.split("/").slice(0, 2).join("/");
}

function moduleSpecifiers(source) {
  const specifiers = [];
  const pattern = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/gs;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    specifiers.push(match[1] ?? match[2]);
  }
  return specifiers;
}

async function listFilesInDirectory(directory, extensions) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    if (ignoredDirectories.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesInDirectory(fullPath, extensions)));
      continue;
    }
    if (entry.isFile() && extensions.has(path.extname(entry.name))) {
      files.push(fullPath);
    }
  }
  return files;
}

async function readJson(filePath) {
  return JSON.parse(await fs.readFile(filePath, "utf8"));
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function slash(value) {
  return value.split(path.sep).join("/");
}

function importPairKey(file, specifier) {
  return `${file}|${specifier}`;
}
