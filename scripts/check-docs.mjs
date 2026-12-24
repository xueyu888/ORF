#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const docsDir = path.join(rootDir, "docs");
const docsIndexPath = path.join(docsDir, "README.md");

const explicitMarkdownFiles = [
  "README.md",
  "ORF.md",
  "ARCHITECTURE.md",
  "AGENTS.md",
  "src/README.md",
  "modules/feedback/README.md",
  "deploy/current-host/README.md",
  "deploy/local-wsl-postgres/README.md",
];

const strictActiveDocPrefixes = [
  "docs/architecture/",
  "docs/domains/",
  "docs/design/",
  "docs/operations/",
];

const errors = [];

const docsMarkdownFiles = await listFilesRecursive(docsDir, (filePath) => filePath.endsWith(".md"));
const allScannedFiles = [
  ...(await existingExplicitFiles(explicitMarkdownFiles)),
  ...docsMarkdownFiles,
];

await checkSpaceFreeDocsFilenames(docsMarkdownFiles);
await checkAllMarkdownFiles(allScannedFiles);
await checkDocsIndexCoverage(docsMarkdownFiles);

if (errors.length > 0) {
  console.error(`Documentation check failed with ${errors.length} error(s):`);
  for (const error of errors) {
    console.error(`- ${error}`);
  }
  process.exit(1);
}

console.log(
  `Documentation check passed (${allScannedFiles.length} markdown files, ${docsMarkdownFiles.length - 1} indexed docs under docs/).`,
);

async function checkSpaceFreeDocsFilenames(mdFiles) {
  for (const filePath of mdFiles) {
    const rel = slash(path.relative(rootDir, filePath));
    if (/\s/.test(rel)) {
      errors.push(`[filename-space] ${rel} contains whitespace; docs/**/*.md paths must be space-free.`);
    }
  }
}

async function checkAllMarkdownFiles(files) {
  for (const filePath of files) {
    const rel = slash(path.relative(rootDir, filePath));
    const raw = await fs.readFile(filePath, "utf8");
    const lines = stripFencedCodeBlocksPreserveLines(raw);

    for (let index = 0; index < lines.length; index += 1) {
      const lineNumber = index + 1;
      const lineWithoutInlineCode = stripInlineCode(lines[index]);

      // (b) Unescaped orf-attachment: / orf-user: pseudo-links
      const pseudoLinkPattern = /!?\[[^\]]*\]\(\s*(orf-(?:attachment|user):[^)\s]*)\s*\)/g;
      for (const match of lineWithoutInlineCode.matchAll(pseudoLinkPattern)) {
        errors.push(
          `[unescaped-pseudo-link] ${rel}:${lineNumber} has unescaped pseudo-link (${match[1]}); wrap it in backticks or a fenced code block.`,
        );
      }

      // Extract markdown links and HTML local href/src links
      const targets = extractLinkTargets(lineWithoutInlineCode);
      for (const rawTarget of targets) {
        await validateLinkTarget(rel, filePath, lineNumber, rawTarget, lineWithoutInlineCode);
      }
    }
  }
}

async function validateLinkTarget(sourceRel, sourceFilePath, lineNumber, rawTarget, lineText) {
  const cleaned = cleanTarget(rawTarget);
  if (!cleaned) return;
  if (cleaned.startsWith("#")) return;
  if (/^(?:https?:|mailto:|tel:|data:|javascript:|conversation:|orf-attachment:|orf-user:)/i.test(cleaned)) {
    return;
  }

  let decodedTarget = cleaned;
  try {
    decodedTarget = decodeURIComponent(cleaned);
  } catch {
    errors.push(`[invalid-link-encoding] ${sourceRel}:${lineNumber} has invalid percent-encoding: ${rawTarget}`);
    return;
  }

  const targetWithoutQueryOrHash = decodedTarget.split("#")[0].split("?")[0];
  if (!targetWithoutQueryOrHash) return;

  const resolvedPath = path.resolve(path.dirname(sourceFilePath), targetWithoutQueryOrHash);
  const resolvedRel = slash(path.relative(rootDir, resolvedPath));

  // (d) Links into .artifacts/
  if (
    targetWithoutQueryOrHash.includes(".artifacts/") ||
    targetWithoutQueryOrHash.endsWith("/.artifacts") ||
    targetWithoutQueryOrHash === ".artifacts" ||
    resolvedRel === ".artifacts" ||
    resolvedRel.startsWith(".artifacts/")
  ) {
    errors.push(`[artifacts-link] ${sourceRel}:${lineNumber} links into gitignored .artifacts/: ${rawTarget}`);
    return;
  }

  // (a) Broken relative markdown links
  if (!(await pathExists(resolvedPath))) {
    errors.push(`[broken-link] ${sourceRel}:${lineNumber} target does not exist: ${rawTarget} -> ${resolvedRel}`);
    return;
  }

  // (e) Active docs referencing docs/archive/ as authoritative
  if (resolvedRel.startsWith("docs/archive/") && sourceRel !== "docs/README.md" && !sourceRel.startsWith("docs/archive/")) {
    const isStrictActive =
      strictActiveDocPrefixes.some((prefix) => sourceRel.startsWith(prefix)) ||
      !sourceRel.startsWith("docs/");
    const isExplicitHistoricalInDecision =
      sourceRel.startsWith("docs/decisions/") && /(归档|历史|追溯)/.test(lineText);

    if (isStrictActive || !isExplicitHistoricalInDecision) {
      errors.push(
        `[archive-reference] ${sourceRel}:${lineNumber} is an active doc referencing archived record ${resolvedRel}.`,
      );
    }
  }
}

async function checkDocsIndexCoverage(docsMdFiles) {
  const indexContent = await fs.readFile(docsIndexPath, "utf8");
  const lines = stripFencedCodeBlocksPreserveLines(indexContent);
  const indexedPaths = new Set();

  for (const line of lines) {
    const lineWithoutInlineCode = stripInlineCode(line);
    for (const rawTarget of extractLinkTargets(lineWithoutInlineCode)) {
      const cleaned = cleanTarget(rawTarget);
      if (!cleaned || cleaned.startsWith("#") || /^(?:https?:|mailto:|tel:)/i.test(cleaned)) {
        continue;
      }
      let decoded = cleaned;
      try {
        decoded = decodeURIComponent(cleaned);
      } catch {
        continue;
      }
      const targetPath = decoded.split("#")[0].split("?")[0];
      if (!targetPath) continue;
      const resolved = path.resolve(path.dirname(docsIndexPath), targetPath);
      indexedPaths.add(slash(path.relative(rootDir, resolved)));
    }
  }

  for (const filePath of docsMdFiles) {
    const rel = slash(path.relative(rootDir, filePath));
    if (rel === "docs/README.md") continue;
    if (!indexedPaths.has(rel)) {
      errors.push(`[orphan-doc] ${rel} is not indexed in docs/README.md.`);
    }
  }
}

function stripFencedCodeBlocksPreserveLines(content) {
  const rawLines = content.split(/\r?\n/);
  const result = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLength = 0;

  for (const line of rawLines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (!inFence && fenceMatch) {
      inFence = true;
      fenceChar = fenceMatch[1][0];
      fenceLength = fenceMatch[1].length;
      result.push("");
      continue;
    }
    if (inFence) {
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLength) {
        inFence = false;
        fenceChar = "";
        fenceLength = 0;
      }
      result.push("");
      continue;
    }
    result.push(line);
  }
  return result;
}

function stripInlineCode(line) {
  // Remove inline code spans (`...`, ``...``, etc.) so code examples aren't parsed as markdown links.
  return line.replace(/(`+)([\s\S]*?)\1/g, "");
}

function extractLinkTargets(line) {
  const targets = [];

  // Markdown links & images: [label](target) or ![alt](target)
  const mdPattern = /!?\[[^\]]*\]\(([^)]+)\)/g;
  for (const match of line.matchAll(mdPattern)) {
    if (match[1]) targets.push(match[1]);
  }

  // HTML local href="..." / src="..."
  const htmlPattern = /\b(?:href|src)\s*=\s*"([^"]+)"/gi;
  for (const match of line.matchAll(htmlPattern)) {
    if (match[1]) targets.push(match[1]);
  }

  return targets;
}

function cleanTarget(raw) {
  let value = raw.trim();
  if (value.startsWith("<") && value.endsWith(">")) {
    value = value.slice(1, -1).trim();
  }
  // Drop optional markdown link title: path "title" or path 'title'
  const titleSplit = value.match(/^(\S+)\s+["'].*["']$/);
  if (titleSplit) {
    value = titleSplit[1];
  }
  return value;
}

async function existingExplicitFiles(relativePaths) {
  const existing = [];
  for (const rel of relativePaths) {
    const abs = path.join(rootDir, rel);
    if (await pathExists(abs)) {
      existing.push(abs);
    }
  }
  return existing;
}

async function listFilesRecursive(dir, predicate) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listFilesRecursive(full, predicate)));
    } else if (entry.isFile() && predicate(full)) {
      results.push(full);
    }
  }
  return results.sort();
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
