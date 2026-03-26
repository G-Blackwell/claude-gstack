#!/usr/bin/env bun
/**
 * scan-imports.ts — AST-powered import graph scanner for /oracle scan
 *
 * Uses TypeScript's compiler API to build a real import graph from the
 * project's source files. Resolves path aliases, barrel files, re-exports,
 * and dynamic imports.
 *
 * Usage:
 *   bun run ~/.claude/skills/gstack/oracle/bin/scan-imports.ts [--project tsconfig.json] [--root .]
 *
 * Output: JSON dependency graph to stdout
 *
 * Named constants from the design doc:
 *   BASE_BUDGET              = 3000  (source lines per inventory session)
 *   TOKEN_RATIO_MAP_TO_SOURCE = 3
 *   EASY_THRESHOLD           = 800
 *   MEDIUM_THRESHOLD         = 2500
 *   MEGA_TRACE_DEPTH_CAP     = 4
 *   INTERESTING_IMPORT_MIN_LINES = 30
 *   EASY_MAX_DEPTH           = 2
 *   EASY_MAX_FILES           = 10
 *   MEDIUM_MAX_DEPTH         = 3
 *   MEDIUM_MAX_FILES         = 20
 */

import * as ts from "typescript";
import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";

// ─── Constants ──────────────────────────────────────────────────────────────
const BASE_BUDGET = 3000;
const TOKEN_RATIO_MAP_TO_SOURCE = 3;
const EASY_THRESHOLD = 800;
const MEDIUM_THRESHOLD = 2500;
const MEGA_TRACE_DEPTH_CAP = 4;

// ─── CLI Args ───────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
let tsconfigPath = "tsconfig.json";
let projectRoot = ".";

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--project" && args[i + 1]) {
    tsconfigPath = args[++i];
  } else if (args[i] === "--root" && args[i + 1]) {
    projectRoot = args[++i];
  }
}

projectRoot = path.resolve(projectRoot);
tsconfigPath = path.resolve(projectRoot, tsconfigPath);

// ─── Interfaces ─────────────────────────────────────────────────────────────
interface FileNode {
  lines: number;
  content_hash: string;
  imports: string[];
  unresolved_imports: UnresolvedImport[];
}

interface UnresolvedImport {
  specifier: string;
  reason: string;
}

interface RouteEntry {
  path: string;
  type: "page" | "api" | "worker";
  page_file: string;
  branch_lines: number;
  branch_files: number;
  branch_depth: number;
  trace_depth_cap?: number;
  classification: "easy" | "medium" | "hard" | "mega" | "unknown";
  session_slots: number;
  status: "not_started" | "partial" | "complete";
}

interface CircularDep {
  files: string[];
  severity: "high" | "medium" | "low";
  cycle_length: number;
}

interface DeadFile {
  file: string;
  confidence: "high" | "medium" | "low";
  lines: number;
}

interface ScanManifest {
  schema_version: number;
  scanned_at: string;
  project: string;
  total_files: number;
  total_lines: number;
  routes: RouteEntry[];
  circular_deps: CircularDep[];
  dead_files: DeadFile[];
  unresolved_imports: { file: string; import: string; reason: string }[];
  skipped_files: { file: string; reason: string }[];
  import_graph: Record<string, FileNode>;
  estimated_sessions: {
    easy: number;
    medium: number;
    hard: number;
    mega: number;
    total_min: number;
    total_max: number;
  };
  content_hash: string;
}

// ─── Vite Alias Parser ─────────────────────────────────────────────────────
// ts.createProgram resolves tsconfig paths, but Vite aliases defined in
// vite.config.ts need separate handling. Parse them and merge.
function parseViteAliases(root: string): Record<string, string> {
  const aliases: Record<string, string> = {};
  const viteConfigs = ["vite.config.ts", "vite.config.js", "vite.config.mts"];

  for (const name of viteConfigs) {
    const configPath = path.join(root, name);
    if (!fs.existsSync(configPath)) continue;

    const content = fs.readFileSync(configPath, "utf-8");
    // Match resolve.alias patterns like: { "@": path.resolve(..., "src") }
    // or { find: "@", replacement: ... }
    const aliasRegex =
      /['"](@[\w/-]*|~[\w/-]*)['"]\s*:\s*(?:path\.resolve\s*\([^)]*,\s*['"]([^'"]+)['"]\s*\)|['"]([^'"]+)['"])/g;
    let match: RegExpExecArray | null;
    while ((match = aliasRegex.exec(content)) !== null) {
      const alias = match[1];
      const target = match[2] || match[3];
      if (alias && target) {
        aliases[alias] = path.resolve(root, target);
      }
    }
    break; // only read the first config found
  }
  return aliases;
}

// ─── Framework Detection ────────────────────────────────────────────────────
type Framework =
  | "react-router"
  | "nextjs-pages"
  | "nextjs-app"
  | "nuxt"
  | "sveltekit"
  | "remix"
  | "astro"
  | "vue-router"
  | "file-based"
  | "unknown";

function detectFramework(root: string): Framework {
  // Next.js
  if (
    fs.existsSync(path.join(root, "next.config.js")) ||
    fs.existsSync(path.join(root, "next.config.ts")) ||
    fs.existsSync(path.join(root, "next.config.mjs"))
  ) {
    if (fs.existsSync(path.join(root, "app"))) return "nextjs-app";
    if (fs.existsSync(path.join(root, "pages"))) return "nextjs-pages";
    if (fs.existsSync(path.join(root, "src", "app"))) return "nextjs-app";
    if (fs.existsSync(path.join(root, "src", "pages"))) return "nextjs-pages";
    return "nextjs-pages"; // default
  }

  // Nuxt
  if (
    fs.existsSync(path.join(root, "nuxt.config.ts")) ||
    fs.existsSync(path.join(root, "nuxt.config.js"))
  ) {
    return "nuxt";
  }

  // SvelteKit
  if (
    fs.existsSync(path.join(root, "svelte.config.js")) ||
    fs.existsSync(path.join(root, "svelte.config.ts"))
  ) {
    return "sveltekit";
  }

  // Remix
  if (
    fs.existsSync(path.join(root, "remix.config.js")) ||
    fs.existsSync(path.join(root, "remix.config.ts"))
  ) {
    return "remix";
  }

  // Astro
  if (
    fs.existsSync(path.join(root, "astro.config.mjs")) ||
    fs.existsSync(path.join(root, "astro.config.ts"))
  ) {
    return "astro";
  }

  // React Router — check for router imports in src/
  const srcDir = path.join(root, "src");
  if (fs.existsSync(srcDir)) {
    const routerFiles = [
      "App.tsx",
      "App.jsx",
      "router.tsx",
      "router.ts",
      "routes.tsx",
      "routes.ts",
      "main.tsx",
      "main.ts",
    ];
    for (const f of routerFiles) {
      const fp = path.join(srcDir, f);
      if (fs.existsSync(fp)) {
        const content = fs.readFileSync(fp, "utf-8");
        if (
          content.includes("react-router") ||
          content.includes("createBrowserRouter") ||
          content.includes("BrowserRouter")
        ) {
          return "react-router";
        }
        if (
          content.includes("vue-router") ||
          content.includes("createRouter")
        ) {
          return "vue-router";
        }
      }
    }
  }

  // File-based (Vite plugin pages)
  if (
    fs.existsSync(path.join(root, "src", "pages")) &&
    (fs.existsSync(path.join(root, "vite.config.ts")) ||
      fs.existsSync(path.join(root, "vite.config.js")))
  ) {
    return "file-based";
  }

  return "unknown";
}

// ─── Route Discovery ────────────────────────────────────────────────────────
interface DiscoveredRoute {
  routePath: string;
  type: "page" | "api" | "worker";
  pageFile: string;
}

function discoverRoutes(
  root: string,
  framework: Framework
): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];

  switch (framework) {
    case "react-router":
      routes.push(...discoverReactRouterRoutes(root));
      break;
    case "nextjs-pages":
      routes.push(...discoverFileBasedRoutes(root, "pages", true));
      break;
    case "nextjs-app":
      routes.push(...discoverNextAppRoutes(root));
      break;
    case "nuxt":
      routes.push(...discoverFileBasedRoutes(root, "pages", false));
      break;
    case "sveltekit":
      routes.push(
        ...discoverFileBasedRoutes(root, path.join("src", "routes"), false)
      );
      break;
    case "remix":
      routes.push(
        ...discoverFileBasedRoutes(root, path.join("app", "routes"), false)
      );
      break;
    case "astro":
      routes.push(
        ...discoverFileBasedRoutes(root, path.join("src", "pages"), false)
      );
      break;
    case "vue-router":
      routes.push(...discoverReactRouterRoutes(root)); // similar pattern
      break;
    case "file-based":
      routes.push(
        ...discoverFileBasedRoutes(root, path.join("src", "pages"), false)
      );
      break;
    case "unknown":
      // Fallback: look for common page directories
      for (const dir of [
        "src/pages",
        "pages",
        "src/views",
        "src/screens",
        "app",
      ]) {
        const d = path.join(root, dir);
        if (fs.existsSync(d)) {
          routes.push(...discoverFileBasedRoutes(root, dir, false));
          break;
        }
      }
      break;
  }

  // Discover API routes and workers
  routes.push(...discoverApiRoutes(root));
  routes.push(...discoverWorkers(root));

  return routes;
}

function discoverReactRouterRoutes(root: string): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];
  const srcDir = path.join(root, "src");
  if (!fs.existsSync(srcDir)) return routes;

  const routerFiles = [
    "App.tsx",
    "App.jsx",
    "router.tsx",
    "router.ts",
    "routes.tsx",
    "routes.ts",
  ];

  for (const f of routerFiles) {
    const fp = path.join(srcDir, f);
    if (!fs.existsSync(fp)) continue;

    const content = fs.readFileSync(fp, "utf-8");
    // Match Route path="..." patterns
    const routeRegex =
      /path:\s*['"]([^'"]+)['"]|path=\s*['"]([^'"]+)['"]/g;
    let match: RegExpExecArray | null;
    while ((match = routeRegex.exec(content)) !== null) {
      const routePath = match[1] || match[2];
      if (!routePath || routePath === "*") continue;

      // Try to find the page file from lazy import or element reference
      const pageFile = findPageFileForRoute(content, routePath, srcDir);
      if (pageFile) {
        routes.push({
          routePath: routePath.startsWith("/")
            ? routePath
            : `/${routePath}`,
          type: "page",
          pageFile: path.relative(root, pageFile),
        });
      }
    }

    if (routes.length > 0) break;
  }

  return routes;
}

function findPageFileForRoute(
  routerContent: string,
  routePath: string,
  srcDir: string
): string | null {
  // Look for lazy(() => import("./pages/SomePage")) or similar
  const routeName = routePath
    .replace(/^\//, "")
    .replace(/[/:*]/g, "")
    .replace(/-/g, "");
  const pagesDir = path.join(srcDir, "pages");
  if (!fs.existsSync(pagesDir)) return null;

  // Try common patterns
  const candidates = [
    `${routeName}.tsx`,
    `${routeName}.jsx`,
    `${routeName}.ts`,
    `${routeName[0]?.toUpperCase()}${routeName.slice(1)}.tsx`,
    `${routeName[0]?.toUpperCase()}${routeName.slice(1)}.jsx`,
  ];

  for (const c of candidates) {
    const fp = path.join(pagesDir, c);
    if (fs.existsSync(fp)) return fp;
  }

  // Try reading all files in pages dir and finding a match
  try {
    const files = fs.readdirSync(pagesDir);
    for (const f of files) {
      if (f.toLowerCase().includes(routeName.toLowerCase())) {
        return path.join(pagesDir, f);
      }
    }
  } catch {
    // ignore
  }

  return null;
}

function discoverFileBasedRoutes(
  root: string,
  dir: string,
  isNextPages: boolean
): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];
  const fullDir = path.join(root, dir);
  if (!fs.existsSync(fullDir)) {
    // Also check under src/
    const srcDir = path.join(root, "src", dir);
    if (!fs.existsSync(srcDir)) return routes;
    return discoverFileBasedRoutesRecursive(root, srcDir, "/", isNextPages);
  }
  return discoverFileBasedRoutesRecursive(root, fullDir, "/", isNextPages);
}

function discoverFileBasedRoutesRecursive(
  root: string,
  dir: string,
  prefix: string,
  isNextPages: boolean
): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return routes;
  }

  for (const entry of entries) {
    if (entry.name.startsWith("_") || entry.name.startsWith(".")) continue;

    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      // [param] → :param, [[...slug]] → *slug
      let segment = entry.name
        .replace(/^\[\.\.\.(.+)\]$/, "*$1")
        .replace(/^\[(.+)\]$/, ":$1");
      routes.push(
        ...discoverFileBasedRoutesRecursive(
          root,
          fullPath,
          `${prefix}${segment}/`,
          isNextPages
        )
      );
    } else if (/\.(tsx?|jsx?|svelte|astro|vue)$/.test(entry.name)) {
      // Skip API routes in Next.js pages dir
      if (isNextPages && dir.includes("/api")) {
        routes.push({
          routePath: `API:${prefix}${entry.name.replace(/\.(tsx?|jsx?|svelte|astro|vue)$/, "")}`,
          type: "api",
          pageFile: path.relative(root, fullPath),
        });
        continue;
      }

      let routeName = entry.name.replace(/\.(tsx?|jsx?|svelte|astro|vue)$/, "");
      if (routeName === "index" || routeName === "page" || routeName === "+page") {
        routeName = "";
      }
      // [param] → :param
      routeName = routeName
        .replace(/^\[\.\.\.(.+)\]$/, "*$1")
        .replace(/^\[(.+)\]$/, ":$1");

      const routePath = `${prefix}${routeName}`.replace(/\/+$/, "") || "/";
      routes.push({
        routePath,
        type: "page",
        pageFile: path.relative(root, fullPath),
      });
    }
  }

  return routes;
}

function discoverNextAppRoutes(root: string): DiscoveredRoute[] {
  const appDir =
    fs.existsSync(path.join(root, "app"))
      ? path.join(root, "app")
      : path.join(root, "src", "app");
  if (!fs.existsSync(appDir)) return [];
  return discoverNextAppRoutesRecursive(root, appDir, "/");
}

function discoverNextAppRoutesRecursive(
  root: string,
  dir: string,
  prefix: string
): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return routes;
  }

  for (const entry of entries) {
    if (entry.name.startsWith("_") || entry.name.startsWith(".")) continue;

    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      // Route groups (parentheses) don't add segments
      if (entry.name.startsWith("(") && entry.name.endsWith(")")) {
        routes.push(
          ...discoverNextAppRoutesRecursive(root, fullPath, prefix)
        );
      } else {
        let segment = entry.name
          .replace(/^\[\.\.\.(.+)\]$/, "*$1")
          .replace(/^\[(.+)\]$/, ":$1");
        routes.push(
          ...discoverNextAppRoutesRecursive(
            root,
            fullPath,
            `${prefix}${segment}/`
          )
        );
      }
    } else if (
      entry.name === "page.tsx" ||
      entry.name === "page.jsx" ||
      entry.name === "page.ts" ||
      entry.name === "page.js"
    ) {
      const routePath = prefix.replace(/\/+$/, "") || "/";
      routes.push({
        routePath,
        type: "page",
        pageFile: path.relative(root, fullPath),
      });
    } else if (
      entry.name === "route.tsx" ||
      entry.name === "route.ts" ||
      entry.name === "route.js"
    ) {
      routes.push({
        routePath: `API:${prefix.replace(/\/+$/, "") || "/"}`,
        type: "api",
        pageFile: path.relative(root, fullPath),
      });
    }
  }

  return routes;
}

function discoverApiRoutes(root: string): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];
  // Supabase Edge Functions
  const edgeFnDir = path.join(root, "supabase", "functions");
  if (fs.existsSync(edgeFnDir)) {
    try {
      const entries = fs.readdirSync(edgeFnDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith("_")) continue;
        const indexFile = path.join(edgeFnDir, entry.name, "index.ts");
        if (fs.existsSync(indexFile)) {
          routes.push({
            routePath: `API:/functions/${entry.name}`,
            type: "api",
            pageFile: path.relative(root, indexFile),
          });
        }
      }
    } catch {
      // ignore
    }
  }
  return routes;
}

function discoverWorkers(root: string): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];
  const workerDirs = ["src/workers", "src/jobs", "src/cron", "src/webhooks"];
  for (const dir of workerDirs) {
    const fullDir = path.join(root, dir);
    if (!fs.existsSync(fullDir)) continue;
    try {
      const files = fs.readdirSync(fullDir);
      for (const f of files) {
        if (!/\.(tsx?|jsx?)$/.test(f)) continue;
        routes.push({
          routePath: `WORKER:/${dir.split("/").pop()}/${f.replace(/\.(tsx?|jsx?)$/, "")}`,
          type: "worker",
          pageFile: path.relative(root, path.join(fullDir, f)),
        });
      }
    } catch {
      // ignore
    }
  }
  return routes;
}

// ─── Import Graph Construction ──────────────────────────────────────────────
function buildImportGraph(
  root: string,
  configPath: string,
  viteAliases: Record<string, string>
): {
  graph: Record<string, FileNode>;
  skippedFiles: { file: string; reason: string }[];
} {
  const graph: Record<string, FileNode> = {};
  const skippedFiles: { file: string; reason: string }[] = [];

  // Parse tsconfig
  let compilerOptions: ts.CompilerOptions = {};
  let fileNames: string[] = [];

  if (fs.existsSync(configPath)) {
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    if (!configFile.error) {
      const parsed = ts.parseJsonConfigFileContent(
        configFile.config,
        ts.sys,
        root
      );
      compilerOptions = parsed.options;
      fileNames = parsed.fileNames;
    }
  }

  if (fileNames.length === 0) {
    // Fallback: find all .ts/.tsx files
    fileNames = findTsFiles(root);
  }

  // Merge Vite aliases into compiler options paths
  if (Object.keys(viteAliases).length > 0) {
    const existingPaths = compilerOptions.paths || {};
    for (const [alias, target] of Object.entries(viteAliases)) {
      const relTarget = path.relative(compilerOptions.baseUrl || root, target);
      const key = `${alias}/*`;
      if (!existingPaths[key]) {
        existingPaths[key] = [`${relTarget}/*`];
      }
      // Also add exact match
      const exactKey = alias;
      if (!existingPaths[exactKey]) {
        existingPaths[exactKey] = [`${relTarget}/index`];
      }
    }
    compilerOptions.paths = existingPaths;
    if (!compilerOptions.baseUrl) {
      compilerOptions.baseUrl = root;
    }
  }

  // Create program
  const program = ts.createProgram(fileNames, compilerOptions);
  const checker = program.getTypeChecker();

  for (const sourceFile of program.getSourceFiles()) {
    // Skip node_modules and declaration files
    const filePath = sourceFile.fileName;
    if (filePath.includes("node_modules") || filePath.endsWith(".d.ts"))
      continue;

    const relPath = path.relative(root, filePath);
    if (relPath.startsWith("..")) continue; // outside project

    const content = sourceFile.getFullText();
    const lines = content.split("\n").length;
    const contentHash = crypto
      .createHash("sha256")
      .update(content)
      .digest("hex")
      .substring(0, 12);

    const imports: string[] = [];
    const unresolvedImports: UnresolvedImport[] = [];

    // Walk the AST for import declarations
    ts.forEachChild(sourceFile, function visit(node) {
      // import ... from "..."
      if (ts.isImportDeclaration(node) && node.moduleSpecifier) {
        const specifier = (node.moduleSpecifier as ts.StringLiteral).text;
        resolveAndAddImport(
          specifier,
          sourceFile,
          root,
          program,
          imports,
          unresolvedImports
        );
      }

      // export ... from "..."
      if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
        const specifier = (node.moduleSpecifier as ts.StringLiteral).text;
        resolveAndAddImport(
          specifier,
          sourceFile,
          root,
          program,
          imports,
          unresolvedImports
        );
      }

      // Dynamic import: import("...")
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length === 1
      ) {
        const arg = node.arguments[0];
        if (ts.isStringLiteral(arg)) {
          resolveAndAddImport(
            arg.text,
            sourceFile,
            root,
            program,
            imports,
            unresolvedImports
          );
        } else {
          // Dynamic variable path — can't resolve
          const text = arg.getText(sourceFile);
          unresolvedImports.push({
            specifier: `import(${text})`,
            reason: "dynamic_variable_path",
          });
        }
      }

      // require("...")
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length === 1
      ) {
        const arg = node.arguments[0];
        if (ts.isStringLiteral(arg)) {
          resolveAndAddImport(
            arg.text,
            sourceFile,
            root,
            program,
            imports,
            unresolvedImports
          );
        } else {
          unresolvedImports.push({
            specifier: `require(${arg.getText(sourceFile)})`,
            reason: "dynamic_variable_path",
          });
        }
      }

      ts.forEachChild(node, visit);
    });

    graph[relPath] = {
      lines,
      content_hash: contentHash,
      imports: [...new Set(imports)],
      unresolved_imports: unresolvedImports,
    };
  }

  return { graph, skippedFiles };
}

function resolveAndAddImport(
  specifier: string,
  sourceFile: ts.SourceFile,
  root: string,
  program: ts.Program,
  imports: string[],
  unresolvedImports: UnresolvedImport[]
): void {
  // Skip bare package imports (no relative path, no alias)
  if (
    !specifier.startsWith(".") &&
    !specifier.startsWith("/") &&
    !specifier.startsWith("@/") &&
    !specifier.startsWith("~/")
  ) {
    // Check if it resolves to a project file (alias)
    const resolved = ts.resolveModuleName(
      specifier,
      sourceFile.fileName,
      program.getCompilerOptions(),
      ts.sys
    );
    if (resolved.resolvedModule && !resolved.resolvedModule.isExternalLibraryImport) {
      const relPath = path.relative(root, resolved.resolvedModule.resolvedFileName);
      if (!relPath.startsWith("..") && !relPath.includes("node_modules")) {
        imports.push(relPath);
      }
    }
    return;
  }

  const resolved = ts.resolveModuleName(
    specifier,
    sourceFile.fileName,
    program.getCompilerOptions(),
    ts.sys
  );

  if (resolved.resolvedModule) {
    if (resolved.resolvedModule.isExternalLibraryImport) return;
    const relPath = path.relative(root, resolved.resolvedModule.resolvedFileName);
    if (!relPath.startsWith("..") && !relPath.includes("node_modules")) {
      imports.push(relPath);
    }
  } else {
    unresolvedImports.push({
      specifier,
      reason: "module_not_found",
    });
  }
}

function findTsFiles(dir: string, depth = 0): string[] {
  if (depth > 8) return [];
  const files: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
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
    )
      continue;

    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...findTsFiles(full, depth + 1));
    } else if (/\.(tsx?|jsx?)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      files.push(full);
    }
  }
  return files;
}

// ─── Branch Construction ────────────────────────────────────────────────────
function buildBranch(
  pageFile: string,
  graph: Record<string, FileNode>,
  root: string
): { totalLines: number; fileCount: number; maxDepth: number; files: Set<string> } {
  const visited = new Set<string>();
  let maxDepth = 0;

  function traverse(file: string, depth: number): void {
    if (visited.has(file)) return;
    visited.add(file);
    if (depth > maxDepth) maxDepth = depth;

    const node = graph[file];
    if (!node) return;

    for (const imp of node.imports) {
      traverse(imp, depth + 1);
    }
  }

  traverse(pageFile, 0);

  let totalLines = 0;
  for (const f of visited) {
    totalLines += graph[f]?.lines || 0;
  }

  return { totalLines, fileCount: visited.size, maxDepth, files: visited };
}

// ─── Tarjan's SCC (Circular Dependency Detection) ───────────────────────────
function findCircularDeps(graph: Record<string, FileNode>): CircularDep[] {
  const indices = new Map<string, number>();
  const lowlinks = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];
  let index = 0;

  function strongconnect(v: string): void {
    indices.set(v, index);
    lowlinks.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    const node = graph[v];
    if (node) {
      for (const w of node.imports) {
        if (!graph[w]) continue; // external or missing
        if (!indices.has(w)) {
          strongconnect(w);
          lowlinks.set(v, Math.min(lowlinks.get(v)!, lowlinks.get(w)!));
        } else if (onStack.has(w)) {
          lowlinks.set(v, Math.min(lowlinks.get(v)!, indices.get(w)!));
        }
      }
    }

    if (lowlinks.get(v) === indices.get(v)) {
      const scc: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      if (scc.length > 1) {
        sccs.push(scc);
      }
    }
  }

  for (const v of Object.keys(graph)) {
    if (!indices.has(v)) {
      strongconnect(v);
    }
  }

  return sccs.map((scc) => {
    const len = scc.length;
    let severity: "high" | "medium" | "low";
    if (len <= 2) severity = "high";
    else if (len <= 4) severity = "medium";
    else severity = "low";
    return { files: scc, severity, cycle_length: len };
  });
}

// ─── Dead Code Detection ────────────────────────────────────────────────────
function findDeadFiles(
  graph: Record<string, FileNode>,
  routes: DiscoveredRoute[],
  root: string
): DeadFile[] {
  // Reachability roots: route page files + entry points
  const roots = new Set<string>();

  for (const r of routes) {
    roots.add(r.pageFile);
  }

  // Add common entry points
  const entryPatterns = [
    "src/main.ts",
    "src/main.tsx",
    "src/index.ts",
    "src/index.tsx",
    "src/App.ts",
    "src/App.tsx",
    "src/app.ts",
    "src/app.tsx",
  ];
  for (const p of entryPatterns) {
    if (graph[p]) roots.add(p);
  }

  // Also add vite/config files
  for (const f of Object.keys(graph)) {
    if (
      f.includes("vite.config") ||
      f.includes("tailwind.config") ||
      f.includes("postcss.config")
    ) {
      roots.add(f);
    }
  }

  // BFS reachability
  const reachable = new Set<string>();
  const queue = [...roots];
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

  // Exclusion patterns
  const isExcluded = (f: string): boolean =>
    f.includes("__tests__") ||
    f.includes(".test.") ||
    f.includes(".spec.") ||
    f.includes(".stories.") ||
    f.includes(".config.") ||
    f.includes("supabase/") ||
    f.includes(".storybook/");

  const deadFiles: DeadFile[] = [];
  for (const [file, node] of Object.entries(graph)) {
    if (reachable.has(file)) continue;
    if (isExcluded(file)) continue;

    // Determine confidence
    const importedByAnyone = Object.values(graph).some((n) =>
      n.imports.includes(file)
    );
    let confidence: "high" | "medium" | "low";
    if (!importedByAnyone) {
      confidence = "high";
    } else {
      // Check if imported only by other dead or excluded files
      const importers = Object.entries(graph)
        .filter(([, n]) => n.imports.includes(file))
        .map(([f]) => f);
      const allImportersDeadOrExcluded = importers.every(
        (i) => !reachable.has(i) || isExcluded(i)
      );
      confidence = allImportersDeadOrExcluded ? "medium" : "low";
    }

    deadFiles.push({ file, confidence, lines: node.lines });
  }

  return deadFiles;
}

// ─── Git Frequency Sort ─────────────────────────────────────────────────────
function getGitFrequency(
  root: string,
  routes: RouteEntry[],
  graph: Record<string, FileNode>
): Map<string, number> {
  const freqMap = new Map<string, number>();

  try {
    const result = Bun.spawnSync(
      ["git", "log", "--since=30.days", "--name-only", "--format="],
      { cwd: root }
    );
    const output = result.stdout.toString();
    const fileCounts = new Map<string, number>();

    for (const line of output.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      fileCounts.set(trimmed, (fileCounts.get(trimmed) || 0) + 1);
    }

    // For each route, sum commit counts of all files in its branch
    for (const route of routes) {
      const branch = buildBranch(route.page_file, graph, root);
      let totalCommits = 0;
      for (const f of branch.files) {
        totalCommits += fileCounts.get(f) || 0;
      }
      freqMap.set(route.path, totalCommits);
    }
  } catch {
    // Git not available or no history
  }

  return freqMap;
}

// ─── Classification ─────────────────────────────────────────────────────────
function classify(branchLines: number): "easy" | "medium" | "hard" | "mega" {
  if (branchLines < EASY_THRESHOLD) return "easy";
  if (branchLines < MEDIUM_THRESHOLD) return "medium";
  if (branchLines <= BASE_BUDGET) return "hard";
  return "mega";
}

// ─── Session Estimation ─────────────────────────────────────────────────────
function estimateSessions(routes: RouteEntry[]): ScanManifest["estimated_sessions"] {
  const tiers = { easy: 0, medium: 0, hard: 0, mega: 0 };

  for (const r of routes) {
    if (r.classification === "unknown") continue;
    tiers[r.classification] += r.session_slots;
  }

  const easy = Math.ceil(tiers.easy);
  const medium = Math.ceil(tiers.medium);
  const hard = Math.ceil(tiers.hard);
  const mega = Math.ceil(tiers.mega);
  const totalMax = easy + medium + hard + mega;
  const totalMin = Math.floor(totalMax * 0.7);

  return { easy, medium, hard, mega, total_min: totalMin, total_max: totalMax };
}

// ─── Main ───────────────────────────────────────────────────────────────────
function main(): void {
  // Validate prerequisites
  if (!fs.existsSync(tsconfigPath)) {
    console.error(
      `Warning: No tsconfig.json found at ${tsconfigPath} — import aliases won't be resolved.`
    );
  }

  const projectName = path.basename(projectRoot);

  // Detect framework
  const framework = detectFramework(projectRoot);

  // Parse Vite aliases
  const viteAliases = parseViteAliases(projectRoot);

  // Build import graph
  const { graph, skippedFiles } = buildImportGraph(
    projectRoot,
    tsconfigPath,
    viteAliases
  );

  // Discover routes
  const discoveredRoutes = discoverRoutes(projectRoot, framework);

  // Build route entries with branch analysis
  const routes: RouteEntry[] = [];
  for (const dr of discoveredRoutes) {
    if (!graph[dr.pageFile]) {
      // Page file not in the graph — possibly not TS
      routes.push({
        path: dr.routePath,
        type: dr.type,
        page_file: dr.pageFile,
        branch_lines: 0,
        branch_files: 0,
        branch_depth: 0,
        classification: "unknown",
        session_slots: 0,
        status: "not_started",
      });
      continue;
    }

    const branch = buildBranch(dr.pageFile, graph, projectRoot);
    const classification = classify(branch.totalLines);

    const entry: RouteEntry = {
      path: dr.routePath,
      type: dr.type,
      page_file: dr.pageFile,
      branch_lines: branch.totalLines,
      branch_files: branch.fileCount,
      branch_depth: branch.maxDepth,
      classification,
      session_slots: Math.round((branch.totalLines / BASE_BUDGET) * 100) / 100,
      status: "not_started",
    };

    if (classification === "mega") {
      entry.trace_depth_cap = MEGA_TRACE_DEPTH_CAP;
    }

    routes.push(entry);
  }

  // Sort: easy first, within same tier by git frequency (descending), tiebreak by branch_lines (ascending)
  const gitFreq = getGitFrequency(projectRoot, routes, graph);
  const tierOrder = { easy: 0, medium: 1, hard: 2, mega: 3, unknown: 4 };

  routes.sort((a, b) => {
    const tierDiff = tierOrder[a.classification] - tierOrder[b.classification];
    if (tierDiff !== 0) return tierDiff;
    const freqDiff =
      (gitFreq.get(b.path) || 0) - (gitFreq.get(a.path) || 0);
    if (freqDiff !== 0) return freqDiff;
    return a.branch_lines - b.branch_lines;
  });

  // Circular dependency detection (Tarjan's SCC)
  const circularDeps = findCircularDeps(graph);

  // Dead code detection
  const deadFiles = findDeadFiles(graph, discoveredRoutes, projectRoot);

  // Collect unresolved imports
  const allUnresolved: ScanManifest["unresolved_imports"] = [];
  for (const [file, node] of Object.entries(graph)) {
    for (const u of node.unresolved_imports) {
      allUnresolved.push({
        file,
        import: u.specifier,
        reason: u.reason,
      });
    }
  }

  // Calculate totals
  let totalLines = 0;
  for (const node of Object.values(graph)) {
    totalLines += node.lines;
  }

  // Compute overall content hash
  const hashInput = Object.entries(graph)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([f, n]) => `${f}:${n.content_hash}`)
    .join("\n");
  const contentHash = crypto
    .createHash("sha256")
    .update(hashInput)
    .digest("hex")
    .substring(0, 16);

  // Build manifest
  const manifest: ScanManifest = {
    schema_version: 1,
    scanned_at: new Date().toISOString(),
    project: projectName,
    total_files: Object.keys(graph).length,
    total_lines: totalLines,
    routes,
    circular_deps: circularDeps,
    dead_files: deadFiles.filter((d) => d.confidence === "high"),
    unresolved_imports: allUnresolved,
    skipped_files: skippedFiles,
    import_graph: graph,
    estimated_sessions: estimateSessions(routes),
    content_hash: contentHash,
  };

  // Output to stdout
  console.log(JSON.stringify(manifest, null, 2));
}

main();
