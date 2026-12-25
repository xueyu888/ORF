#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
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
const repoBaseUrlRoots = [
  "clients/",
  "modules/",
  "packages/",
  "scripts/",
  "server/",
  "src/",
  "testd/",
  "tests/",
];

export async function runModuleBoundaryChecks() {
  const baseline = await readJson(path.join(rootDir, "scripts", "module-boundary-baseline.json"));
  const allowedLegacyServerToSrc = new Set(
    (baseline.legacyServerToSrcImports ?? []).map((entry) => importPairKey(entry.file, entry.specifier)),
  );
  const seenLegacyServerToSrc = new Set();
  const errors = [];

  const feedbackErrors = await runFeedbackModuleBoundaryChecks();
  errors.push(...feedbackErrors);

  const tsconfig = await readJson(path.join(rootDir, "tsconfig.json"));
  const workspacePackages = await discoverWorkspacePackages(errors);
  await checkWorkspaceExportsAndTsconfigPaths(workspacePackages, tsconfig, errors);

  const resolver = createModuleResolver(tsconfig, workspacePackages);
  await scanRepoBoundaries({
    allowedLegacyServerToSrc,
    errors,
    resolver,
    seenLegacyServerToSrc,
  });

  for (const key of allowedLegacyServerToSrc) {
    if (!seenLegacyServerToSrc.has(key)) {
      errors.push(
        `legacy server->src baseline entry is stale and should be removed from scripts/module-boundary-baseline.json: ${key}`,
      );
    }
  }

  return {
    errors,
    pendingBaselineCount: seenLegacyServerToSrc.size,
    workspacePackageCount: workspacePackages.length,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await runModuleBoundaryChecks();
  if (result.errors.length > 0) {
    console.error("Module boundary check failed:");
    for (const error of result.errors) {
      console.error(`- ${error}`);
    }
    process.exit(1);
  }

  console.log(
    `Module boundary check passed (${result.workspacePackageCount} workspace packages verified, ${result.pendingBaselineCount} pending baseline server->src exemptions).`,
  );
}

async function discoverWorkspacePackages(errors) {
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

async function checkWorkspaceExportsAndTsconfigPaths(packages, tsconfig, errors) {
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

export function createModuleResolver(tsconfig, packages) {
  const compilerOptionsResult = ts.convertCompilerOptionsFromJson(tsconfig.compilerOptions ?? {}, rootDir);
  const compilerOptions = compilerOptionsResult.options ?? {};
  const rawBaseUrl = tsconfig.compilerOptions?.baseUrl;
  const baseUrlDir = typeof rawBaseUrl === "string" ? path.resolve(rootDir, rawBaseUrl) : null;

  const workspaceExportAliases = new Map();
  for (const pkg of packages) {
    for (const [subpath, target] of Object.entries(pkg.exports)) {
      if (typeof target !== "string") continue;
      const alias = subpath === "." ? pkg.name : `${pkg.name}/${subpath.replace(/^\.\//, "")}`;
      const resolvedTarget = slash(path.relative(rootDir, path.resolve(rootDir, pkg.relativeDir, target)));
      workspaceExportAliases.set(alias, {
        group: pkg.group,
        packageName: pkg.name,
        packageRoot: pkg.relativeDir,
        target: resolvedTarget,
      });
    }
  }

  const rawPaths = tsconfig.compilerOptions?.paths ?? {};
  const exactPathMappings = new Map();
  const wildcardPathMappings = [];
  for (const [pattern, targets] of Object.entries(rawPaths)) {
    if (!Array.isArray(targets) || targets.length === 0) continue;
    const starIndex = pattern.indexOf("*");
    if (starIndex === -1) {
      exactPathMappings.set(pattern, targets);
    } else {
      wildcardPathMappings.push({
        prefix: pattern.slice(0, starIndex),
        suffix: pattern.slice(starIndex + 1),
        targets,
      });
    }
  }
  wildcardPathMappings.sort((left, right) => right.prefix.length - left.prefix.length);

  function resolvePathMappingTarget(targetTemplate, matchedWildcard = "") {
    const substituted = targetTemplate.includes("*")
      ? targetTemplate.replace("*", matchedWildcard)
      : targetTemplate;
    const anchorDir = baseUrlDir ?? rootDir;
    const resolved = slash(path.relative(rootDir, path.resolve(anchorDir, substituted)));
    if (resolved.startsWith("..") || resolved === "node_modules" || resolved.startsWith("node_modules/")) {
      return null;
    }
    return resolved;
  }

  function resolveSpecifier(relativeFile, specifier) {
    if (!specifier || specifier.startsWith("node:")) {
      return { kind: "external" };
    }

    const workspaceExport = workspaceExportAliases.get(specifier);
    if (workspaceExport) {
      return {
        kind: "workspaceExport",
        ...workspaceExport,
      };
    }

    if (specifier.startsWith(".")) {
      return {
        kind: "repoPath",
        resolved: resolveRelative(relativeFile, specifier),
      };
    }

    const exactTargets = exactPathMappings.get(specifier);
    if (exactTargets) {
      const resolved = resolvePathMappingTarget(exactTargets[0]);
      if (resolved) {
        return { kind: "repoPath", resolved, viaAlias: true };
      }
    }

    for (const entry of wildcardPathMappings) {
      if (
        specifier.startsWith(entry.prefix) &&
        specifier.endsWith(entry.suffix) &&
        specifier.length >= entry.prefix.length + entry.suffix.length
      ) {
        const wildcardPart = specifier.slice(
          entry.prefix.length,
          entry.suffix.length > 0 ? specifier.length - entry.suffix.length : undefined,
        );
        const resolved = resolvePathMappingTarget(entry.targets[0], wildcardPart);
        if (resolved) {
          return { kind: "repoPath", resolved, viaAlias: true };
        }
      }
    }

    for (const pkg of packages) {
      if (specifier === pkg.name || specifier.startsWith(`${pkg.name}/`)) {
        return {
          group: pkg.group,
          kind: "unexportedWorkspaceSubpath",
          packageName: pkg.name,
          packageRoot: pkg.relativeDir,
        };
      }
    }

    if (baseUrlDir) {
      const resolvedModule = ts.resolveModuleName(
        specifier,
        path.resolve(rootDir, relativeFile),
        compilerOptions,
        ts.sys,
      ).resolvedModule;
      if (resolvedModule && !resolvedModule.isExternalLibraryImport) {
        const resolved = slash(path.relative(rootDir, resolvedModule.resolvedFileName));
        if (!resolved.startsWith("..") && resolved !== "node_modules" && !resolved.startsWith("node_modules/")) {
          return { kind: "repoPath", resolved, viaBaseUrl: true };
        }
      }

      if (repoBaseUrlRoots.some((prefix) => specifier === prefix.slice(0, -1) || specifier.startsWith(prefix))) {
        const resolved = slash(path.relative(rootDir, path.resolve(baseUrlDir, specifier)));
        if (!resolved.startsWith("..") && resolved !== "node_modules" && !resolved.startsWith("node_modules/")) {
          return { kind: "repoPath", resolved, viaBaseUrl: true };
        }
      }
    }

    return { kind: "external" };
  }

  return { resolveSpecifier };
}

async function scanRepoBoundaries({ allowedLegacyServerToSrc, errors, resolver, seenLegacyServerToSrc }) {
  for (const filePath of await listFilesInDirectory(rootDir, sourceExtensions)) {
    const relativePath = slash(path.relative(rootDir, filePath));
    const source = await fs.readFile(filePath, "utf8");
    const fileErrors = checkSourceFileBoundaries(relativePath, source, {
      allowedLegacyServerToSrc,
      resolver,
      seenLegacyServerToSrc,
    });
    errors.push(...fileErrors);
  }
}

export function checkSourceFileBoundaries(relativePath, source, context) {
  const errors = [];
  for (const specifier of extractModuleSpecifiers(source, relativePath)) {
    checkFileImport(relativePath, specifier, { ...context, errors });
  }
  return errors;
}

export function checkFileImport(relativePath, specifier, context) {
  const { allowedLegacyServerToSrc, errors, resolver, seenLegacyServerToSrc } = context;
  const target = resolver.resolveSpecifier(relativePath, specifier);
  if (target.kind === "external") {
    return;
  }

  if (relativePath.startsWith("packages/")) {
    const packageRoot = topTwoSegments(relativePath);

    if (target.kind === "workspaceExport" || target.kind === "unexportedWorkspaceSubpath") {
      if (target.group === "modules") {
        errors.push(
          `${relativePath} imports vertical module ${specifier}; shared packages under packages/* must not depend on modules/*.`,
        );
        return;
      }
      if (target.kind === "unexportedWorkspaceSubpath" && target.packageRoot !== packageRoot) {
        errors.push(
          `${relativePath} imports sibling package internals via ${specifier}; import via its @orf/* package export instead.`,
        );
      }
      return;
    }

    const resolved = target.resolved;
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
      errors.push(
        `${relativePath} imports sibling package internals via ${specifier}; import via its @orf/* package export instead.`,
      );
    }
    return;
  }

  if (relativePath.startsWith("modules/")) {
    const moduleRoot = topTwoSegments(relativePath);

    if (target.kind === "workspaceExport") {
      return;
    }
    if (target.kind === "unexportedWorkspaceSubpath") {
      errors.push(
        `${relativePath} imports unexported workspace subpath ${specifier}; use declared @orf/* package exports instead.`,
      );
      return;
    }

    const resolved = target.resolved;
    if (resolved.startsWith("server/") || resolved.startsWith("src/")) {
      errors.push(
        `${relativePath} imports host source via ${specifier}; modules/* may only depend on their own internals or shared @orf/* packages.`,
      );
      return;
    }
    if (resolved.startsWith("packages/")) {
      errors.push(`${relativePath} imports package internals via ${specifier}; use @orf/* package exports instead.`);
      return;
    }
    if (resolved.startsWith("modules/") && topTwoSegments(resolved) !== moduleRoot) {
      errors.push(
        `${relativePath} imports another module's internals via ${specifier}; use its public @orf/* export instead.`,
      );
    }
    return;
  }

  if (target.kind === "workspaceExport") {
    return;
  }
  if (target.kind === "unexportedWorkspaceSubpath") {
    if (target.group === "packages") {
      errors.push(
        `${relativePath} imports workspace package internals through ${specifier}; use @orf/* package exports instead.`,
      );
    }
    return;
  }

  const resolved = target.resolved;

  if (relativePath.startsWith("server/") && resolved.startsWith("src/")) {
    const pairKey = importPairKey(relativePath, specifier);
    if (allowedLegacyServerToSrc.has(pairKey)) {
      seenLegacyServerToSrc.add(pairKey);
      return;
    }
    errors.push(
      `${relativePath} imports frontend source through ${specifier}; move shared contracts/helpers into @orf/contracts or @orf/rich-text.`,
    );
    return;
  }

  if (resolved.startsWith("packages/") && /\/src(?:\/|$)/.test(resolved)) {
    errors.push(
      `${relativePath} imports workspace package internals through ${specifier}; use @orf/* package exports instead.`,
    );
  }
}

export function extractModuleSpecifiers(source, filePath = "file.ts") {
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    false,
    scriptKindForFilePath(filePath),
  );
  const specifiers = [];

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      specifiers.push(node.moduleReference.expression.text);
    } else if (ts.isCallExpression(node)) {
      const firstArg = node.arguments[0];
      if (firstArg && ts.isStringLiteralLike(firstArg)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          specifiers.push(firstArg.text);
        } else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
          specifiers.push(firstArg.text);
        } else if (
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === "require" &&
          node.expression.name.text === "resolve"
        ) {
          specifiers.push(firstArg.text);
        }
      }
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      specifiers.push(node.argument.literal.text);
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

function scriptKindForFilePath(filePath) {
  switch (path.extname(filePath).toLowerCase()) {
    case ".tsx":
      return ts.ScriptKind.TSX;
    case ".jsx":
      return ts.ScriptKind.JSX;
    case ".js":
    case ".mjs":
    case ".cjs":
      return ts.ScriptKind.JS;
    default:
      return ts.ScriptKind.TS;
  }
}

function resolveRelative(relativeFile, specifier) {
  return slash(path.relative(rootDir, path.resolve(rootDir, path.dirname(relativeFile), specifier)));
}

function topTwoSegments(relativePath) {
  return relativePath.split("/").slice(0, 2).join("/");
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
