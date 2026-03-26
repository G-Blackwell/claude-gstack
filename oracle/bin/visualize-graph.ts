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
 *   Dashed red edges = Circular dependencies
 *   Dotted border = Shared nodes (imported by multiple routes)
 *
 * Scale handling:
 *   >200 nodes: subtrees collapsed by default, click to expand
 *   >1000 nodes: route-level summary graph (nodes = routes, not files)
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
}

interface ScanManifest {
  slug: string;
  timestamp: string;
  root: string;
  routes: ScanRoute[];
  circular_deps: CircularDep[];
  dead_files: DeadFile[];
  import_graph?: Record<string, string[]>;
  total_files: number;
  total_lines: number;
}

interface LayoutNode {
  id: string;
  label: string;
  x: number;
  y: number;
  color: string;
  isShared: boolean;
  isDeadFile: boolean;
  isRoute: boolean;
  classification?: string;
  childCount: number;
  collapsed: boolean;
  children: string[];
  parents: string[];
  depth: number;
}

interface LayoutEdge {
  from: string;
  to: string;
  isCircular: boolean;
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

  // Try reading from stdin
  try {
    const input = readFileSync("/dev/stdin", "utf-8");
    return JSON.parse(input);
  } catch {
    console.error("Error: No manifest provided. Use --manifest <path> or pipe JSON to stdin.");
    process.exit(1);
  }
}

// ─── Color Mapping ───────────────────────────────────────────────────────────

const CLASSIFICATION_COLORS: Record<string, string> = {
  EASY: "#22c55e",   // green
  MEDIUM: "#eab308", // yellow
  HARD: "#f97316",   // orange
  MEGA: "#ef4444",   // red
};

const DEAD_FILE_COLOR = "#9ca3af"; // gray
const DEFAULT_NODE_COLOR = "#60a5fa"; // blue for non-route files
const SHARED_NODE_BORDER = "#8b5cf6"; // purple for shared nodes

// ─── Layout Algorithm ────────────────────────────────────────────────────────

function buildLayout(manifest: ScanManifest): { nodes: LayoutNode[]; edges: LayoutEdge[] } {
  const totalNodes = manifest.total_files;
  const useRouteSummary = totalNodes > 1000;
  const collapseByDefault = totalNodes > 200;

  // Build sets for quick lookup
  const circularFiles = new Set<string>();
  const circularPairs = new Set<string>();
  for (const dep of manifest.circular_deps) {
    for (const f of dep.files) circularFiles.add(f);
    // Mark edges within the cycle
    for (let i = 0; i < dep.files.length; i++) {
      const next = dep.files[(i + 1) % dep.files.length];
      circularPairs.add(`${dep.files[i]}→${next}`);
    }
  }

  const deadFileSet = new Set(manifest.dead_files.map((d) => d.file));

  // Count how many routes each file belongs to (for shared detection)
  const fileRouteCount = new Map<string, number>();
  for (const route of manifest.routes) {
    for (const f of route.branch_files) {
      fileRouteCount.set(f, (fileRouteCount.get(f) ?? 0) + 1);
    }
  }

  const nodes = new Map<string, LayoutNode>();
  const edges: LayoutEdge[] = [];

  if (useRouteSummary) {
    // Route-level summary: each node is a route, not a file
    const NODE_SPACING_X = 220;
    const NODE_SPACING_Y = 100;
    const cols = Math.ceil(Math.sqrt(manifest.routes.length));

    manifest.routes.forEach((route, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const id = route.route;

      nodes.set(id, {
        id,
        label: `${route.route} (${route.branch_files.length} files, ${route.branch_lines}L)`,
        x: 60 + col * NODE_SPACING_X,
        y: 60 + row * NODE_SPACING_Y,
        color: CLASSIFICATION_COLORS[route.classification] ?? DEFAULT_NODE_COLOR,
        isShared: false,
        isDeadFile: false,
        isRoute: true,
        classification: route.classification,
        childCount: route.branch_files.length,
        collapsed: false,
        children: [],
        parents: [],
        depth: 0,
      });
    });

    // Find shared files between routes → edges between route nodes
    const fileToRoutes = new Map<string, string[]>();
    for (const route of manifest.routes) {
      for (const f of route.branch_files) {
        const routes = fileToRoutes.get(f) ?? [];
        routes.push(route.route);
        fileToRoutes.set(f, routes);
      }
    }
    for (const [, routes] of fileToRoutes) {
      if (routes.length > 1) {
        for (let i = 0; i < routes.length - 1; i++) {
          edges.push({ from: routes[i], to: routes[i + 1], isCircular: false });
        }
      }
    }
  } else {
    // Full file-level graph
    const importGraph = manifest.import_graph ?? {};

    // Build adjacency from routes
    const allFiles = new Set<string>();
    const childMap = new Map<string, Set<string>>();
    const parentMap = new Map<string, Set<string>>();

    // Collect files from routes
    for (const route of manifest.routes) {
      for (const f of route.branch_files) {
        allFiles.add(f);
      }
    }

    // Add dead files
    for (const d of manifest.dead_files) {
      allFiles.add(d.file);
    }

    // Build parent/child relationships from import graph
    for (const [file, imports] of Object.entries(importGraph)) {
      if (!allFiles.has(file)) allFiles.add(file);
      for (const imp of imports) {
        if (!allFiles.has(imp)) allFiles.add(imp);

        if (!childMap.has(file)) childMap.set(file, new Set());
        childMap.get(file)!.add(imp);

        if (!parentMap.has(imp)) parentMap.set(imp, new Set());
        parentMap.get(imp)!.add(file);
      }
    }

    // Assign depths via BFS from route page files (depth 0)
    const routeFiles = new Set(manifest.routes.map((r) => r.page_file));
    const depthMap = new Map<string, number>();
    const queue: [string, number][] = [];

    for (const rf of routeFiles) {
      if (!depthMap.has(rf)) {
        depthMap.set(rf, 0);
        queue.push([rf, 0]);
      }
    }

    while (queue.length > 0) {
      const [file, depth] = queue.shift()!;
      const children = childMap.get(file);
      if (!children) continue;
      for (const child of children) {
        if (!depthMap.has(child)) {
          depthMap.set(child, depth + 1);
          queue.push([child, depth + 1]);
        }
      }
    }

    // Assign depth to dead files (not reachable from routes)
    let maxDepth = 0;
    for (const d of depthMap.values()) {
      if (d > maxDepth) maxDepth = d;
    }
    for (const f of allFiles) {
      if (!depthMap.has(f)) {
        depthMap.set(f, maxDepth + 1);
      }
    }

    // Group files by depth for layout
    const depthGroups = new Map<number, string[]>();
    for (const [file, depth] of depthMap) {
      if (!depthGroups.has(depth)) depthGroups.set(depth, []);
      depthGroups.get(depth)!.push(file);
    }

    const NODE_SPACING_X = 200;
    const NODE_SPACING_Y = 80;

    for (const [depth, files] of depthGroups) {
      files.forEach((file, i) => {
        // Find which route this file belongs to (for coloring)
        let color = DEFAULT_NODE_COLOR;
        let classification: string | undefined;
        const isRoute = routeFiles.has(file);

        if (deadFileSet.has(file)) {
          color = DEAD_FILE_COLOR;
        } else if (isRoute) {
          const route = manifest.routes.find((r) => r.page_file === file);
          if (route) {
            color = CLASSIFICATION_COLORS[route.classification] ?? DEFAULT_NODE_COLOR;
            classification = route.classification;
          }
        }

        const isShared = (fileRouteCount.get(file) ?? 0) > 1;
        const children = Array.from(childMap.get(file) ?? []);

        const shortLabel = file.replace(/^src\//, "").replace(/\.(tsx?|jsx?)$/, "");

        nodes.set(file, {
          id: file,
          label: shortLabel,
          x: 60 + i * NODE_SPACING_X,
          y: 60 + depth * NODE_SPACING_Y,
          color,
          isShared,
          isDeadFile: deadFileSet.has(file),
          isRoute,
          classification,
          childCount: children.length,
          collapsed: collapseByDefault && !isRoute && depth > 1,
          children,
          parents: Array.from(parentMap.get(file) ?? []),
          depth,
        });
      });
    }

    // Build edges
    for (const [file, imports] of Object.entries(importGraph)) {
      for (const imp of imports) {
        if (nodes.has(file) && nodes.has(imp)) {
          edges.push({
            from: file,
            to: imp,
            isCircular: circularPairs.has(`${file}→${imp}`),
          });
        }
      }
    }
  }

  return { nodes: Array.from(nodes.values()), edges };
}

// ─── Short Label ─────────────────────────────────────────────────────────────

function shortPath(p: string): string {
  return p.replace(/^src\//, "").replace(/\.(tsx?|jsx?)$/, "");
}

// ─── HTML Generation ─────────────────────────────────────────────────────────

function generateHTML(manifest: ScanManifest, nodes: LayoutNode[], edges: LayoutEdge[]): string {
  const width = Math.max(1200, nodes.reduce((max, n) => Math.max(max, n.x + 200), 0));
  const height = Math.max(800, nodes.reduce((max, n) => Math.max(max, n.y + 100), 0));

  const nodesJSON = JSON.stringify(nodes);
  const edgesJSON = JSON.stringify(edges);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Import Graph — ${manifest.slug}</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    background: #0f172a; color: #e2e8f0;
  }
  #header {
    padding: 16px 24px; background: #1e293b;
    border-bottom: 1px solid #334155;
    display: flex; align-items: center; gap: 24px; flex-wrap: wrap;
  }
  #header h1 { font-size: 18px; font-weight: 600; }
  #header .stat { font-size: 13px; color: #94a3b8; }
  #header .stat b { color: #e2e8f0; }
  .legend {
    display: flex; gap: 16px; font-size: 12px; align-items: center;
    padding: 8px 24px; background: #1e293b; border-bottom: 1px solid #334155;
  }
  .legend-item { display: flex; align-items: center; gap: 4px; }
  .legend-dot {
    width: 12px; height: 12px; border-radius: 3px; display: inline-block;
  }
  #graph-container {
    overflow: auto; width: 100%; height: calc(100vh - 100px);
    cursor: grab;
  }
  #graph-container:active { cursor: grabbing; }
  svg text { font-family: 'SF Mono', 'Fira Code', monospace; font-size: 11px; }
  .node-group { cursor: pointer; }
  .node-group:hover rect { filter: brightness(1.3); }
  .node-label { fill: #e2e8f0; pointer-events: none; }
  .node-count { fill: #94a3b8; font-size: 9px; pointer-events: none; }
  .edge { fill: none; stroke: #475569; stroke-width: 1; }
  .edge-circular { stroke: #ef4444; stroke-dasharray: 6,3; stroke-width: 2; }
  .edge-arrow { fill: #475569; }
  .edge-arrow-circular { fill: #ef4444; }
  .tooltip {
    position: fixed; background: #1e293b; border: 1px solid #475569;
    padding: 8px 12px; border-radius: 6px; font-size: 12px;
    pointer-events: none; display: none; z-index: 100;
    max-width: 300px; line-height: 1.5;
  }
  .tooltip b { color: #60a5fa; }
  .collapsed-indicator {
    fill: #94a3b8; font-size: 10px; pointer-events: none;
  }
</style>
</head>
<body>
<div id="header">
  <h1>🗺️ Import Graph — ${manifest.slug}</h1>
  <span class="stat">Routes: <b>${manifest.routes.length}</b></span>
  <span class="stat">Files: <b>${manifest.total_files}</b></span>
  <span class="stat">Lines: <b>${manifest.total_lines.toLocaleString()}</b></span>
  <span class="stat">Circular deps: <b>${manifest.circular_deps.length}</b></span>
  <span class="stat">Dead files: <b>${manifest.dead_files.length}</b></span>
  <span class="stat">Scanned: <b>${manifest.timestamp}</b></span>
</div>
<div class="legend">
  <span class="legend-item"><span class="legend-dot" style="background:#22c55e"></span> EASY</span>
  <span class="legend-item"><span class="legend-dot" style="background:#eab308"></span> MEDIUM</span>
  <span class="legend-item"><span class="legend-dot" style="background:#f97316"></span> HARD</span>
  <span class="legend-item"><span class="legend-dot" style="background:#ef4444"></span> MEGA</span>
  <span class="legend-item"><span class="legend-dot" style="background:#60a5fa"></span> Shared component</span>
  <span class="legend-item"><span class="legend-dot" style="background:#9ca3af"></span> Dead file</span>
  <span class="legend-item"><span style="display:inline-block;width:24px;border-top:2px dashed #ef4444"></span> Circular dep</span>
</div>
<div id="graph-container">
  <svg id="graph" width="${width}" height="${height}"></svg>
</div>
<div class="tooltip" id="tooltip"></div>
<script>
(function() {
  const nodes = ${nodesJSON};
  const edges = ${edgesJSON};
  const svg = document.getElementById('graph');
  const tooltip = document.getElementById('tooltip');
  const container = document.getElementById('graph-container');
  const nodeMap = new Map();
  nodes.forEach(n => nodeMap.set(n.id, n));

  // Pan support
  let isPanning = false, panStartX = 0, panStartY = 0, scrollStartX = 0, scrollStartY = 0;
  container.addEventListener('mousedown', e => {
    if (e.target === svg || e.target.tagName === 'svg') {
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

  function render() {
    svg.innerHTML = '';
    // Defs for arrowheads
    const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
    defs.innerHTML = \`
      <marker id="arrow" viewBox="0 0 10 6" refX="10" refY="3" markerWidth="8" markerHeight="6" orient="auto-start-reverse">
        <path d="M0,0 L10,3 L0,6 Z" class="edge-arrow"/>
      </marker>
      <marker id="arrow-circ" viewBox="0 0 10 6" refX="10" refY="3" markerWidth="8" markerHeight="6" orient="auto-start-reverse">
        <path d="M0,0 L10,3 L0,6 Z" class="edge-arrow-circular"/>
      </marker>
    \`;
    svg.appendChild(defs);

    const visibleNodes = new Set();
    const collapsedNodes = new Set();
    nodes.forEach(n => {
      if (n.collapsed) { collapsedNodes.add(n.id); }
      else { visibleNodes.add(n.id); }
    });
    // Also hide children of collapsed nodes
    // (we show collapsed nodes themselves but hide their subtrees)

    // Draw edges first (behind nodes)
    const edgeGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    edges.forEach(e => {
      if (!visibleNodes.has(e.from) || !visibleNodes.has(e.to)) return;
      const fromNode = nodeMap.get(e.from);
      const toNode = nodeMap.get(e.to);
      if (!fromNode || !toNode) return;

      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('x1', fromNode.x + 80);
      line.setAttribute('y1', fromNode.y + 30);
      line.setAttribute('x2', toNode.x + 80);
      line.setAttribute('y2', toNode.y);
      line.setAttribute('class', e.isCircular ? 'edge edge-circular' : 'edge');
      line.setAttribute('marker-end', e.isCircular ? 'url(#arrow-circ)' : 'url(#arrow)');
      edgeGroup.appendChild(line);
    });
    svg.appendChild(edgeGroup);

    // Draw nodes
    nodes.forEach(n => {
      if (!visibleNodes.has(n.id)) return;
      const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      g.setAttribute('class', 'node-group');
      g.setAttribute('transform', 'translate(' + n.x + ',' + n.y + ')');

      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      const w = Math.max(160, n.label.length * 7 + 20);
      rect.setAttribute('width', w);
      rect.setAttribute('height', '30');
      rect.setAttribute('rx', '4');
      rect.setAttribute('fill', n.color + '22');
      rect.setAttribute('stroke', n.isShared ? '${SHARED_NODE_BORDER}' : n.color);
      rect.setAttribute('stroke-width', n.isRoute ? '2' : '1');
      if (n.isShared) {
        rect.setAttribute('stroke-dasharray', '4,2');
      }
      g.appendChild(rect);

      const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      text.setAttribute('x', '8');
      text.setAttribute('y', '19');
      text.setAttribute('class', 'node-label');
      text.textContent = n.label.length > 24 ? n.label.slice(0, 22) + '…' : n.label;
      g.appendChild(text);

      if (n.childCount > 0 && n.collapsed) {
        const badge = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        badge.setAttribute('x', String(w - 8));
        badge.setAttribute('y', '19');
        badge.setAttribute('text-anchor', 'end');
        badge.setAttribute('class', 'collapsed-indicator');
        badge.textContent = '+' + n.childCount;
        g.appendChild(badge);
      }

      // Click to toggle collapse
      g.addEventListener('click', (ev) => {
        ev.stopPropagation();
        n.collapsed = !n.collapsed;
        // Also toggle children visibility
        const childIds = n.children || [];
        childIds.forEach(cid => {
          const cn = nodeMap.get(cid);
          if (cn) cn.collapsed = n.collapsed;
        });
        render();
      });

      // Tooltip
      g.addEventListener('mouseenter', (ev) => {
        let html = '<b>' + n.id + '</b>';
        if (n.classification) html += '<br>Classification: ' + n.classification;
        if (n.isShared) html += '<br>Shared across multiple routes';
        if (n.isDeadFile) html += '<br>⚠️ Potentially dead file';
        if (n.childCount > 0) html += '<br>Imports: ' + n.childCount + ' files';
        if (n.parents.length > 0) html += '<br>Imported by: ' + n.parents.length + ' files';
        tooltip.innerHTML = html;
        tooltip.style.display = 'block';
        tooltip.style.left = (ev.clientX + 12) + 'px';
        tooltip.style.top = (ev.clientY + 12) + 'px';
      });
      g.addEventListener('mouseleave', () => { tooltip.style.display = 'none'; });

      svg.appendChild(g);
    });

    // Update SVG size
    let maxX = 0, maxY = 0;
    nodes.forEach(n => {
      if (!visibleNodes.has(n.id)) return;
      const w = Math.max(160, n.label.length * 7 + 20);
      if (n.x + w + 40 > maxX) maxX = n.x + w + 40;
      if (n.y + 60 > maxY) maxY = n.y + 60;
    });
    svg.setAttribute('width', Math.max(1200, maxX));
    svg.setAttribute('height', Math.max(800, maxY));
  }

  render();
})();
</script>
</body>
</html>`;
}

// ─── Main ────────────────────────────────────────────────────────────────────

const { manifestPath, outputPath } = parseArgs();
const manifest = loadManifest(manifestPath);

// Warn on >1000 nodes
if (manifest.total_files > 1000) {
  console.error(
    `⚠ Large codebase (${manifest.total_files} files). Generating route-level summary graph.`
  );
}

const { nodes, edges } = buildLayout(manifest);
const html = generateHTML(manifest, nodes, edges);

writeFileSync(outputPath, html, "utf-8");
console.log(`✓ Graph written to ${outputPath}`);
console.log(`  ${nodes.length} nodes, ${edges.length} edges`);
if (manifest.circular_deps.length > 0) {
  console.log(`  ⚠ ${manifest.circular_deps.length} circular dependencies highlighted`);
}
if (manifest.dead_files.length > 0) {
  console.log(`  🗑 ${manifest.dead_files.length} dead files shown in gray`);
}
