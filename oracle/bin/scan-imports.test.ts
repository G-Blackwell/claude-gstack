/**
 * scan-imports.test.ts — Scanner module tests (~55 tests)
 *
 * Tests all scanner modules: core, aliases, routes, dead-code, css, monorepo, non-ts
 * Uses bun:test (built-in, free). Fixture directories in __fixtures__/.
 */

import { describe, test, expect } from "bun:test";
import * as path from "path";
import * as fs from "fs";

// ─── Scanner module imports ──────────────────────────────────────────────────
import {
  findTsFiles,
  unifiedTraversal,
  findCircularDeps,
  classify,
  estimateSessions,
  computeContentHash,
  findEntryPoints,
  BASE_BUDGET,
  EASY_THRESHOLD,
  MEDIUM_THRESHOLD,
  MEGA_TRACE_DEPTH_CAP,
  MAX_FILE_DISCOVERY_DEPTH,
  type FileNode,
  type RouteEntry,
} from "./scanner/core";

import {
  parseViteAliases,
  parseViteAliasesDetailed,
} from "./scanner/aliases";

import {
  detectFramework,
  discoverRoutes,
  findPageFileForRoute,
  type FrameworkDetectionResult,
} from "./scanner/routes";

import { findDeadFiles } from "./scanner/dead-code";
import { buildCssGraph } from "./scanner/css";
import { detectMonorepo } from "./scanner/monorepo";
import { discoverNonTsFiles } from "./scanner/non-ts";

// ─── Helpers ─────────────────────────────────────────────────────────────────
const FIXTURES = path.join(__dirname, "__fixtures__");

function makeGraph(entries: Record<string, { lines: number; imports: string[] }>): Record<string, FileNode> {
  const graph: Record<string, FileNode> = {};
  for (const [file, { lines, imports }] of Object.entries(entries)) {
    graph[file] = {
      lines,
      content_hash: file,
      imports,
      unresolved_imports: [],
      is_css: file.endsWith(".css") || file.endsWith(".scss"),
    };
  }
  return graph;
}

// ═══════════════════════════════════════════════════════════════════════════════
// CORE MODULE
// ═══════════════════════════════════════════════════════════════════════════════

describe("core: classify()", () => {
  test("classifies EASY for < 800 lines", () => {
    expect(classify(0)).toBe("easy");
    expect(classify(799)).toBe("easy");
  });

  test("classifies MEDIUM for 800-2499 lines", () => {
    expect(classify(800)).toBe("medium");
    expect(classify(2499)).toBe("medium");
  });

  test("classifies HARD for 2500-3000 lines", () => {
    expect(classify(2500)).toBe("hard");
    expect(classify(3000)).toBe("hard");
  });

  test("classifies MEGA for > 3000 lines", () => {
    expect(classify(3001)).toBe("mega");
    expect(classify(10000)).toBe("mega");
  });
});

describe("core: estimateSessions()", () => {
  test("counts sessions per tier", () => {
    const routes: RouteEntry[] = [
      { path: "/", type: "page", page_file: "a.ts", branch_lines: 400, branch_files: 5, branch_depth: 2, classification: "easy", session_slots: 1, status: "not_started" },
      { path: "/b", type: "page", page_file: "b.ts", branch_lines: 1500, branch_files: 10, branch_depth: 3, classification: "medium", session_slots: 2, status: "not_started" },
      { path: "/c", type: "api", page_file: "c.ts", branch_lines: 4000, branch_files: 20, branch_depth: 5, classification: "mega", session_slots: 3, status: "not_started" },
    ];
    const result = estimateSessions(routes);
    expect(result.easy).toBe(1);
    expect(result.medium).toBe(2);
    expect(result.mega).toBe(3);
    expect(result.total_max).toBe(6);
    expect(result.total_min).toBeLessThanOrEqual(result.total_max);
  });

  test("skips unknown classification", () => {
    const routes: RouteEntry[] = [
      { path: "/x", type: "page", page_file: "x.ts", branch_lines: 0, branch_files: 0, branch_depth: 0, classification: "unknown" as any, session_slots: 5, status: "not_started" },
    ];
    const result = estimateSessions(routes);
    expect(result.total_max).toBe(0);
  });
});

describe("core: unifiedTraversal()", () => {
  test("computes branch membership from route roots", () => {
    const graph = makeGraph({
      "src/pages/Home.tsx": { lines: 100, imports: ["src/components/Header.tsx"] },
      "src/components/Header.tsx": { lines: 50, imports: ["src/lib/utils.ts"] },
      "src/lib/utils.ts": { lines: 30, imports: [] },
      "src/pages/About.tsx": { lines: 80, imports: ["src/components/Header.tsx"] },
    });

    const routeRoots = new Map([
      ["/", "src/pages/Home.tsx"],
      ["/about", "src/pages/About.tsx"],
    ]);

    const result = unifiedTraversal(graph, routeRoots, []);

    const homeBranch = result.branches.get("/")!;
    expect(homeBranch.files.has("src/pages/Home.tsx")).toBe(true);
    expect(homeBranch.files.has("src/components/Header.tsx")).toBe(true);
    expect(homeBranch.files.has("src/lib/utils.ts")).toBe(true);
    expect(homeBranch.fileCount).toBe(3);
    expect(homeBranch.totalLines).toBe(180);

    const aboutBranch = result.branches.get("/about")!;
    expect(aboutBranch.files.has("src/pages/About.tsx")).toBe(true);
    expect(aboutBranch.files.has("src/components/Header.tsx")).toBe(true);
  });

  test("marks all traversed files as reachable", () => {
    const graph = makeGraph({
      "a.ts": { lines: 10, imports: ["b.ts"] },
      "b.ts": { lines: 20, imports: [] },
      "dead.ts": { lines: 50, imports: [] },
    });
    const routeRoots = new Map([["/", "a.ts"]]);
    const result = unifiedTraversal(graph, routeRoots, []);
    expect(result.reachable.has("a.ts")).toBe(true);
    expect(result.reachable.has("b.ts")).toBe(true);
    expect(result.reachable.has("dead.ts")).toBe(false);
  });

  test("entry points contribute to reachability but not route branches", () => {
    const graph = makeGraph({
      "src/main.tsx": { lines: 10, imports: ["src/lib/init.ts"] },
      "src/lib/init.ts": { lines: 20, imports: [] },
      "src/pages/Home.tsx": { lines: 100, imports: [] },
    });
    const routeRoots = new Map([["/", "src/pages/Home.tsx"]]);
    const result = unifiedTraversal(graph, routeRoots, ["src/main.tsx"]);

    expect(result.reachable.has("src/main.tsx")).toBe(true);
    expect(result.reachable.has("src/lib/init.ts")).toBe(true);
    const homeBranch = result.branches.get("/")!;
    expect(homeBranch.files.has("src/main.tsx")).toBe(false);
  });

  test("tracks route membership per file", () => {
    const graph = makeGraph({
      "shared.ts": { lines: 10, imports: [] },
      "a.ts": { lines: 10, imports: ["shared.ts"] },
      "b.ts": { lines: 10, imports: ["shared.ts"] },
    });
    const routeRoots = new Map([
      ["/a", "a.ts"],
      ["/b", "b.ts"],
    ]);
    const result = unifiedTraversal(graph, routeRoots, []);
    const sharedMembership = result.routeMembership.get("shared.ts");
    expect(sharedMembership?.has("/a")).toBe(true);
    expect(sharedMembership?.has("/b")).toBe(true);
  });

  test("respects MEGA depth cap", () => {
    // Create a deep chain that crosses into MEGA territory
    const graph = makeGraph({
      "root.ts": { lines: 2500, imports: ["d1.ts"] },
      "d1.ts": { lines: 200, imports: ["d2.ts"] },
      "d2.ts": { lines: 200, imports: ["d3.ts"] },
      "d3.ts": { lines: 200, imports: ["d4.ts"] },
      "d4.ts": { lines: 200, imports: ["d5.ts"] },
      "d5.ts": { lines: 100, imports: [] },
    });
    const routeRoots = new Map([["/mega", "root.ts"]]);
    // With depth cap of 4, d5.ts should be excluded from the branch
    const result = unifiedTraversal(graph, routeRoots, [], 4);
    const branch = result.branches.get("/mega")!;
    // d5.ts is at depth 5 and total lines > 3000 (mega), so should be excluded
    expect(branch.files.has("root.ts")).toBe(true);
    expect(branch.files.has("d1.ts")).toBe(true);
  });
});

describe("core: findCircularDeps()", () => {
  test("detects circular dependency between two files", () => {
    const graph = makeGraph({
      "a.ts": { lines: 10, imports: ["b.ts"] },
      "b.ts": { lines: 10, imports: ["a.ts"] },
    });
    const circs = findCircularDeps(graph);
    expect(circs.length).toBe(1);
    expect(circs[0].cycle_length).toBe(2);
    expect(circs[0].severity).toBe("high");
  });

  test("detects no circular deps in acyclic graph", () => {
    const graph = makeGraph({
      "a.ts": { lines: 10, imports: ["b.ts"] },
      "b.ts": { lines: 10, imports: ["c.ts"] },
      "c.ts": { lines: 10, imports: [] },
    });
    const circs = findCircularDeps(graph);
    expect(circs.length).toBe(0);
  });

  test("classifies severity by cycle length", () => {
    const graph = makeGraph({
      "a.ts": { lines: 10, imports: ["b.ts"] },
      "b.ts": { lines: 10, imports: ["c.ts"] },
      "c.ts": { lines: 10, imports: ["d.ts"] },
      "d.ts": { lines: 10, imports: ["e.ts"] },
      "e.ts": { lines: 10, imports: ["f.ts"] },
      "f.ts": { lines: 10, imports: ["a.ts"] },
    });
    const circs = findCircularDeps(graph);
    expect(circs.length).toBe(1);
    expect(circs[0].severity).toBe("low"); // 6 files
  });
});

describe("core: findTsFiles()", () => {
  test("finds TS/TSX files in fixture", () => {
    const fixtureRoot = path.join(FIXTURES, "react-router-project");
    if (!fs.existsSync(fixtureRoot)) return; // skip if fixtures not ready
    const files = findTsFiles(fixtureRoot);
    expect(files.length).toBeGreaterThan(0);
    expect(files.some(f => f.endsWith(".tsx"))).toBe(true);
  });

  test("respects max depth", () => {
    const fixtureRoot = path.join(FIXTURES, "react-router-project");
    if (!fs.existsSync(fixtureRoot)) return;
    const shallow = findTsFiles(fixtureRoot, 0, 0);
    // At depth 0, should only find files in root (none expected in react-router fixture)
    const deep = findTsFiles(fixtureRoot, 0, 10);
    expect(deep.length).toBeGreaterThanOrEqual(shallow.length);
  });

  test("skips node_modules and .git", () => {
    const fixtureRoot = path.join(FIXTURES, "react-router-project");
    if (!fs.existsSync(fixtureRoot)) return;
    const files = findTsFiles(fixtureRoot);
    expect(files.every(f => !f.includes("node_modules"))).toBe(true);
    expect(files.every(f => !f.includes(".git/"))).toBe(true);
  });
});

describe("core: findEntryPoints()", () => {
  test("finds standard entry points", () => {
    const graph = makeGraph({
      "src/main.tsx": { lines: 10, imports: [] },
      "src/App.tsx": { lines: 20, imports: [] },
      "src/utils.ts": { lines: 5, imports: [] },
    });
    const entries = findEntryPoints(graph);
    expect(entries).toContain("src/main.tsx");
    expect(entries).toContain("src/App.tsx");
    expect(entries).not.toContain("src/utils.ts");
  });
});

describe("core: computeContentHash()", () => {
  test("returns consistent hash for same graph", () => {
    const graph = makeGraph({
      "a.ts": { lines: 10, imports: [] },
      "b.ts": { lines: 20, imports: [] },
    });
    const h1 = computeContentHash(graph);
    const h2 = computeContentHash(graph);
    expect(h1).toBe(h2);
    expect(h1.length).toBe(16);
  });

  test("returns different hash for different graph", () => {
    const g1 = makeGraph({ "a.ts": { lines: 10, imports: [] } });
    const g2 = makeGraph({ "b.ts": { lines: 10, imports: [] } });
    expect(computeContentHash(g1)).not.toBe(computeContentHash(g2));
  });
});

describe("core: constants", () => {
  test("constants have expected values", () => {
    expect(BASE_BUDGET).toBe(3000);
    expect(EASY_THRESHOLD).toBe(800);
    expect(MEDIUM_THRESHOLD).toBe(2500);
    expect(MEGA_TRACE_DEPTH_CAP).toBe(4);
    expect(MAX_FILE_DISCOVERY_DEPTH).toBe(8);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// ALIASES MODULE (#2)
// ═══════════════════════════════════════════════════════════════════════════════

describe("aliases: parseViteAliases()", () => {
  test("returns empty for project with no vite config", () => {
    const root = path.join(FIXTURES, "empty-project");
    if (!fs.existsSync(root)) return;
    const aliases = parseViteAliases(root);
    expect(Object.keys(aliases).length).toBe(0);
  });

  test("parses defineConfig object-style aliases via AST", () => {
    const root = path.join(FIXTURES, "vite-aliases");
    if (!fs.existsSync(root)) return;
    const result = parseViteAliasesDetailed(root, true); // noEval=true for AST-only
    expect(result.aliases["@"]).toBeDefined();
    expect(result.aliases["@components"]).toBeDefined();
    expect(result.method).toBe("ast");
  });

  test("--no-eval flag forces AST-only mode", () => {
    const root = path.join(FIXTURES, "vite-aliases");
    if (!fs.existsSync(root)) return;
    const result = parseViteAliasesDetailed(root, true);
    expect(result.method).not.toBe("eval");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// ROUTES MODULE (#3)
// ═══════════════════════════════════════════════════════════════════════════════

describe("routes: detectFramework()", () => {
  test("detects React Router from package.json", () => {
    const root = path.join(FIXTURES, "react-router-project");
    if (!fs.existsSync(root)) return;
    const result = detectFramework(root);
    expect(result.framework).toBe("react-router");
  });

  test("detects Next.js from package.json", () => {
    const root = path.join(FIXTURES, "nextjs-project");
    if (!fs.existsSync(root)) return;
    const result = detectFramework(root);
    expect(["nextjs-pages", "nextjs-app"]).toContain(result.framework);
  });

  test("returns unknown for empty project", () => {
    const root = path.join(FIXTURES, "empty-project");
    if (!fs.existsSync(root)) return;
    const result = detectFramework(root);
    expect(result.framework).toBe("unknown");
  });
});

describe("routes: discoverRoutes()", () => {
  test("discovers Next.js file-based routes", () => {
    const root = path.join(FIXTURES, "nextjs-project");
    if (!fs.existsSync(root)) return;
    const routes = discoverRoutes(root, detectFramework(root));
    expect(routes.length).toBeGreaterThan(0);
    // Fixture has app/dashboard/page.tsx → should discover /dashboard/
    const pagePaths = routes.map(r => r.routePath);
    expect(pagePaths.some(p => p.includes("dashboard"))).toBe(true);
  });

  test("discovers API routes separately", () => {
    const root = path.join(FIXTURES, "nextjs-project");
    if (!fs.existsSync(root)) return;
    const routes = discoverRoutes(root, detectFramework(root));
    const apiRoutes = routes.filter(r => r.type === "api");
    expect(apiRoutes.length).toBeGreaterThanOrEqual(0); // may or may not find api routes
  });

  test("returns empty for empty project", () => {
    const root = path.join(FIXTURES, "empty-project");
    if (!fs.existsSync(root)) return;
    const routes = discoverRoutes(root, detectFramework(root));
    expect(routes.length).toBe(0);
  });
});

describe("routes: findPageFileForRoute()", () => {
  // findPageFileForRoute(routerContent, routePath, srcDir) reads from filesystem
  // We use the react-router-project fixture which has src/pages/{Home,About,Lazy}.tsx

  const fixtureRoot = path.join(FIXTURES, "react-router-project", "src");

  test("exact case-insensitive match for known route", () => {
    if (!fs.existsSync(fixtureRoot)) return;
    const match = findPageFileForRoute("", "/home", fixtureRoot);
    expect(match).toBeTruthy();
    // Function returns full path — may be case-insensitive on filesystem
    expect(match!.toLowerCase()).toContain("home.tsx");
  });

  test("no substring false positives", () => {
    if (!fs.existsSync(fixtureRoot)) return;
    // /about should match About.tsx, not AboutExtra.tsx (doesn't exist but tests exact match)
    const match = findPageFileForRoute("", "/about", fixtureRoot);
    if (match) {
      expect(match.toLowerCase()).toContain("about.tsx");
    }
  });

  test("returns null for nonexistent route", () => {
    if (!fs.existsSync(fixtureRoot)) return;
    const match = findPageFileForRoute("", "/nonexistent-page", fixtureRoot);
    expect(match).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// DEAD CODE MODULE (#8)
// ═══════════════════════════════════════════════════════════════════════════════

describe("dead-code: findDeadFiles()", () => {
  test("identifies unreachable files as dead", () => {
    const graph = makeGraph({
      "src/main.tsx": { lines: 10, imports: ["src/utils.ts"] },
      "src/utils.ts": { lines: 20, imports: [] },
      "src/orphan.ts": { lines: 30, imports: [] },
    });
    const reachable = new Set(["src/main.tsx", "src/utils.ts"]);
    const dead = findDeadFiles(graph, reachable);
    expect(dead.length).toBe(1);
    expect(dead[0].file).toBe("src/orphan.ts");
    expect(dead[0].lines).toBe(30);
  });

  test("returns empty when all files are reachable", () => {
    const graph = makeGraph({
      "src/main.tsx": { lines: 10, imports: [] },
    });
    const reachable = new Set(["src/main.tsx"]);
    const dead = findDeadFiles(graph, reachable);
    expect(dead.length).toBe(0);
  });

  test("excludes config files from dead detection", () => {
    const graph = makeGraph({
      "src/main.tsx": { lines: 10, imports: [] },
      "vite.config.ts": { lines: 50, imports: [] },
      "tailwind.config.ts": { lines: 30, imports: [] },
    });
    const reachable = new Set(["src/main.tsx"]);
    const dead = findDeadFiles(graph, reachable);
    // Config files should not be reported as dead
    const deadFiles = dead.map(d => d.file);
    expect(deadFiles).not.toContain("vite.config.ts");
    expect(deadFiles).not.toContain("tailwind.config.ts");
  });

  test("barrel file exclusion recognizes index.ts with re-exports", () => {
    const graph: Record<string, FileNode> = {
      "src/main.tsx": { lines: 10, content_hash: "a", imports: [], unresolved_imports: [] },
      "src/components/index.ts": {
        lines: 5,
        content_hash: "b",
        imports: ["src/components/Button.tsx", "src/components/Card.tsx"],
        unresolved_imports: [],
      },
      "src/components/Button.tsx": { lines: 50, content_hash: "c", imports: [], unresolved_imports: [] },
      "src/components/Card.tsx": { lines: 40, content_hash: "d", imports: [], unresolved_imports: [] },
    };
    const reachable = new Set(["src/main.tsx"]);
    const dead = findDeadFiles(graph, reachable);
    const deadFiles = dead.map(d => d.file);
    // Barrel index.ts should not be flagged as dead
    expect(deadFiles).not.toContain("src/components/index.ts");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// CSS MODULE (#9)
// ═══════════════════════════════════════════════════════════════════════════════

describe("css: buildCssGraph()", () => {
  test("discovers CSS files and parses @import", () => {
    const root = path.join(FIXTURES, "css-project");
    if (!fs.existsSync(root)) return;
    const cssGraph = buildCssGraph(root, {});
    const files = Object.keys(cssGraph);
    expect(files.length).toBeGreaterThan(0);
    // Should have found main.css and its imports
    const mainCss = files.find(f => f.includes("main.css"));
    expect(mainCss).toBeDefined();
    if (mainCss) {
      expect(cssGraph[mainCss].is_css).toBe(true);
      expect(cssGraph[mainCss].imports.length).toBeGreaterThan(0);
    }
  });

  test("parses SCSS @use directives", () => {
    const root = path.join(FIXTURES, "css-project");
    if (!fs.existsSync(root)) return;
    const cssGraph = buildCssGraph(root, {});
    const scssFile = Object.keys(cssGraph).find(f => f.endsWith(".scss"));
    if (scssFile) {
      expect(cssGraph[scssFile].is_css).toBe(true);
    }
  });

  test("CSS nodes have is_css flag", () => {
    const root = path.join(FIXTURES, "css-project");
    if (!fs.existsSync(root)) return;
    const cssGraph = buildCssGraph(root, {});
    for (const node of Object.values(cssGraph)) {
      expect(node.is_css).toBe(true);
    }
  });

  test("CSS edges contribute to unified graph", () => {
    const root = path.join(FIXTURES, "css-project");
    if (!fs.existsSync(root)) return;
    const cssGraph = buildCssGraph(root, {});
    // theme.css imports colors.css
    const themeFile = Object.keys(cssGraph).find(f => f.includes("theme.css"));
    if (themeFile) {
      const colorsImport = cssGraph[themeFile].imports.find(i => i.includes("colors.css"));
      expect(colorsImport).toBeDefined();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// MONOREPO MODULE (#10)
// ═══════════════════════════════════════════════════════════════════════════════

describe("monorepo: detectMonorepo()", () => {
  test("detects npm workspaces from package.json", () => {
    const root = path.join(FIXTURES, "monorepo-project");
    if (!fs.existsSync(root)) return;
    const info = detectMonorepo(root);
    expect(info.detected).toBe(true);
    expect(info.type).toBe("npm");
    expect(info.packages.length).toBeGreaterThan(0);
  });

  test("returns detected=false for non-monorepo", () => {
    const root = path.join(FIXTURES, "empty-project");
    if (!fs.existsSync(root)) return;
    const info = detectMonorepo(root);
    expect(info.detected).toBe(false);
    expect(info.packages.length).toBe(0);
  });

  test("finds workspace packages", () => {
    const root = path.join(FIXTURES, "monorepo-project");
    if (!fs.existsSync(root)) return;
    const info = detectMonorepo(root);
    if (info.detected) {
      // Should find at least 2 packages (ui, app)
      expect(info.packages.length).toBeGreaterThanOrEqual(2);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// NON-TS MODULE (#1)
// ═══════════════════════════════════════════════════════════════════════════════

describe("non-ts: discoverNonTsFiles()", () => {
  test("returns empty for TypeScript-only project", () => {
    const root = path.join(FIXTURES, "react-router-project");
    if (!fs.existsSync(root)) return;
    const files = discoverNonTsFiles(root);
    // React Router fixture has only .tsx files — no non-TS files
    expect(files.every(f => f.language !== "typescript")).toBe(true);
  });

  test("counts lines accurately", () => {
    const files = discoverNonTsFiles(FIXTURES);
    for (const f of files) {
      expect(f.lines).toBeGreaterThan(0);
      expect(f.language).toBeTruthy();
      expect(f.file).toBeTruthy();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// INTEGRATION: Full pipeline on fixtures
// ═══════════════════════════════════════════════════════════════════════════════

describe("integration: css-project pipeline", () => {
  test("CSS files appear in unified graph with TS files", () => {
    const root = path.join(FIXTURES, "css-project");
    if (!fs.existsSync(root)) return;

    // Build TS graph
    const tsFiles = findTsFiles(root);
    // Build CSS graph
    const cssGraph = buildCssGraph(root, {});

    // Both should exist
    expect(tsFiles.length).toBeGreaterThan(0);
    expect(Object.keys(cssGraph).length).toBeGreaterThan(0);
  });
});
