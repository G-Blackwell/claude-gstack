/**
 * scanner/css.ts — CSS/SCSS/LESS import graph tracking (#9)
 *
 * Parses @import and @use directives from CSS/SCSS/LESS files and integrates
 * them into the unified import graph. CSS imports are simple enough for regex.
 *
 * Tracks:
 * - CSS @import url("...") and @import "..."
 * - SCSS @use "..." and @import "..."
 * - LESS @import "..."
 * - TS→CSS imports are already tracked by core.ts buildImportGraph()
 */

import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";
import type { FileNode } from "./core";

const CSS_EXTENSIONS = [".css", ".scss", ".sass", ".less"];

/**
 * Discover CSS/SCSS/LESS files and build their import edges.
 * Returns entries to merge into the main import graph.
 */
export function buildCssGraph(
  root: string,
  existingGraph: Record<string, FileNode>
): Record<string, FileNode> {
  const cssGraph: Record<string, FileNode> = {};

  // Walk project for CSS files
  const cssFiles = findCssFiles(root);

  for (const absPath of cssFiles) {
    const relPath = path.relative(root, absPath);
    // Skip if already in the graph (shouldn't happen, but guard)
    if (existingGraph[relPath]) continue;

    try {
      const content = fs.readFileSync(absPath, "utf-8");
      const lines = content.split("\n").length;
      const contentHash = crypto
        .createHash("sha256")
        .update(content)
        .digest("hex")
        .substring(0, 12);

      // Parse CSS imports
      const imports = parseCssImports(content, absPath, root);

      cssGraph[relPath] = {
        lines,
        content_hash: contentHash,
        imports,
        unresolved_imports: [],
        is_css: true,
      };
    } catch {
      // Skip unreadable files
    }
  }

  return cssGraph;
}

/**
 * Parse @import and @use directives from CSS/SCSS/LESS content.
 * Returns relative file paths.
 */
function parseCssImports(content: string, filePath: string, root: string): string[] {
  const imports: string[] = [];
  const dir = path.dirname(filePath);

  // @import "file" or @import url("file")
  const importRegex = /@import\s+(?:url\(\s*)?['"]([^'"]+)['"]\s*\)?/g;
  let match: RegExpExecArray | null;
  while ((match = importRegex.exec(content)) !== null) {
    const resolved = resolveCssImport(match[1], dir, root);
    if (resolved) imports.push(resolved);
  }

  // SCSS @use "file"
  const useRegex = /@use\s+['"]([^'"]+)['"]/g;
  while ((match = useRegex.exec(content)) !== null) {
    const resolved = resolveCssImport(match[1], dir, root);
    if (resolved) imports.push(resolved);
  }

  // SCSS @forward "file"
  const forwardRegex = /@forward\s+['"]([^'"]+)['"]/g;
  while ((match = forwardRegex.exec(content)) !== null) {
    const resolved = resolveCssImport(match[1], dir, root);
    if (resolved) imports.push(resolved);
  }

  return [...new Set(imports)];
}

/**
 * Resolve a CSS import specifier to a relative file path.
 * Handles SCSS partial resolution (_file.scss).
 */
function resolveCssImport(specifier: string, fromDir: string, root: string): string | null {
  // Skip URLs and CSS modules
  if (specifier.startsWith("http") || specifier.startsWith("//")) return null;
  if (specifier.startsWith("~")) return null; // node_modules reference

  const resolved = path.resolve(fromDir, specifier);

  // Try exact match
  if (fs.existsSync(resolved)) {
    const rel = path.relative(root, resolved);
    if (!rel.startsWith("..")) return rel;
  }

  // Try with extensions
  for (const ext of CSS_EXTENSIONS) {
    const withExt = resolved + ext;
    if (fs.existsSync(withExt)) {
      const rel = path.relative(root, withExt);
      if (!rel.startsWith("..")) return rel;
    }
  }

  // SCSS partial resolution: @import "utils" → _utils.scss
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  for (const ext of [".scss", ".sass", ".css"]) {
    const partial = path.join(dir, `_${base}${ext}`);
    if (fs.existsSync(partial)) {
      const rel = path.relative(root, partial);
      if (!rel.startsWith("..")) return rel;
    }
    // Also try without ext if base already has one
    const partialExact = path.join(dir, `_${base}`);
    if (fs.existsSync(partialExact)) {
      const rel = path.relative(root, partialExact);
      if (!rel.startsWith("..")) return rel;
    }
  }

  // Try as directory with index
  for (const ext of CSS_EXTENSIONS) {
    const indexPath = path.join(resolved, `index${ext}`);
    if (fs.existsSync(indexPath)) {
      const rel = path.relative(root, indexPath);
      if (!rel.startsWith("..")) return rel;
    }
    const partialIndex = path.join(resolved, `_index${ext}`);
    if (fs.existsSync(partialIndex)) {
      const rel = path.relative(root, partialIndex);
      if (!rel.startsWith("..")) return rel;
    }
  }

  return null;
}

/**
 * Find all CSS/SCSS/LESS files in the project.
 */
function findCssFiles(root: string, depth = 0): string[] {
  if (depth > 8) return [];
  const files: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return files;
  }

  for (const entry of entries) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".git" ||
      entry.name === "dist" ||
      entry.name === "build" ||
      entry.name === ".next"
    ) continue;

    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...findCssFiles(full, depth + 1));
    } else {
      const ext = path.extname(entry.name).toLowerCase();
      if (CSS_EXTENSIONS.includes(ext)) {
        files.push(full);
      }
    }
  }
  return files;
}
