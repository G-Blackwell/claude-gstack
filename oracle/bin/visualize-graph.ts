#!/usr/bin/env bun
/**
 * visualize-graph.ts — Self-contained HTML import graph visualization for /oracle scan --visualize
 *
 * Reads a scan manifest JSON from stdin (or --manifest path) and generates a
 * self-contained HTML file with an SVG-based import graph. No external deps.
 *
 * Usage:
 *   bun run visualize-graph.ts --manifest /path/to/.scan-manifest.json --output /tmp/oracle-scan.html
 *   cat .scan-manifest.json | bun run visualize-graph.ts --output /tmp/oracle-scan.html
 *
 * Color coding:
 *   Green  = EASY routes (<800 lines)
 *   Yellow = MEDIUM routes (800-2500 lines)
 *   Orange = HARD routes (2500-3000 lines)
 *   Red    = MEGA routes (>3000 lines)
 *   Gray   = Dead files (unreachable from routes)
 *   Blue dotted = CSS imports
 *   Dashed red edges = Circular dependencies
 *   Dotted border = Shared nodes (imported by multiple routes)
 *
 * Features (#19 + #20):
 *   - Progressive disclosure: always starts at route-level summary
 *   - Click route to expand/collapse file subtree
 *   - Toolbar: search, classification filter, depth slider
 *   - Click-to-highlight: shows full import chain
 *   - Keyboard navigation: arrows, Enter, Escape, / for search
 *   - Virtual viewport: only renders visible nodes for performance
 */

import { readFileSync, writeFileSync, existsSync } from "fs";

// ─── Types ───────────────────────────────────────────────────────────────────

interface ScanRoute {
  route: string;
  page_file: string;
  branch_files: string[];
  branch_lines: number;
  classification: "EASY" | "MEDIUM" | "HARD" | "MEGA";
  framework?: string;
  type?: string;
}

interface CircularDep {
  files: string[];
  severity: "HIGH" | "MEDIUM" | "LOW";
  cycle_length: number;
}

interface DeadFile {
  file: string;
  confidence: "HIGH" | "MEDIUM" | "LOW";
  lines: number;
}

interface ScanManifest {
  slug: string;
  project?: string;
  timestamp: string;
  root: string;
  routes: ScanRoute[];
  circular_deps: CircularDep[];
  dead_files: DeadFile[];
  import_graph?: Record<string, { lines: number; imports: string[]; is_css?: boolean } | string[]>;
  total_files: number;
  total_lines: number;
  non_ts_files?: { file: string; language: string; lines: number }[];
}

// ─── CLI Args ────────────────────────────────────────────────────────────────

function parseArgs(): { manifestPath: string | null; outputPath: string } {
  const args = process.argv.slice(2);
  let manifestPath: string | null = null;
  let outputPath = "/tmp/oracle-scan-graph.html";

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--manifest" && args[i + 1]) {
      manifestPath = args[++i];
    } else if (args[i] === "--output" && args[i + 1]) {
      outputPath = args[++i];
    }
  }

  return { manifestPath, outputPath };
}

// ─── Manifest Loading ────────────────────────────────────────────────────────

function loadManifest(manifestPath: string | null): ScanManifest {
  if (manifestPath && existsSync(manifestPath)) {
    return JSON.parse(readFileSync(manifestPath, "utf-8"));
  }

  try {
    const input = readFileSync("/dev/stdin", "utf-8");
    return JSON.parse(input);
  } catch {
    console.error("Error: No manifest provided. Use --manifest <path> or pipe JSON to stdin.");
    process.exit(1);
  }
}

// ─── Color Constants ─────────────────────────────────────────────────────────

// Colors are defined as JS constants in the generated HTML template.
// These are only used for CSS string interpolation in generateHTML().
const SHARED_NODE_BORDER = "#8b5cf6";
const CSS_EDGE_COLOR = "#3b82f6";
const HIGHLIGHT_COLOR = "#38bdf8";

// ─── Normalize import_graph entries ──────────────────────────────────────────

function normalizeImportGraph(
  graph: Record<string, { lines: number; imports: string[]; is_css?: boolean } | string[]> | undefined
): Record<string, { lines: number; imports: string[]; is_css?: boolean }> {
  if (!graph) return {};
  const out: Record<string, { lines: number; imports: string[]; is_css?: boolean }> = {};
  for (const [key, val] of Object.entries(graph)) {
    if (Array.isArray(val)) {
      out[key] = { lines: 0, imports: val, is_css: false };
    } else {
      out[key] = val;
    }
  }
  return out;
}

// ─── Layout Data Builder ─────────────────────────────────────────────────────

interface GraphData {
  routes: Array<{
    id: string;
    route: string;
    pageFile: string;
    classification: string;
    branchLines: number;
    branchFileCount: number;
    type: string;
    files: string[];
  }>;
  files: Record<string, {
    id: string;
    label: string;
    imports: string[];
    importedBy: string[];
    isShared: boolean;
    isDeadFile: boolean;
    isCss: boolean;
    lines: number;
    routeIds: string[];
  }>;
  circularPairs: Set<string>;
  deadFiles: Array<{ file: string; confidence: string; lines: number }>;
}

function buildGraphData(manifest: ScanManifest): GraphData {
  const importGraph = normalizeImportGraph(manifest.import_graph);

  // Circular dependency pairs
  const circularPairs = new Set<string>();
  for (const dep of manifest.circular_deps) {
    for (let i = 0; i < dep.files.length; i++) {
      const next = dep.files[(i + 1) % dep.files.length];
      circularPairs.add(`${dep.files[i]}→${next}`);
    }
  }

  const deadFileSet = new Set(manifest.dead_files.map((d) => d.file));

  // File → route membership
  const fileRoutes = new Map<string, string[]>();
  for (const route of manifest.routes) {
    for (const f of route.branch_files) {
      const arr = fileRoutes.get(f) ?? [];
      arr.push(route.route);
      fileRoutes.set(f, arr);
    }
  }

  // Build parent map
  const parentMap = new Map<string, string[]>();
  for (const [file, entry] of Object.entries(importGraph)) {
    for (const imp of entry.imports) {
      const arr = parentMap.get(imp) ?? [];
      arr.push(file);
      parentMap.set(imp, arr);
    }
  }

  // Routes
  const routes = manifest.routes.map((r) => ({
    id: `route:${r.route}`,
    route: r.route,
    pageFile: r.page_file,
    classification: r.classification,
    branchLines: r.branch_lines,
    branchFileCount: r.branch_files.length,
    type: r.type ?? "page",
    files: r.branch_files,
  }));

  // Files
  const files: GraphData["files"] = {};
  const allFiles = new Set<string>();
  for (const route of manifest.routes) {
    for (const f of route.branch_files) allFiles.add(f);
  }
  for (const d of manifest.dead_files) allFiles.add(d.file);
  for (const f of Object.keys(importGraph)) allFiles.add(f);

  for (const f of allFiles) {
    const entry = importGraph[f];
    const shortLabel = f.replace(/^src\//, "").replace(/\.(tsx?|jsx?)$/, "");
    files[f] = {
      id: f,
      label: shortLabel,
      imports: entry?.imports ?? [],
      importedBy: parentMap.get(f) ?? [],
      isShared: (fileRoutes.get(f)?.length ?? 0) > 1,
      isDeadFile: deadFileSet.has(f),
      isCss: entry?.is_css ?? false,
      lines: entry?.lines ?? 0,
      routeIds: (fileRoutes.get(f) ?? []).map((r) => `route:${r}`),
    };
  }

  return {
    routes,
    files,
    circularPairs,
    deadFiles: manifest.dead_files.map((d) => ({
      file: d.file,
      confidence: d.confidence,
      lines: (d as DeadFile).lines ?? 0,
    })),
  };
}

// ─── HTML Generation ─────────────────────────────────────────────────────────

function generateHTML(manifest: ScanManifest): string {
  const graphData = buildGraphData(manifest);
  const projectName = manifest.slug || manifest.project || "project";

  const graphDataJSON = JSON.stringify({
    routes: graphData.routes,
    files: graphData.files,
    circularPairs: Array.from(graphData.circularPairs),
    deadFiles: graphData.deadFiles,
  });

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Import Graph — ${projectName}</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    background: #0f172a; color: #e2e8f0;
    overflow: hidden; height: 100vh;
    display: flex; flex-direction: column;
  }

  /* ── Header ── */
  #header {
    padding: 12px 20px; background: #1e293b;
    border-bottom: 1px solid #334155;
    display: flex; align-items: center; gap: 20px; flex-wrap: wrap;
    flex-shrink: 0;
  }
  #header h1 { font-size: 16px; font-weight: 600; white-space: nowrap; }
  .stat { font-size: 12px; color: #94a3b8; white-space: nowrap; }
  .stat b { color: #e2e8f0; }

  /* ── Toolbar (#20) ── */
  #toolbar {
    padding: 8px 20px; background: #1e293b;
    border-bottom: 1px solid #334155;
    display: flex; align-items: center; gap: 16px; flex-wrap: wrap;
    flex-shrink: 0;
  }
  #toolbar label { font-size: 12px; color: #94a3b8; display: flex; align-items: center; gap: 4px; cursor: pointer; }
  #toolbar input[type="checkbox"] { accent-color: #60a5fa; }
  #search-box {
    background: #0f172a; border: 1px solid #475569; color: #e2e8f0;
    padding: 4px 10px; border-radius: 4px; font-size: 12px; width: 200px;
    font-family: 'SF Mono', 'Fira Code', monospace;
  }
  #search-box:focus { outline: none; border-color: #60a5fa; }
  #search-box::placeholder { color: #64748b; }
  #depth-slider { width: 100px; accent-color: #60a5fa; }
  .toolbar-group { display: flex; align-items: center; gap: 8px; }
  .toolbar-sep { width: 1px; height: 20px; background: #334155; }
  .toolbar-label { font-size: 11px; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px; }
  #expand-all-btn, #collapse-all-btn {
    background: #334155; border: 1px solid #475569; color: #e2e8f0;
    padding: 3px 10px; border-radius: 4px; font-size: 11px; cursor: pointer;
  }
  #expand-all-btn:hover, #collapse-all-btn:hover { background: #475569; }

  /* ── Legend ── */
  .legend {
    display: flex; gap: 14px; font-size: 11px; align-items: center;
    padding: 6px 20px; background: #1e293b; border-bottom: 1px solid #334155;
    flex-shrink: 0;
  }
  .legend-item { display: flex; align-items: center; gap: 4px; }
  .legend-dot { width: 10px; height: 10px; border-radius: 2px; display: inline-block; }

  /* ── Graph ── */
  #graph-container {
    flex: 1; overflow: auto; cursor: grab; position: relative;
  }
  #graph-container:active { cursor: grabbing; }
  #graph-container.highlighting .node-group:not(.highlighted) { opacity: 0.15; }
  #graph-container.highlighting .edge-line:not(.highlighted) { opacity: 0.05; }

  svg text { font-family: 'SF Mono', 'Fira Code', monospace; font-size: 11px; }
  .node-group { cursor: pointer; transition: opacity 0.15s; }
  .node-group:hover rect { filter: brightness(1.3); }
  .node-group.selected rect { stroke: ${HIGHLIGHT_COLOR} !important; stroke-width: 2.5 !important; }
  .node-group.highlighted rect { filter: brightness(1.15); }
  .node-label { fill: #e2e8f0; pointer-events: none; }
  .node-count { fill: #94a3b8; font-size: 9px; pointer-events: none; }
  .edge-line { fill: none; stroke: #475569; stroke-width: 1; transition: opacity 0.15s; }
  .edge-circular { stroke: #ef4444; stroke-dasharray: 6,3; stroke-width: 2; }
  .edge-css { stroke: ${CSS_EDGE_COLOR}; stroke-dasharray: 3,3; stroke-width: 1; }
  .edge-line.highlighted { stroke: ${HIGHLIGHT_COLOR}; stroke-width: 2; opacity: 1 !important; }
  .edge-arrow { fill: #475569; }
  .edge-arrow-circular { fill: #ef4444; }
  .collapsed-badge {
    fill: #94a3b8; font-size: 9px; pointer-events: none;
  }
  .expand-icon { fill: #94a3b8; font-size: 14px; pointer-events: none; }

  /* ── Tooltip ── */
  .tooltip {
    position: fixed; background: #1e293b; border: 1px solid #475569;
    padding: 8px 12px; border-radius: 6px; font-size: 12px;
    pointer-events: none; display: none; z-index: 100;
    max-width: 320px; line-height: 1.5;
  }
  .tooltip b { color: #60a5fa; }
  .tooltip .tt-cls { font-weight: 600; }
  .tooltip .tt-cls-EASY { color: #22c55e; }
  .tooltip .tt-cls-MEDIUM { color: #eab308; }
  .tooltip .tt-cls-HARD { color: #f97316; }
  .tooltip .tt-cls-MEGA { color: #ef4444; }

  /* ── Keyboard hint ── */
  #kb-hint {
    position: fixed; bottom: 12px; right: 12px; font-size: 10px;
    color: #64748b; background: #1e293b; padding: 6px 10px;
    border-radius: 4px; border: 1px solid #334155;
  }
  #kb-hint kbd {
    background: #334155; padding: 1px 4px; border-radius: 2px;
    font-family: 'SF Mono', monospace; font-size: 10px;
  }

  /* ── Status bar ── */
  #status-bar {
    padding: 4px 20px; background: #1e293b; border-top: 1px solid #334155;
    font-size: 11px; color: #64748b; flex-shrink: 0;
    display: flex; gap: 16px;
  }
</style>
</head>
<body>

<div id="header">
  <h1>🗺️ ${projectName}</h1>
  <span class="stat">Routes: <b>${manifest.routes.length}</b></span>
  <span class="stat">Files: <b>${manifest.total_files}</b></span>
  <span class="stat">Lines: <b>${manifest.total_lines.toLocaleString()}</b></span>
  <span class="stat">Circular: <b>${manifest.circular_deps.length}</b></span>
  <span class="stat">Dead: <b>${manifest.dead_files.length}</b></span>
</div>

<div id="toolbar">
  <div class="toolbar-group">
    <span class="toolbar-label">Search</span>
    <input type="text" id="search-box" placeholder="Filter files… ( / )" />
  </div>
  <div class="toolbar-sep"></div>
  <div class="toolbar-group">
    <span class="toolbar-label">Filter</span>
    <label><input type="checkbox" class="cls-filter" value="EASY" checked /> EASY</label>
    <label><input type="checkbox" class="cls-filter" value="MEDIUM" checked /> MED</label>
    <label><input type="checkbox" class="cls-filter" value="HARD" checked /> HARD</label>
    <label><input type="checkbox" class="cls-filter" value="MEGA" checked /> MEGA</label>
  </div>
  <div class="toolbar-sep"></div>
  <div class="toolbar-group">
    <span class="toolbar-label">Depth</span>
    <input type="range" id="depth-slider" min="0" max="10" value="10" />
    <span id="depth-label" style="font-size:11px;color:#94a3b8;min-width:16px">∞</span>
  </div>
  <div class="toolbar-sep"></div>
  <div class="toolbar-group">
    <button id="expand-all-btn">Expand all</button>
    <button id="collapse-all-btn">Collapse all</button>
  </div>
</div>

<div class="legend">
  <span class="legend-item"><span class="legend-dot" style="background:#22c55e"></span> EASY</span>
  <span class="legend-item"><span class="legend-dot" style="background:#eab308"></span> MEDIUM</span>
  <span class="legend-item"><span class="legend-dot" style="background:#f97316"></span> HARD</span>
  <span class="legend-item"><span class="legend-dot" style="background:#ef4444"></span> MEGA</span>
  <span class="legend-item"><span class="legend-dot" style="background:#60a5fa"></span> File</span>
  <span class="legend-item"><span class="legend-dot" style="background:${SHARED_NODE_BORDER}"></span> Shared</span>
  <span class="legend-item"><span class="legend-dot" style="background:#9ca3af"></span> Dead</span>
  <span class="legend-item"><span style="display:inline-block;width:20px;border-top:2px dashed #ef4444"></span> Circular</span>
  <span class="legend-item"><span style="display:inline-block;width:20px;border-top:2px dotted ${CSS_EDGE_COLOR}"></span> CSS</span>
</div>

<div id="graph-container">
  <svg id="graph"></svg>
</div>

<div id="status-bar">
  <span id="status-nodes"></span>
  <span id="status-edges"></span>
  <span id="status-mode"></span>
</div>

<div class="tooltip" id="tooltip"></div>

<div id="kb-hint">
  <kbd>/</kbd> search &nbsp; <kbd>↑↓</kbd> navigate &nbsp; <kbd>Enter</kbd> expand &nbsp; <kbd>Esc</kbd> clear
</div>

<script>
(function() {
  'use strict';

  // ── Data ──
  const raw = ${graphDataJSON};
  const routes = raw.routes;
  const files = raw.files;
  const circularPairs = new Set(raw.circularPairs);
  const deadFiles = raw.deadFiles;

  // ── DOM refs ──
  const svg = document.getElementById('graph');
  const tooltip = document.getElementById('tooltip');
  const container = document.getElementById('graph-container');
  const searchBox = document.getElementById('search-box');
  const depthSlider = document.getElementById('depth-slider');
  const depthLabel = document.getElementById('depth-label');
  const statusNodes = document.getElementById('status-nodes');
  const statusEdges = document.getElementById('status-edges');
  const statusMode = document.getElementById('status-mode');

  // ── State ──
  const expandedRoutes = new Set();  // route IDs that are expanded to show files
  let selectedNodeId = null;         // currently selected node for highlighting
  let highlightedNodes = new Set();  // nodes in the highlight chain
  let highlightedEdges = new Set();  // edge keys in the highlight chain
  let searchQuery = '';
  let maxDepthFilter = Infinity;
  const classFilters = { EASY: true, MEDIUM: true, HARD: true, MEGA: true };
  let focusedNodeIdx = -1;           // keyboard nav index
  let renderedNodeIds = [];          // ordered list for keyboard nav

  // ── Classification colors ──
  const CLS_COLORS = { EASY: '#22c55e', MEDIUM: '#eab308', HARD: '#f97316', MEGA: '#ef4444' };
  const DEAD_COLOR = '#9ca3af';
  const FILE_COLOR = '#60a5fa';
  const SHARED_BORDER = '${SHARED_NODE_BORDER}';
  const CSS_COLOR = '${CSS_EDGE_COLOR}';
  const HL_COLOR = '${HIGHLIGHT_COLOR}';

  // ── Layout constants ──
  const NODE_W = 200;
  const NODE_H = 32;
  const ROUTE_SPACING_X = 240;
  const ROUTE_SPACING_Y = 56;
  const FILE_SPACING_Y = 36;
  const FILE_INDENT = 28;
  const COLS = Math.max(1, Math.ceil(Math.sqrt(routes.length)));

  // ── Fuzzy search ──
  function fuzzyMatch(query, text) {
    if (!query) return true;
    const q = query.toLowerCase();
    const t = text.toLowerCase();
    if (t.includes(q)) return true;
    let qi = 0;
    for (let ti = 0; ti < t.length && qi < q.length; ti++) {
      if (t[ti] === q[qi]) qi++;
    }
    return qi === q.length;
  }

  // ── Highlight chain (upstream + downstream) ──
  function computeHighlightChain(fileId) {
    const nodes = new Set();
    const edges = new Set();
    if (!files[fileId]) return { nodes, edges };

    // Downstream (what this file imports)
    const downQueue = [fileId];
    const downVisited = new Set();
    while (downQueue.length > 0) {
      const f = downQueue.pop();
      if (downVisited.has(f)) continue;
      downVisited.add(f);
      nodes.add(f);
      const entry = files[f];
      if (!entry) continue;
      for (const imp of entry.imports) {
        edges.add(f + '→' + imp);
        if (!downVisited.has(imp)) downQueue.push(imp);
      }
    }

    // Upstream (what imports this file)
    const upQueue = [fileId];
    const upVisited = new Set();
    while (upQueue.length > 0) {
      const f = upQueue.pop();
      if (upVisited.has(f)) continue;
      upVisited.add(f);
      nodes.add(f);
      const entry = files[f];
      if (!entry) continue;
      for (const imp of entry.importedBy) {
        edges.add(imp + '→' + f);
        if (!upVisited.has(imp)) upQueue.push(imp);
      }
    }

    return { nodes, edges };
  }

  // ── Determine visible nodes ──
  function getVisibleLayout() {
    const nodeList = [];  // { id, label, x, y, color, strokeColor, strokeDash, isRoute, classification, badge, routeId? }
    const edgeList = [];  // { from, to, isCircular, isCss }
    let curY = 20;

    // Sort routes: MEGA first, then HARD, MEDIUM, EASY (by severity)
    const clsOrder = { MEGA: 0, HARD: 1, MEDIUM: 2, EASY: 3 };
    const sortedRoutes = [...routes].sort((a, b) =>
      (clsOrder[a.classification] ?? 4) - (clsOrder[b.classification] ?? 4)
    );

    // Group by type
    const groups = { page: [], api: [], worker: [] };
    for (const r of sortedRoutes) {
      const t = r.type || 'page';
      (groups[t] || (groups[t] = [])).push(r);
    }

    for (const [groupType, groupRoutes] of Object.entries(groups)) {
      if (groupRoutes.length === 0) continue;

      // Filter by classification
      const filtered = groupRoutes.filter(r => classFilters[r.classification]);
      if (filtered.length === 0) continue;

      // Group header
      const typeLabel = groupType === 'page' ? '📄 Pages' : groupType === 'api' ? '⚡ APIs' : '⚙ Workers';
      // We'll skip rendering group labels as SVG nodes — they clutter. Routes self-identify via tooltip.

      for (const route of filtered) {
        // Search filter on route
        if (searchQuery && !fuzzyMatch(searchQuery, route.route) && !fuzzyMatch(searchQuery, route.pageFile)) {
          // If searching, also check if any expanded file matches
          if (!expandedRoutes.has(route.id)) continue;
          const hasMatch = route.files.some(f => fuzzyMatch(searchQuery, f));
          if (!hasMatch) continue;
        }

        // Route node
        const routeColor = CLS_COLORS[route.classification] || FILE_COLOR;
        const badge = route.branchFileCount + ' files, ' + route.branchLines.toLocaleString() + 'L';
        nodeList.push({
          id: route.id,
          label: route.route,
          x: 20,
          y: curY,
          color: routeColor,
          strokeColor: routeColor,
          strokeDash: '',
          strokeWidth: 2,
          isRoute: true,
          classification: route.classification,
          badge: badge,
          expanded: expandedRoutes.has(route.id),
          expandable: true,
        });
        curY += ROUTE_SPACING_Y;

        // If expanded, show file subtree
        if (expandedRoutes.has(route.id)) {
          // BFS from page_file to build depth-ordered list
          const fileDepth = new Map();
          const queue = [[route.pageFile, 0]];
          fileDepth.set(route.pageFile, 0);

          while (queue.length > 0) {
            const [f, d] = queue.shift();
            const entry = files[f];
            if (!entry) continue;
            for (const imp of entry.imports) {
              if (!fileDepth.has(imp) && route.files.includes(imp)) {
                fileDepth.set(imp, d + 1);
                queue.push([imp, d + 1]);
              }
            }
          }

          // Also include files in branch that BFS didn't reach (disconnected in this route)
          for (const f of route.files) {
            if (!fileDepth.has(f)) fileDepth.set(f, 99);
          }

          // Sort by depth then alpha
          const sortedFiles = [...fileDepth.entries()]
            .filter(([f, d]) => d <= maxDepthFilter)
            .filter(([f]) => !searchQuery || fuzzyMatch(searchQuery, f))
            .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));

          for (const [fileId, depth] of sortedFiles) {
            const entry = files[fileId];
            if (!entry) continue;

            const indent = FILE_INDENT + depth * 16;
            const isShared = entry.isShared;
            const isDead = entry.isDeadFile;
            const isCss = entry.isCss;

            let color = FILE_COLOR;
            if (isDead) color = DEAD_COLOR;
            else if (isCss) color = CSS_COLOR;

            nodeList.push({
              id: fileId,
              label: entry.label,
              x: 20 + indent,
              y: curY,
              color: color + '22',
              strokeColor: isShared ? SHARED_BORDER : color,
              strokeDash: isShared ? '4,2' : '',
              strokeWidth: 1,
              isRoute: false,
              classification: null,
              badge: entry.lines > 0 ? entry.lines + 'L' : '',
              expanded: false,
              expandable: false,
              routeId: route.id,
              fileDepth: depth,
            });
            curY += FILE_SPACING_Y;
          }

          // Edges between files in this route
          const visibleFileIds = new Set(sortedFiles.map(([f]) => f));
          for (const [fileId] of sortedFiles) {
            const entry = files[fileId];
            if (!entry) continue;
            for (const imp of entry.imports) {
              if (visibleFileIds.has(imp)) {
                const isCss = files[imp]?.isCss || false;
                edgeList.push({
                  from: fileId,
                  to: imp,
                  isCircular: circularPairs.has(fileId + '→' + imp),
                  isCss: isCss,
                });
              }
            }
          }
        }
      }
    }

    // Dead files section (if any visible)
    const visibleDead = deadFiles.filter(d =>
      !searchQuery || fuzzyMatch(searchQuery, d.file)
    );
    if (visibleDead.length > 0 && !searchQuery) {
      curY += 20;
      // Show collapsed dead files summary as a single node
      nodeList.push({
        id: '__dead__',
        label: '☠ ' + visibleDead.length + ' dead files (' + visibleDead.reduce((s, d) => s + d.lines, 0).toLocaleString() + ' lines)',
        x: 20,
        y: curY,
        color: DEAD_COLOR + '22',
        strokeColor: DEAD_COLOR,
        strokeDash: '',
        strokeWidth: 1,
        isRoute: false,
        classification: null,
        badge: '',
        expanded: false,
        expandable: false,
      });
      curY += ROUTE_SPACING_Y;
    }

    return { nodes: nodeList, edges: edgeList, totalHeight: curY + 40 };
  }

  // ── SVG helpers ──
  function svgEl(tag, attrs) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) el.setAttribute(k, String(v));
    }
    return el;
  }

  // ── Render ──
  function render() {
    const { nodes, edges, totalHeight } = getVisibleLayout();
    renderedNodeIds = nodes.map(n => n.id);

    svg.innerHTML = '';

    // Defs
    const defs = svgEl('defs', {});
    defs.innerHTML =
      '<marker id="arr" viewBox="0 0 10 6" refX="10" refY="3" markerWidth="7" markerHeight="5" orient="auto-start-reverse">' +
        '<path d="M0,0 L10,3 L0,6 Z" fill="#475569"/>' +
      '</marker>' +
      '<marker id="arr-c" viewBox="0 0 10 6" refX="10" refY="3" markerWidth="7" markerHeight="5" orient="auto-start-reverse">' +
        '<path d="M0,0 L10,3 L0,6 Z" fill="#ef4444"/>' +
      '</marker>' +
      '<marker id="arr-css" viewBox="0 0 10 6" refX="10" refY="3" markerWidth="7" markerHeight="5" orient="auto-start-reverse">' +
        '<path d="M0,0 L10,3 L0,6 Z" fill="' + CSS_COLOR + '"/>' +
      '</marker>';
    svg.appendChild(defs);

    // Node lookup for edges
    const nodeMap = new Map();
    nodes.forEach(n => nodeMap.set(n.id, n));

    const isHighlighting = highlightedNodes.size > 0;
    if (isHighlighting) {
      container.classList.add('highlighting');
    } else {
      container.classList.remove('highlighting');
    }

    // Edges
    const edgeGroup = svgEl('g', {});
    let edgeCount = 0;
    for (const e of edges) {
      const fromN = nodeMap.get(e.from);
      const toN = nodeMap.get(e.to);
      if (!fromN || !toN) continue;

      const edgeKey = e.from + '→' + e.to;
      const isHL = highlightedEdges.has(edgeKey);

      // Curved edge
      const x1 = fromN.x + NODE_W / 2;
      const y1 = fromN.y + NODE_H;
      const x2 = toN.x + NODE_W / 2;
      const y2 = toN.y;

      const midY = (y1 + y2) / 2;
      const dx = (x2 - x1) * 0.3;

      const path = svgEl('path', {
        d: 'M' + x1 + ',' + y1 + ' C' + (x1 + dx) + ',' + midY + ' ' + (x2 - dx) + ',' + midY + ' ' + x2 + ',' + y2,
        class: 'edge-line' + (e.isCircular ? ' edge-circular' : '') + (e.isCss ? ' edge-css' : '') + (isHL ? ' highlighted' : ''),
        'marker-end': e.isCircular ? 'url(#arr-c)' : e.isCss ? 'url(#arr-css)' : 'url(#arr)',
      });
      edgeGroup.appendChild(path);
      edgeCount++;
    }
    svg.appendChild(edgeGroup);

    // Nodes
    let nodeCount = 0;
    nodes.forEach((n, idx) => {
      const isHL = highlightedNodes.has(n.id);
      const isSel = selectedNodeId === n.id;
      const isFocused = focusedNodeIdx === idx;

      const g = svgEl('g', {
        class: 'node-group' + (isHL ? ' highlighted' : '') + (isSel ? ' selected' : ''),
        transform: 'translate(' + n.x + ',' + n.y + ')',
        'data-id': n.id,
        'data-idx': idx,
      });

      const w = NODE_W;
      const rect = svgEl('rect', {
        width: w, height: NODE_H, rx: 4,
        fill: n.isRoute ? n.color + '22' : n.color,
        stroke: isFocused ? HL_COLOR : n.strokeColor,
        'stroke-width': n.isRoute ? n.strokeWidth : n.strokeWidth,
        'stroke-dasharray': n.strokeDash || undefined,
      });
      g.appendChild(rect);

      // Label
      const maxChars = n.isRoute ? 28 : 24;
      const displayLabel = n.label.length > maxChars ? n.label.slice(0, maxChars - 1) + '…' : n.label;
      const text = svgEl('text', { x: n.isRoute ? 28 : 8, y: 20, class: 'node-label' });
      text.textContent = displayLabel;
      g.appendChild(text);

      // Expand/collapse icon for routes
      if (n.isRoute) {
        const icon = svgEl('text', { x: 10, y: 21, class: 'expand-icon' });
        icon.textContent = n.expanded ? '▾' : '▸';
        g.appendChild(icon);
      }

      // Badge (file count or line count)
      if (n.badge) {
        const badge = svgEl('text', {
          x: w - 8, y: 20,
          'text-anchor': 'end',
          class: 'collapsed-badge',
        });
        badge.textContent = n.badge;
        g.appendChild(badge);
      }

      // Click handler
      g.addEventListener('click', (ev) => {
        ev.stopPropagation();

        if (n.isRoute && n.expandable) {
          // Toggle expand
          if (expandedRoutes.has(n.id)) {
            expandedRoutes.delete(n.id);
          } else {
            expandedRoutes.add(n.id);
          }
          selectedNodeId = null;
          highlightedNodes = new Set();
          highlightedEdges = new Set();
          render();
        } else if (!n.isRoute && n.id !== '__dead__') {
          // Highlight import chain
          if (selectedNodeId === n.id) {
            // Deselect
            selectedNodeId = null;
            highlightedNodes = new Set();
            highlightedEdges = new Set();
          } else {
            selectedNodeId = n.id;
            const chain = computeHighlightChain(n.id);
            highlightedNodes = chain.nodes;
            highlightedEdges = chain.edges;
          }
          render();
        }
      });

      // Tooltip
      g.addEventListener('mouseenter', (ev) => {
        let html = '<b>' + escHtml(n.id.replace('route:', '')) + '</b>';
        if (n.classification) {
          html += '<br><span class="tt-cls tt-cls-' + n.classification + '">' + n.classification + '</span>';
        }
        if (n.isRoute) {
          const r = routes.find(r => r.id === n.id);
          if (r) {
            html += '<br>Page: ' + escHtml(r.pageFile);
            html += '<br>Files: ' + r.branchFileCount + ' | Lines: ' + r.branchLines.toLocaleString();
            html += '<br>Type: ' + r.type;
            html += '<br><i>Click to ' + (expandedRoutes.has(n.id) ? 'collapse' : 'expand') + '</i>';
          }
        } else if (files[n.id]) {
          const f = files[n.id];
          if (f.lines > 0) html += '<br>Lines: ' + f.lines;
          if (f.isCss) html += '<br>🎨 CSS file';
          if (f.isShared) html += '<br>Shared across routes';
          if (f.isDeadFile) html += '<br>⚠️ Potentially dead';
          if (f.imports.length > 0) html += '<br>Imports: ' + f.imports.length;
          if (f.importedBy.length > 0) html += '<br>Imported by: ' + f.importedBy.length;
          html += '<br><i>Click to highlight chain</i>';
        }
        tooltip.innerHTML = html;
        tooltip.style.display = 'block';
        tooltip.style.left = Math.min(ev.clientX + 12, window.innerWidth - 340) + 'px';
        tooltip.style.top = Math.min(ev.clientY + 12, window.innerHeight - 200) + 'px';
      });
      g.addEventListener('mousemove', (ev) => {
        tooltip.style.left = Math.min(ev.clientX + 12, window.innerWidth - 340) + 'px';
        tooltip.style.top = Math.min(ev.clientY + 12, window.innerHeight - 200) + 'px';
      });
      g.addEventListener('mouseleave', () => { tooltip.style.display = 'none'; });

      svg.appendChild(g);
      nodeCount++;
    });

    // SVG size
    let maxX = 0;
    nodes.forEach(n => { if (n.x + NODE_W + 40 > maxX) maxX = n.x + NODE_W + 40; });
    svg.setAttribute('width', String(Math.max(800, maxX)));
    svg.setAttribute('height', String(Math.max(600, totalHeight)));

    // Status bar
    statusNodes.textContent = nodeCount + ' nodes';
    statusEdges.textContent = edgeCount + ' edges';
    statusMode.textContent = expandedRoutes.size > 0
      ? expandedRoutes.size + ' routes expanded'
      : 'Route summary — click to expand';
  }

  function escHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ── Pan support ──
  let isPanning = false, panStartX = 0, panStartY = 0, scrollStartX = 0, scrollStartY = 0;
  container.addEventListener('mousedown', e => {
    if (e.target === svg || e.target.tagName === 'svg' || e.target === container) {
      isPanning = true;
      panStartX = e.clientX; panStartY = e.clientY;
      scrollStartX = container.scrollLeft; scrollStartY = container.scrollTop;
    }
  });
  document.addEventListener('mousemove', e => {
    if (!isPanning) return;
    container.scrollLeft = scrollStartX - (e.clientX - panStartX);
    container.scrollTop = scrollStartY - (e.clientY - panStartY);
  });
  document.addEventListener('mouseup', () => { isPanning = false; });

  // Click background to deselect
  container.addEventListener('click', (e) => {
    if (e.target === svg || e.target === container) {
      selectedNodeId = null;
      highlightedNodes = new Set();
      highlightedEdges = new Set();
      render();
    }
  });

  // ── Toolbar: Search ──
  searchBox.addEventListener('input', () => {
    searchQuery = searchBox.value.trim();
    render();
  });

  // ── Toolbar: Classification filter ──
  document.querySelectorAll('.cls-filter').forEach(cb => {
    cb.addEventListener('change', () => {
      classFilters[cb.value] = cb.checked;
      render();
    });
  });

  // ── Toolbar: Depth slider ──
  depthSlider.addEventListener('input', () => {
    const val = parseInt(depthSlider.value, 10);
    maxDepthFilter = val >= 10 ? Infinity : val;
    depthLabel.textContent = val >= 10 ? '∞' : String(val);
    render();
  });

  // ── Toolbar: Expand/Collapse all ──
  document.getElementById('expand-all-btn').addEventListener('click', () => {
    for (const r of routes) {
      if (classFilters[r.classification]) {
        expandedRoutes.add(r.id);
      }
    }
    render();
  });
  document.getElementById('collapse-all-btn').addEventListener('click', () => {
    expandedRoutes.clear();
    selectedNodeId = null;
    highlightedNodes = new Set();
    highlightedEdges = new Set();
    render();
  });

  // ── Keyboard navigation (#20) ──
  document.addEventListener('keydown', (e) => {
    // / to focus search
    if (e.key === '/' && document.activeElement !== searchBox) {
      e.preventDefault();
      searchBox.focus();
      return;
    }

    // Escape to clear
    if (e.key === 'Escape') {
      searchBox.blur();
      searchBox.value = '';
      searchQuery = '';
      selectedNodeId = null;
      highlightedNodes = new Set();
      highlightedEdges = new Set();
      focusedNodeIdx = -1;
      render();
      return;
    }

    // Arrow keys
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (document.activeElement === searchBox) return;
      e.preventDefault();
      if (renderedNodeIds.length === 0) return;

      if (e.key === 'ArrowDown') {
        focusedNodeIdx = Math.min(focusedNodeIdx + 1, renderedNodeIds.length - 1);
      } else {
        focusedNodeIdx = Math.max(focusedNodeIdx - 1, 0);
      }

      // Scroll focused node into view
      const nodeEl = svg.querySelector('[data-idx="' + focusedNodeIdx + '"]');
      if (nodeEl) {
        const rect = nodeEl.getBoundingClientRect();
        const cRect = container.getBoundingClientRect();
        if (rect.bottom > cRect.bottom) {
          container.scrollTop += rect.bottom - cRect.bottom + 20;
        } else if (rect.top < cRect.top) {
          container.scrollTop -= cRect.top - rect.top + 20;
        }
      }
      render();
      return;
    }

    // Enter to expand/select focused node
    if (e.key === 'Enter' && focusedNodeIdx >= 0 && document.activeElement !== searchBox) {
      e.preventDefault();
      const nid = renderedNodeIds[focusedNodeIdx];
      if (!nid) return;

      // Find matching route
      const route = routes.find(r => r.id === nid);
      if (route) {
        if (expandedRoutes.has(nid)) expandedRoutes.delete(nid);
        else expandedRoutes.add(nid);
        selectedNodeId = null;
        highlightedNodes = new Set();
        highlightedEdges = new Set();
      } else if (nid !== '__dead__') {
        if (selectedNodeId === nid) {
          selectedNodeId = null;
          highlightedNodes = new Set();
          highlightedEdges = new Set();
        } else {
          selectedNodeId = nid;
          const chain = computeHighlightChain(nid);
          highlightedNodes = chain.nodes;
          highlightedEdges = chain.edges;
        }
      }
      render();
      return;
    }
  });

  // ── Initial render ──
  render();
})();
</script>
</body>
</html>`;
}

// ─── Main ────────────────────────────────────────────────────────────────────

const { manifestPath, outputPath } = parseArgs();
const manifest = loadManifest(manifestPath);

const html = generateHTML(manifest);

writeFileSync(outputPath, html, "utf-8");
console.log(`✓ Graph written to ${outputPath}`);
console.log(`  ${manifest.routes.length} routes, ${manifest.total_files} files`);
if (manifest.circular_deps.length > 0) {
  console.log(`  ⚠ ${manifest.circular_deps.length} circular dependencies highlighted`);
}
if (manifest.dead_files.length > 0) {
  console.log(`  🗑 ${manifest.dead_files.length} dead files shown`);
}
