/**
 * visualize-graph.test.ts — HTML visualizer tests (~20 tests)
 *
 * Tests HTML generation, layout, toolbar rendering, progressive disclosure,
 * CSS edge rendering, and search/filter functionality.
 */

import { describe, test, expect } from "bun:test";
import * as path from "path";
import * as fs from "fs";

const VISUALIZE_GRAPH = path.join(__dirname, "visualize-graph.ts");
const BUN = process.execPath; // Full path to bun binary

function generateHTML(manifestJson: string): string {
  const tmpManifest = `/tmp/test-manifest-viz-${Date.now()}.json`;
  const tmpOutput = `/tmp/test-viz-output-${Date.now()}.html`;
  fs.writeFileSync(tmpManifest, manifestJson);
  try {
    Bun.spawnSync(
      [BUN, "run", VISUALIZE_GRAPH, "--manifest", tmpManifest, "--output", tmpOutput],
    );
    return fs.readFileSync(tmpOutput, "utf-8");
  } finally {
    fs.unlinkSync(tmpManifest);
    if (fs.existsSync(tmpOutput)) fs.unlinkSync(tmpOutput);
  }
}

const MANIFEST = JSON.stringify({
  slug: "test-project",
  timestamp: "2026-03-26T00:00:00Z",
  root: "/test",
  total_files: 10,
  total_lines: 1000,
  routes: [
    {
      route: "/",
      page_file: "src/pages/Home.tsx",
      branch_files: ["src/pages/Home.tsx", "src/components/Header.tsx"],
      branch_lines: 200,
      classification: "EASY",
      type: "page",
    },
    {
      route: "/about",
      page_file: "src/pages/About.tsx",
      branch_files: ["src/pages/About.tsx", "src/components/Header.tsx"],
      branch_lines: 1500,
      classification: "MEDIUM",
      type: "page",
    },
    {
      route: "/api/data",
      page_file: "src/api/data.ts",
      branch_files: ["src/api/data.ts"],
      branch_lines: 100,
      classification: "EASY",
      type: "api",
    },
  ],
  circular_deps: [
    { files: ["src/a.ts", "src/b.ts"], severity: "HIGH", cycle_length: 2 },
  ],
  dead_files: [
    { file: "src/orphan.ts", confidence: "HIGH", lines: 50 },
  ],
  import_graph: {
    "src/pages/Home.tsx": { lines: 100, imports: ["src/components/Header.tsx"], is_css: false },
    "src/components/Header.tsx": { lines: 50, imports: ["src/styles/main.css"], is_css: false },
    "src/styles/main.css": { lines: 20, imports: [], is_css: true },
    "src/pages/About.tsx": { lines: 80, imports: ["src/components/Header.tsx"], is_css: false },
    "src/api/data.ts": { lines: 60, imports: [], is_css: false },
  },
});

describe("visualize-graph: HTML structure", () => {
  let html: string;

  test("generates valid HTML", () => {
    html = generateHTML(MANIFEST);
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("<html");
    expect(html).toContain("</html>");
  });

  test("includes project name in title", () => {
    html = html || generateHTML(MANIFEST);
    expect(html).toContain("test-project");
  });

  test("includes stats in header", () => {
    html = html || generateHTML(MANIFEST);
    expect(html).toContain("Routes:");
    expect(html).toContain("Files:");
    expect(html).toContain("Lines:");
  });
});

describe("visualize-graph: toolbar (#20)", () => {
  let html: string;

  test("includes search box", () => {
    html = generateHTML(MANIFEST);
    expect(html).toContain('id="search-box"');
    expect(html).toContain('placeholder="Filter files');
  });

  test("includes classification filter checkboxes", () => {
    html = html || generateHTML(MANIFEST);
    expect(html).toContain('class="cls-filter"');
    expect(html).toContain('value="EASY"');
    expect(html).toContain('value="MEDIUM"');
    expect(html).toContain('value="HARD"');
    expect(html).toContain('value="MEGA"');
  });

  test("includes depth slider", () => {
    html = html || generateHTML(MANIFEST);
    expect(html).toContain('id="depth-slider"');
    expect(html).toContain('type="range"');
  });

  test("includes expand/collapse buttons", () => {
    html = html || generateHTML(MANIFEST);
    expect(html).toContain('id="expand-all-btn"');
    expect(html).toContain('id="collapse-all-btn"');
  });
});

describe("visualize-graph: progressive disclosure (#19)", () => {
  let html: string;

  test("starts with route-level summary", () => {
    html = generateHTML(MANIFEST);
    // Routes should be in the data, expandedRoutes starts empty
    expect(html).toContain("expandedRoutes");
    expect(html).toContain("const expandedRoutes = new Set()");
  });

  test("contains route data for expand/collapse", () => {
    html = html || generateHTML(MANIFEST);
    // Routes are serialized in the data
    expect(html).toContain('"route":"/"');
    expect(html).toContain('"route":"/about"');
    expect(html).toContain('"route":"/api/data"');
  });

  test("contains file data for subtree expansion", () => {
    html = html || generateHTML(MANIFEST);
    expect(html).toContain("src/pages/Home.tsx");
    expect(html).toContain("src/components/Header.tsx");
  });
});

describe("visualize-graph: CSS edges", () => {
  let html: string;

  test("defines CSS edge style", () => {
    html = generateHTML(MANIFEST);
    expect(html).toContain("edge-css");
  });

  test("defines CSS arrow marker", () => {
    html = html || generateHTML(MANIFEST);
    expect(html).toContain('id="arr-css"');
  });

  test("CSS files marked with isCss flag", () => {
    html = html || generateHTML(MANIFEST);
    expect(html).toContain('"isCss":true');
  });
});

describe("visualize-graph: keyboard navigation (#20)", () => {
  let html: string;

  test("includes keyboard shortcut hint", () => {
    html = generateHTML(MANIFEST);
    expect(html).toContain('id="kb-hint"');
    expect(html).toContain("search");
    expect(html).toContain("navigate");
    expect(html).toContain("Esc");
  });

  test("includes keyboard event listener", () => {
    html = html || generateHTML(MANIFEST);
    expect(html).toContain("keydown");
    expect(html).toContain("ArrowDown");
    expect(html).toContain("ArrowUp");
    expect(html).toContain("Escape");
  });
});

describe("visualize-graph: highlight chain", () => {
  let html: string;

  test("includes highlight chain computation", () => {
    html = generateHTML(MANIFEST);
    expect(html).toContain("computeHighlightChain");
    expect(html).toContain("highlightedNodes");
    expect(html).toContain("highlightedEdges");
  });

  test("includes upstream and downstream traversal", () => {
    html = html || generateHTML(MANIFEST);
    // The highlight chain function traverses both upstream and downstream
    expect(html).toContain("Downstream");
    expect(html).toContain("Upstream");
  });
});

describe("visualize-graph: status bar", () => {
  let html: string;

  test("includes status bar", () => {
    html = generateHTML(MANIFEST);
    expect(html).toContain('id="status-bar"');
    expect(html).toContain('id="status-nodes"');
    expect(html).toContain('id="status-edges"');
  });
});

describe("visualize-graph: dead files", () => {
  test("includes dead file data", () => {
    const html = generateHTML(MANIFEST);
    expect(html).toContain("src/orphan.ts");
    expect(html).toContain("dead");
  });
});

describe("visualize-graph: legend", () => {
  test("includes all classification colors in legend", () => {
    const html = generateHTML(MANIFEST);
    expect(html).toContain("#22c55e"); // EASY green
    expect(html).toContain("#eab308"); // MEDIUM yellow
    expect(html).toContain("#f97316"); // HARD orange
    expect(html).toContain("#ef4444"); // MEGA red
  });

  test("includes CSS and circular dep legend entries", () => {
    const html = generateHTML(MANIFEST);
    expect(html).toContain("Circular");
    expect(html).toContain("CSS");
  });
});
