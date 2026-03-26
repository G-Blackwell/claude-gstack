/**
 * scanner/non-ts.ts — Non-TypeScript file discovery (#1)
 *
 * Walks the project for .py, .rb, .go, .rs, .java, etc.
 * Counts lines and adds them to the manifest under non_ts_files.
 * Visualizer renders these as gray "unanalyzed" nodes.
 */

import * as path from "path";
import * as fs from "fs";
import type { NonTsFile } from "./core";

const LANGUAGE_EXTENSIONS: Record<string, string> = {
  ".py": "python",
  ".rb": "ruby",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".kt": "kotlin",
  ".swift": "swift",
  ".c": "c",
  ".cpp": "cpp",
  ".h": "c-header",
  ".hpp": "cpp-header",
  ".cs": "csharp",
  ".php": "php",
  ".lua": "lua",
  ".zig": "zig",
  ".ex": "elixir",
  ".exs": "elixir",
  ".dart": "dart",
  ".scala": "scala",
  ".clj": "clojure",
  ".r": "r",
  ".R": "r",
  ".m": "objective-c",
  ".mm": "objective-cpp",
};

/**
 * Discover non-TypeScript source files in the project.
 * Returns file paths with language and line counts.
 */
export function discoverNonTsFiles(root: string): NonTsFile[] {
  const files: NonTsFile[] = [];
  walkForNonTs(root, root, 0, files);
  return files;
}

function walkForNonTs(
  dir: string,
  root: string,
  depth: number,
  files: NonTsFile[]
): void {
  if (depth > 8) return;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".git" ||
      entry.name === "dist" ||
      entry.name === "build" ||
      entry.name === ".next" ||
      entry.name === "__pycache__" ||
      entry.name === ".venv" ||
      entry.name === "venv" ||
      entry.name === "target" // Rust
    ) continue;

    const full = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      walkForNonTs(full, root, depth + 1, files);
    } else {
      const ext = path.extname(entry.name).toLowerCase();
      const language = LANGUAGE_EXTENSIONS[ext];
      if (!language) continue;

      try {
        const content = fs.readFileSync(full, "utf-8");
        const lines = content.split("\n").length;
        files.push({
          file: path.relative(root, full),
          language,
          lines,
        });
      } catch {
        // Skip unreadable files
      }
    }
  }
}
