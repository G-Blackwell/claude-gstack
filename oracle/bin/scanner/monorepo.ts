/**
 * scanner/monorepo.ts — Workspace detection and multi-root scanning (#10)
 *
 * Auto-detects monorepo configurations:
 * - pnpm-workspace.yaml
 * - npm/yarn workspaces in package.json
 * - lerna.json
 * - nx.json
 * - turbo.json
 *
 * When detected: finds all workspace packages and returns their root paths.
 * The orchestrator (scan-imports.ts) scans each package independently
 * and merges manifests.
 */

import * as path from "path";
import * as fs from "fs";

export interface MonorepoInfo {
  detected: boolean;
  type?: "pnpm" | "npm" | "yarn" | "lerna" | "nx" | "turbo";
  packages: string[]; // absolute paths to package roots
}

/**
 * Detect monorepo configuration and find all workspace packages.
 */
export function detectMonorepo(root: string): MonorepoInfo {
  // Check pnpm-workspace.yaml
  const pnpmWorkspace = path.join(root, "pnpm-workspace.yaml");
  if (fs.existsSync(pnpmWorkspace)) {
    const packages = parsePnpmWorkspace(pnpmWorkspace, root);
    if (packages.length > 0) {
      return { detected: true, type: "pnpm", packages };
    }
  }

  // Check package.json workspaces (npm/yarn)
  const pkgJsonPath = path.join(root, "package.json");
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
      if (pkg.workspaces) {
        const patterns = Array.isArray(pkg.workspaces)
          ? pkg.workspaces
          : pkg.workspaces.packages || [];
        const packages = resolveWorkspaceGlobs(patterns, root);
        if (packages.length > 0) {
          return { detected: true, type: "npm", packages };
        }
      }
    } catch { /* ignore */ }
  }

  // Check lerna.json
  const lernaPath = path.join(root, "lerna.json");
  if (fs.existsSync(lernaPath)) {
    try {
      const lerna = JSON.parse(fs.readFileSync(lernaPath, "utf-8"));
      const patterns = lerna.packages || ["packages/*"];
      const packages = resolveWorkspaceGlobs(patterns, root);
      if (packages.length > 0) {
        return { detected: true, type: "lerna", packages };
      }
    } catch { /* ignore */ }
  }

  // Check nx.json
  if (fs.existsSync(path.join(root, "nx.json"))) {
    // Nx projects can be in various locations — check common patterns
    const packages = resolveWorkspaceGlobs(
      ["packages/*", "apps/*", "libs/*"],
      root
    );
    if (packages.length > 0) {
      return { detected: true, type: "nx", packages };
    }
  }

  // Check turbo.json
  if (fs.existsSync(path.join(root, "turbo.json"))) {
    // Turbo uses the same workspace config as npm/yarn/pnpm
    // If we got here, package.json workspaces didn't match — check common patterns
    const packages = resolveWorkspaceGlobs(
      ["packages/*", "apps/*"],
      root
    );
    if (packages.length > 0) {
      return { detected: true, type: "turbo", packages };
    }
  }

  return { detected: false, packages: [] };
}

/**
 * Parse pnpm-workspace.yaml to extract package patterns.
 * Simple YAML parsing — only handles the packages: array.
 */
function parsePnpmWorkspace(filePath: string, root: string): string[] {
  try {
    const content = fs.readFileSync(filePath, "utf-8");
    const patterns: string[] = [];

    // Match packages: array entries (simple YAML parsing)
    let inPackages = false;
    for (const line of content.split("\n")) {
      const trimmed = line.trim();

      if (trimmed === "packages:" || trimmed.startsWith("packages:")) {
        inPackages = true;
        // Check for inline array: packages: ["packages/*"]
        const inlineMatch = trimmed.match(/packages:\s*\[([^\]]+)\]/);
        if (inlineMatch) {
          const items = inlineMatch[1].split(",").map((s) =>
            s.trim().replace(/^['"]|['"]$/g, "")
          );
          patterns.push(...items.filter(Boolean));
          inPackages = false;
        }
        continue;
      }

      if (inPackages) {
        if (trimmed.startsWith("- ")) {
          const pattern = trimmed
            .slice(2)
            .trim()
            .replace(/^['"]|['"]$/g, "");
          if (pattern) patterns.push(pattern);
        } else if (trimmed && !trimmed.startsWith("#")) {
          // No longer in packages array
          inPackages = false;
        }
      }
    }

    return resolveWorkspaceGlobs(patterns, root);
  } catch {
    return [];
  }
}

/**
 * Resolve workspace glob patterns to actual package directories.
 * Handles patterns like "packages/*", "apps/*", "libs/**".
 */
function resolveWorkspaceGlobs(patterns: string[], root: string): string[] {
  const packages: string[] = [];

  for (const pattern of patterns) {
    // Skip negation patterns
    if (pattern.startsWith("!")) continue;

    // Strip trailing /* or /** — we want the parent directory entries
    const cleanPattern = pattern.replace(/\/\*\*?$/, "");
    const parentDir = path.join(root, cleanPattern);

    if (pattern.endsWith("/*") || pattern.endsWith("/**")) {
      // Glob: list directories in the parent
      if (!fs.existsSync(parentDir)) continue;
      try {
        const entries = fs.readdirSync(parentDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          if (entry.name.startsWith(".") || entry.name === "node_modules") continue;

          const pkgDir = path.join(parentDir, entry.name);
          // Verify it's an actual package (has package.json)
          if (fs.existsSync(path.join(pkgDir, "package.json"))) {
            packages.push(pkgDir);
          }
        }
      } catch { /* ignore */ }
    } else {
      // Exact path
      const pkgDir = path.join(root, pattern);
      if (
        fs.existsSync(pkgDir) &&
        fs.existsSync(path.join(pkgDir, "package.json"))
      ) {
        packages.push(pkgDir);
      }
    }
  }

  return packages;
}
