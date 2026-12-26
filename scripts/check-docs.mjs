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
  "src/assets/orf-icons/README.md",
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

const repoCodePathPrefixes = [
  "src/",
  "server/",
  "packages/",
  "modules/",
  "scripts/",
  "docs/",
  "drizzle/",
  "clients/",
  "deploy/",
  "bin/",
  "public/",
];

const repoCodePathTokenPattern = new RegExp(
  `(?:^|[\\s(\`"'=,;、，；：（【《])((?:\\.\\/)?(?:${repoCodePathPrefixes.map((p) => p.slice(0, -1)).join("|")})\\/[^\\s\`"'(),;、，；。（）【】《》]+)`,
  "g",
);

const decisionHistoricalLinePattern =
  /(?:已删除|已移除|已废弃|已清理|已迁移|不再存在|历史|原路径|旧路径|removed|deleted|deprecated|retired|migrated)/i;

const adjacentHistoricalPrefixPattern =
  /(?:已删除|已移除|移除|删除|废弃|迁移自|旧路径|原路径|原文件|deleted|removed|replaced|legacy)\s*$/i;

const adjacentHistoricalSuffixPattern =
  /^\s*(?:已删除|已移除|已下线|已迁移|已废弃|不存在|不再存在|被移除|被删除|was\s+removed|was\s+deleted|removed|deleted)/i;

const errors = [];

export async function runDocsCheck() {
  errors.length = 0;

  const docsMarkdownFiles = await listFilesRecursive(docsDir, (filePath) => filePath.endsWith(".md"));
  const allScannedFiles = [
    ...(await existingExplicitFiles(explicitMarkdownFiles)),
    ...docsMarkdownFiles,
  ];

  await checkSpaceFreeDocsFilenames(docsMarkdownFiles);
  await checkAllMarkdownFiles(allScannedFiles);
  await checkDocsIndexCoverage(docsMarkdownFiles);

  return {
    allScannedCount: allScannedFiles.length,
    errors: [...errors],
    indexedDocsCount: docsMarkdownFiles.length - 1,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await runDocsCheck();
  if (result.errors.length > 0) {
    console.error(`Documentation check failed with ${result.errors.length} error(s):`);
    for (const error of result.errors) {
      console.error(`- ${error}`);
    }
    process.exit(1);
  }

  console.log(
    `Documentation check passed (${result.allScannedCount} markdown files, ${result.indexedDocsCount} indexed docs under docs/).`,
  );
}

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
    const archived = rel.startsWith("docs/archive/");

    for (let index = 0; index < lines.length; index += 1) {
      const lineNumber = index + 1;
      const line = lines[index];
      const lineWithoutInlineCode = stripInlineCode(line);
      if (archived && /^>\s*状态\s*[:：]\s*生效/.test(lineWithoutInlineCode)) {
        errors.push(`[archive-status] ${rel}:${lineNumber} marks an archived document as active.`);
      }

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

      // (f) Repo-relative file paths written inside inline backtick code spans
      if (!archived) {
        const inlineCodePaths = extractInlineCodeRepoPaths(line, { sourceRel: rel });
        for (const candidate of inlineCodePaths) {
          const resolvedFromRoot = path.resolve(rootDir, candidate.normalizedPath);
          const existsFromRoot = await pathExists(resolvedFromRoot);
          const existsRelativeToDoc =
            !existsFromRoot &&
            candidate.rawToken.startsWith("./") &&
            (await pathExists(path.resolve(path.dirname(filePath), candidate.normalizedPath)));
          if (!existsFromRoot && !existsRelativeToDoc) {
            errors.push(
              `[broken-code-path] ${rel}:${lineNumber} inline code path does not exist: ${candidate.rawToken} -> ${candidate.normalizedPath}`,
            );
          }
        }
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

export function extractInlineCodeRepoPaths(line, options = {}) {
  const sourceRel = options.sourceRel ?? "";
  const isCodeEntryMetadata = /代码入口\s*[:：]/.test(line);
  if (!isCodeEntryMetadata && sourceRel.startsWith("docs/decisions/") && decisionHistoricalLinePattern.test(line)) {
    return [];
  }

  const results = [];
  const spanPattern = /(`+)([\s\S]*?)\1/g;

  for (const spanMatch of line.matchAll(spanPattern)) {
    const spanText = (spanMatch[2] ?? "").trim();
    if (!spanText) continue;

    const spanStart = spanMatch.index ?? 0;
    const spanEnd = spanStart + spanMatch[0].length;
    if (!isCodeEntryMetadata && isHistoricalDeletedPathContext(line, spanStart, spanEnd)) {
      continue;
    }

    for (const segment of spanText.split(/[、，]+/)) {
      const trimmedSegment = segment.trim();
      if (!trimmedSegment) continue;

      for (const tokenMatch of trimmedSegment.matchAll(repoCodePathTokenPattern)) {
        const rawToken = tokenMatch[1] ?? "";
        const matchIndex = tokenMatch.index ?? 0;
        const tokenStart = matchIndex + tokenMatch[0].length - rawToken.length;
        if (isInsideUrlToken(trimmedSegment, tokenStart)) continue;

        const normalizedPath = normalizeInlineCodeRepoPath(rawToken);
        if (!normalizedPath) continue;
        results.push({ normalizedPath, rawToken });
      }
    }
  }

  return results;
}

function isInsideUrlToken(text, tokenStart) {
  let start = tokenStart;
  while (start > 0 && !/[\s"'(),;、，；（）【】《》]/.test(text[start - 1])) {
    start -= 1;
  }
  let end = tokenStart;
  while (end < text.length && !/[\s"'(),;、，；（）【】《》]/.test(text[end])) {
    end += 1;
  }
  return text.slice(start, end).includes("://");
}

function isHistoricalDeletedPathContext(line, spanStart, spanEnd) {
  const before = line.slice(Math.max(0, spanStart - 24), spanStart);
  const after = line.slice(spanEnd, Math.min(line.length, spanEnd + 24));
  return adjacentHistoricalPrefixPattern.test(before) || adjacentHistoricalSuffixPattern.test(after);
}

function normalizeInlineCodeRepoPath(rawToken) {
  if (!rawToken) return null;
  if (rawToken.includes("://")) return null;
  if (/[*?<>{}$\[\]]/.test(rawToken)) return null;
  if (rawToken.includes("...") || /\b(?:YYYY|XXXX)\b/.test(rawToken)) return null;

  let cleaned = rawToken
    .replace(/^\.\//, "")
    .replace(/#.*$/, "")
    .replace(/:(\d+(?:-\d+)?)(?::\d+)?$/, "")
    .replace(/[。，、：；）】》]+$/, "");

  if (!cleaned || !repoCodePathPrefixes.some((prefix) => cleaned.startsWith(prefix))) {
    return null;
  }

  // Reject bare prefix with nothing after it unless explicitly a directory like "docs/"
  if (cleaned.includes("\\")) return null;
  return cleaned;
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
