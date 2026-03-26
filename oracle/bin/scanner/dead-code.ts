/**
 * scanner/dead-code.ts — Dead file detection (#8)
 *
 * Four targeted fixes from real-world testing (45% false positive rate on iskool-prod):
 * 1. Config string reference scanning — scan .config files for path refs
 * 2. HTML entry point scanning — scan index.html for <script src> and <link href>
 * 3. Barrel file exclusion — recognize index.ts barrel files as connective tissue
 * 4. .oracleignore support — gitignore-style exclusion patterns
 *
 * Uses the reachable set from unified traversal (no BFS here — just exclusion logic).
 */

import * as path from "path";
import * as fs from "fs";
import type { FileNode, DeadFile } from "./core";

/**
 * Find files in the graph that are unreachable from any route or entry point.
 */
export function findDeadFiles(
  graph: Record<string, FileNode>,
  reachable: Set<string>,
  root?: string
): DeadFile[] {
  // Load .oracleignore patterns if root is provided
  const ignorePatterns = root ? loadOracleIgnore(root) : [];

  // Expand reachable set with additional roots from config/HTML scanning
  const expandedReachable = new Set(reachable);
  if (root) {
    // Fix 1: Config string reference scanning
    scanConfigStringRefs(graph, root, expandedReachable);
    // Fix 2: HTML entry point scanning
    scanHtmlEntryPoints(graph, root, expandedReachable);
    // Propagate reachability from new roots
    propagateReachability(graph, expandedReachable);
  }

  const deadFiles: DeadFile[] = [];

  for (const [file, node] of Object.entries(graph)) {
    if (expandedReachable.has(file)) continue;
    if (isExcluded(file)) continue;

    // Fix 3: Barrel file exclusion
    if (isBarrelFile(file, node)) continue;

    // Fix 4: .oracleignore patterns
    if (matchesIgnorePattern(file, ignorePatterns)) continue;

    // Determine confidence
    const importedByAnyone = Object.values(graph).some((n) =>
      n.imports.includes(file)
    );
    let confidence: "high" | "medium" | "low";
    if (!importedByAnyone) {
      confidence = "high";
    } else {
      const importers = Object.entries(graph)
        .filter(([, n]) => n.imports.includes(file))
        .map(([f]) => f);
      const allImportersDeadOrExcluded = importers.every(
        (i) => !expandedReachable.has(i) || isExcluded(i)
      );
      confidence = allImportersDeadOrExcluded ? "medium" : "low";
    }

    deadFiles.push({ file, confidence, lines: node.lines });
  }

  return deadFiles;
}

// ─── Fix 1: Config String Reference Scanning ────────────────────────────────

function scanConfigStringRefs(
  graph: Record<string, FileNode>,
  root: string,
  reachable: Set<string>
): void {
  for (const f of Object.keys(graph)) {
    if (!f.includes(".config.")) continue;

    try {
      const configContent = fs.readFileSync(path.join(root, f), "utf-8");
      // Match string paths that look like source file references
      const pathRefs = configContent.matchAll(
        /['"]\.?\/?((src|lib|test|public|app|components|utils|hooks|pages)\/[^'"]+)['"]/g
      );
      for (const m of pathRefs) {
        const refPath = m[1];
        // Try with common extensions
        for (const ext of ["", ".ts", ".tsx", ".js", ".jsx"]) {
          const candidate = refPath + ext;
          if (graph[candidate]) {
            reachable.add(candidate);
            break;
          }
        }
      }
    } catch {
      // ignore unreadable config files
    }
  }
}

// ─── Fix 2: HTML Entry Point Scanning ───────────────────────────────────────

function scanHtmlEntryPoints(
  graph: Record<string, FileNode>,
  root: string,
  reachable: Set<string>
): void {
  const htmlFiles = ["index.html", "public/index.html", "src/index.html"];

  for (const htmlFile of htmlFiles) {
    const htmlPath = path.join(root, htmlFile);
    if (!fs.existsSync(htmlPath)) continue;

    try {
      const htmlContent = fs.readFileSync(htmlPath, "utf-8");

      // Match <script src="..."> references
      const scriptRefs = htmlContent.matchAll(/<script[^>]+src=["']([^"']+)["']/gi);
      for (const m of scriptRefs) {
        addHtmlRef(m[1], graph, root, reachable);
      }

      // Match <link href="..."> references (CSS, but also potential module preloads)
      const linkRefs = htmlContent.matchAll(/<link[^>]+href=["']([^"']+)["']/gi);
      for (const m of linkRefs) {
        addHtmlRef(m[1], graph, root, reachable);
      }
    } catch {
      // ignore unreadable HTML files
    }
  }
}

function addHtmlRef(
  ref: string,
  graph: Record<string, FileNode>,
  _root: string,
  reachable: Set<string>
): void {
  // Strip leading / or ./
  const cleanRef = ref.replace(/^\.?\//, "");
  if (graph[cleanRef]) {
    reachable.add(cleanRef);
  }
  // Try with src/ prefix
  const withSrc = `src/${cleanRef}`;
  if (graph[withSrc]) {
    reachable.add(withSrc);
  }
}

// ─── Fix 3: Barrel File Exclusion ───────────────────────────────────────────

/**
 * A barrel file is an index.ts that primarily re-exports from other files.
 * These are connective tissue, not dead code.
 * Criteria: ends with /index.ts, <50 lines, and has at least one import.
 */
function isBarrelFile(filePath: string, node: FileNode): boolean {
  return (
    (filePath.endsWith("/index.ts") || filePath.endsWith("/index.tsx") ||
     filePath.endsWith("/index.js") || filePath.endsWith("/index.jsx")) &&
    node.lines < 50 &&
    node.imports.length > 0
  );
}

// ─── Fix 4: .oracleignore Support ───────────────────────────────────────────

function loadOracleIgnore(root: string): string[] {
  const ignorePath = path.join(root, ".oracleignore");
  if (!fs.existsSync(ignorePath)) return [];

  try {
    const content = fs.readFileSync(ignorePath, "utf-8");
    return content
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
  } catch {
    return [];
  }
}

function matchesIgnorePattern(filePath: string, patterns: string[]): boolean {
  for (const pattern of patterns) {
    try {
      // Simple glob matching: convert gitignore patterns to regex
      // - * matches anything except /
      // - ** matches anything including /
      // - ? matches single char
      const regexStr = pattern
        .replace(/\./g, "\\.")
        .replace(/\*\*/g, "{{GLOBSTAR}}")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]")
        .replace(/\{\{GLOBSTAR\}\}/g, ".*");

      const regex = new RegExp(`^${regexStr}$|/${regexStr}$|^${regexStr}/`);
      if (regex.test(filePath)) return true;
    } catch {
      // Skip invalid patterns
      console.error(`Warning: Invalid .oracleignore pattern: ${pattern}`);
    }
  }
  return false;
}

// ─── Reachability Propagation ───────────────────────────────────────────────

/**
 * BFS propagation from newly added roots to expand the reachable set.
 * This ensures files discovered via config/HTML scanning also have their
 * imports marked as reachable.
 */
function propagateReachability(
  graph: Record<string, FileNode>,
  reachable: Set<string>
): void {
  // Find new roots that need propagation (files in reachable whose imports aren't all reachable)
  const queue: string[] = [];
  for (const file of reachable) {
    const node = graph[file];
    if (!node) continue;
    for (const imp of node.imports) {
      if (!reachable.has(imp)) {
        queue.push(imp);
      }
    }
  }

  // BFS from new roots
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (reachable.has(file)) continue;
    reachable.add(file);
    const node = graph[file];
    if (!node) continue;
    for (const imp of node.imports) {
      if (!reachable.has(imp)) queue.push(imp);
    }
  }
}

// ─── Exclusion Patterns ─────────────────────────────────────────────────────

/** Files excluded from dead code detection by convention */
function isExcluded(f: string): boolean {
  return (
    f.includes("__tests__") ||
    f.includes(".test.") ||
    f.includes(".spec.") ||
    f.includes(".stories.") ||
    f.includes(".config.") ||
    f.includes("supabase/") ||
    f.includes(".storybook/")
  );
}
