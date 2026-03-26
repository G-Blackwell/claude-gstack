#!/usr/bin/env bun
/**
 * terminal-graph.ts — Rich ASCII terminal output for /oracle scan (#21)
 *
 * Generates a terminal-friendly representation of the scan manifest with:
 * - ASCII tree with route branches
 * - ANSI color-coding: green (EASY), yellow (MEDIUM), orange (HARD), red (MEGA)
 * - Circular dependency markers with severity
 * - Dead code markers with confidence
 * - Summary header with project stats
 * - ANSI stripping when output is piped (non-TTY)
 *
 * Usage:
 *   bun run terminal-graph.ts --manifest /path/to/.scan-manifest.json
 *   cat .scan-manifest.json | bun run terminal-graph.ts
 */

import { readFileSync, existsSync } from "fs";

// ─── ANSI Colors ────────────────────────────────────────────────────────────
const isTTY = process.stdout.isTTY ?? false;

const color = {
  reset: isTTY ? "\x1b[0m" : "",
  bold: isTTY ? "\x1b[1m" : "",
  dim: isTTY ? "\x1b[2m" : "",
  green: isTTY ? "\x1b[32m" : "",
  yellow: isTTY ? "\x1b[33m" : "",
  red: isTTY ? "\x1b[31m" : "",
  cyan: isTTY ? "\x1b[36m" : "",
  magenta: isTTY ? "\x1b[35m" : "",
  gray: isTTY ? "\x1b[90m" : "",
  bgRed: isTTY ? "\x1b[41m" : "",
  orange: isTTY ? "\x1b[38;5;208m" : "",
  blue: isTTY ? "\x1b[34m" : "",
};

// ─── Types ──────────────────────────────────────────────────────────────────

interface RouteEntry {
  path: string;
  type: "page" | "api" | "worker";
  page_file: string;
  branch_lines: number;
  branch_files: number;
  branch_depth: number;
  classification: string;
  session_slots: number;
  trace_depth_cap?: number;
}

interface CircularDep {
  files: string[];
  severity: string;
  cycle_length: number;
}

interface DeadFile {
  file: string;
  confidence: string;
  lines: number;
}

interface ScanManifest {
  project: string;
  total_files: number;
  total_lines: number;
  routes: RouteEntry[];
  circular_deps: CircularDep[];
  dead_files: DeadFile[];
  import_graph: Record<string, { lines: number; imports: string[]; is_css?: boolean }>;
  non_ts_files?: { file: string; language: string; lines: number }[];
  git_frequency_available?: boolean;
  estimated_sessions: {
    easy: number;
    medium: number;
    hard: number;
    mega: number;
    total_min: number;
    total_max: number;
  };
}

// ─── CLI Args ───────────────────────────────────────────────────────────────

let manifestPath: string | null = null;
const args = process.argv.slice(2);

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--manifest" && args[i + 1]) {
    manifestPath = args[++i];
  }
}

// ─── Load Manifest ──────────────────────────────────────────────────────────

let manifestData: string;
if (manifestPath && existsSync(manifestPath)) {
  manifestData = readFileSync(manifestPath, "utf-8");
} else {
  // Read from stdin
  manifestData = readFileSync("/dev/stdin", "utf-8");
}

const manifest: ScanManifest = JSON.parse(manifestData);

// ─── Classification Colors ──────────────────────────────────────────────────

function classColor(classification: string): string {
  switch (classification.toLowerCase()) {
    case "easy": return color.green;
    case "medium": return color.yellow;
    case "hard": return color.orange;
    case "mega": return color.red;
    default: return color.gray;
  }
}

function classLabel(classification: string): string {
  const c = classColor(classification);
  return `${c}${classification.toUpperCase()}${color.reset}`;
}

// ─── Summary Header ─────────────────────────────────────────────────────────

function printHeader(): void {
  const { project, total_files, total_lines, routes, estimated_sessions } = manifest;
  const pageRoutes = routes.filter((r) => r.type === "page");
  const apiRoutes = routes.filter((r) => r.type === "api");
  const workerRoutes = routes.filter((r) => r.type === "worker");

  const tiers = { easy: 0, medium: 0, hard: 0, mega: 0, unknown: 0 };
  for (const r of routes) {
    const key = r.classification.toLowerCase() as keyof typeof tiers;
    if (key in tiers) tiers[key]++;
  }

  console.log(`${color.bold}╔════════════════════════════════════════════════════════════╗${color.reset}`);
  console.log(`${color.bold}║  ORACLE SCAN: ${project}${color.reset}`);
  console.log(`${color.bold}╠════════════════════════════════════════════════════════════╣${color.reset}`);
  console.log(`║  Files: ${total_files}  │  Lines: ${total_lines.toLocaleString()}  │  Routes: ${routes.length}`);
  console.log(`║  Pages: ${pageRoutes.length}  │  APIs: ${apiRoutes.length}  │  Workers: ${workerRoutes.length}`);
  console.log(`║`);
  console.log(`║  Classification: ${color.green}EASY:${tiers.easy}${color.reset}  ${color.yellow}MED:${tiers.medium}${color.reset}  ${color.orange}HARD:${tiers.hard}${color.reset}  ${color.red}MEGA:${tiers.mega}${color.reset}`);
  console.log(`║  Sessions: ${estimated_sessions.total_min}–${estimated_sessions.total_max} estimated`);

  if (manifest.non_ts_files && manifest.non_ts_files.length > 0) {
    const langCounts = new Map<string, number>();
    for (const f of manifest.non_ts_files) {
      langCounts.set(f.language, (langCounts.get(f.language) || 0) + 1);
    }
    const langStr = [...langCounts.entries()]
      .map(([lang, count]) => `${lang}:${count}`)
      .join(", ");
    console.log(`║  Non-TS files: ${manifest.non_ts_files.length} (${langStr})`);
  }

  if (manifest.git_frequency_available === false) {
    console.log(`║  ${color.yellow}⚠ Git frequency unavailable — sorted by branch size${color.reset}`);
  }

  console.log(`${color.bold}╚════════════════════════════════════════════════════════════╝${color.reset}`);
  console.log();
}

// ─── Route Tree ─────────────────────────────────────────────────────────────

function printRouteTree(): void {
  const { routes, import_graph: graph } = manifest;

  // Group routes by type
  const pageRoutes = routes.filter((r) => r.type === "page");
  const apiRoutes = routes.filter((r) => r.type === "api");
  const workerRoutes = routes.filter((r) => r.type === "worker");

  if (pageRoutes.length > 0) {
    console.log(`${color.bold}📄 PAGE ROUTES${color.reset}`);
    console.log(`${color.dim}${"─".repeat(60)}${color.reset}`);
    for (const route of pageRoutes) {
      printRoute(route, graph);
    }
    console.log();
  }

  if (apiRoutes.length > 0) {
    console.log(`${color.bold}⚡ API ROUTES${color.reset}`);
    console.log(`${color.dim}${"─".repeat(60)}${color.reset}`);
    for (const route of apiRoutes) {
      printRoute(route, graph);
    }
    console.log();
  }

  if (workerRoutes.length > 0) {
    console.log(`${color.bold}⚙ WORKERS${color.reset}`);
    console.log(`${color.dim}${"─".repeat(60)}${color.reset}`);
    for (const route of workerRoutes) {
      printRoute(route, graph);
    }
    console.log();
  }
}

function printRoute(
  route: RouteEntry,
  graph: Record<string, { lines: number; imports: string[]; is_css?: boolean }>
): void {
  const cls = classLabel(route.classification);
  const slots = route.session_slots > 0 ? ` (${route.session_slots} sessions)` : "";
  const depthCap = route.trace_depth_cap ? ` [depth cap: ${route.trace_depth_cap}]` : "";

  console.log(
    `  ${cls} ${color.bold}${route.path}${color.reset} — ` +
    `${route.branch_lines.toLocaleString()} lines, ${route.branch_files} files, depth ${route.branch_depth}${slots}${depthCap}`
  );

  // Show page file
  console.log(`  ${color.dim}└─ ${route.page_file}${color.reset}`);

  // For small routes, show the import tree (up to depth 2)
  if (route.branch_files <= 20 && graph[route.page_file]) {
    const node = graph[route.page_file];
    const shown = new Set<string>();
    shown.add(route.page_file);

    for (let i = 0; i < node.imports.length && i < 8; i++) {
      const imp = node.imports[i];
      if (!graph[imp]) continue;
      shown.add(imp);
      const impNode = graph[imp];
      const isLast = i === Math.min(node.imports.length, 8) - 1;
      const prefix = isLast ? "└──" : "├──";
      const cssTag = impNode.is_css ? ` ${color.blue}[CSS]${color.reset}` : "";
      console.log(
        `  ${color.dim}   ${prefix} ${imp} (${impNode.lines} lines)${cssTag}${color.reset}`
      );
    }

    if (node.imports.length > 8) {
      console.log(`  ${color.dim}   └── ... +${node.imports.length - 8} more imports${color.reset}`);
    }
  }
}

// ─── Circular Dependencies ──────────────────────────────────────────────────

function printCircularDeps(): void {
  if (manifest.circular_deps.length === 0) return;

  console.log(`${color.bold}${color.red}⚠ CIRCULAR DEPENDENCIES (${manifest.circular_deps.length})${color.reset}`);
  console.log(`${color.dim}${"─".repeat(60)}${color.reset}`);

  for (const dep of manifest.circular_deps) {
    const sevColor = dep.severity === "high" ? color.red : dep.severity === "medium" ? color.yellow : color.gray;
    console.log(
      `  ${sevColor}⚠ CIRCULAR [${dep.severity.toUpperCase()}] (${dep.cycle_length} files):${color.reset}`
    );
    for (let i = 0; i < dep.files.length; i++) {
      const arrow = i < dep.files.length - 1 ? "→" : "↩";
      console.log(`    ${dep.files[i]} ${arrow}`);
    }
  }
  console.log();
}

// ─── Dead Files ─────────────────────────────────────────────────────────────

function printDeadFiles(): void {
  if (manifest.dead_files.length === 0) return;

  const totalDeadLines = manifest.dead_files.reduce((sum, d) => sum + d.lines, 0);

  console.log(`${color.bold}☠ DEAD FILES (${manifest.dead_files.length}, ${totalDeadLines.toLocaleString()} lines)${color.reset}`);
  console.log(`${color.dim}${"─".repeat(60)}${color.reset}`);

  for (const dead of manifest.dead_files) {
    const confColor = dead.confidence === "high" ? color.red : dead.confidence === "medium" ? color.yellow : color.gray;
    console.log(
      `  ${confColor}☠${color.reset} ${dead.file} ${color.dim}(${dead.lines} lines) [${dead.confidence}]${color.reset}`
    );
  }
  console.log();
}

// ─── Main ───────────────────────────────────────────────────────────────────

printHeader();
printRouteTree();
printCircularDeps();
printDeadFiles();
