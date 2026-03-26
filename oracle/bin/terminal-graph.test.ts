/**
 * terminal-graph.test.ts — Terminal ASCII output tests (~10 tests)
 *
 * Tests ANSI color handling, route tree rendering, circular dep display,
 * dead file display, and summary header generation.
 */

import { describe, test, expect } from "bun:test";
import * as path from "path";
import * as fs from "fs";

// Since terminal-graph.ts is a CLI script (not a module with exports),
// we test by running it with bun and checking stdout.

const TERMINAL_GRAPH = path.join(__dirname, "terminal-graph.ts");
const BUN = process.execPath; // Full path to bun binary

function runTerminalGraph(manifestJson: string, tty = false): string {
  const tmpFile = `/tmp/test-manifest-${Date.now()}.json`;
  fs.writeFileSync(tmpFile, manifestJson);
  try {
    const result = Bun.spawnSync(
      [BUN, "run", TERMINAL_GRAPH, "--manifest", tmpFile],
      { env: { ...process.env, FORCE_COLOR: tty ? "1" : "0" } }
    );
    return result.stdout.toString();
  } finally {
    fs.unlinkSync(tmpFile);
  }
}

const MINIMAL_MANIFEST = JSON.stringify({
  project: "test-project",
  total_files: 10,
  total_lines: 500,
  routes: [
    {
      path: "/",
      type: "page",
      page_file: "src/pages/Home.tsx",
      branch_lines: 200,
      branch_files: 3,
      branch_depth: 2,
      classification: "easy",
      session_slots: 1,
    },
    {
      path: "/about",
      type: "page",
      page_file: "src/pages/About.tsx",
      branch_lines: 1500,
      branch_files: 8,
      branch_depth: 4,
      classification: "medium",
      session_slots: 2,
    },
  ],
  circular_deps: [],
  dead_files: [],
  import_graph: {
    "src/pages/Home.tsx": { lines: 100, imports: ["src/components/Header.tsx"] },
    "src/components/Header.tsx": { lines: 50, imports: [] },
    "src/pages/About.tsx": { lines: 80, imports: [] },
  },
  estimated_sessions: { easy: 1, medium: 2, hard: 0, mega: 0, total_min: 2, total_max: 3 },
});

describe("terminal-graph: header", () => {
  test("renders project name", () => {
    const output = runTerminalGraph(MINIMAL_MANIFEST);
    expect(output).toContain("test-project");
  });

  test("renders file and line counts", () => {
    const output = runTerminalGraph(MINIMAL_MANIFEST);
    expect(output).toContain("Files: 10");
    expect(output).toContain("Lines: 500");
  });

  test("renders classification breakdown", () => {
    const output = runTerminalGraph(MINIMAL_MANIFEST);
    expect(output).toContain("EASY:1");
    expect(output).toContain("MED:1");
  });

  test("renders session estimates", () => {
    const output = runTerminalGraph(MINIMAL_MANIFEST);
    expect(output).toContain("Sessions:");
  });
});

describe("terminal-graph: route tree", () => {
  test("renders route paths", () => {
    const output = runTerminalGraph(MINIMAL_MANIFEST);
    expect(output).toContain("/");
    expect(output).toContain("/about");
  });

  test("renders page file paths", () => {
    const output = runTerminalGraph(MINIMAL_MANIFEST);
    expect(output).toContain("src/pages/Home.tsx");
  });

  test("renders classification labels", () => {
    const output = runTerminalGraph(MINIMAL_MANIFEST);
    expect(output).toContain("EASY");
    expect(output).toContain("MEDIUM");
  });
});

describe("terminal-graph: circular deps", () => {
  test("renders circular dependency section", () => {
    const manifest = JSON.parse(MINIMAL_MANIFEST);
    manifest.circular_deps = [
      { files: ["a.ts", "b.ts"], severity: "high", cycle_length: 2 },
    ];
    const output = runTerminalGraph(JSON.stringify(manifest));
    expect(output).toContain("CIRCULAR");
    expect(output).toContain("a.ts");
    expect(output).toContain("b.ts");
  });
});

describe("terminal-graph: dead files", () => {
  test("renders dead files section", () => {
    const manifest = JSON.parse(MINIMAL_MANIFEST);
    manifest.dead_files = [
      { file: "src/orphan.ts", confidence: "high", lines: 100 },
    ];
    const output = runTerminalGraph(JSON.stringify(manifest));
    expect(output).toContain("DEAD FILES");
    expect(output).toContain("src/orphan.ts");
    expect(output).toContain("100 lines");
  });
});

describe("terminal-graph: non-TTY output", () => {
  test("strips ANSI codes when not a TTY", () => {
    const output = runTerminalGraph(MINIMAL_MANIFEST, false);
    // Should not contain ANSI escape sequences
    expect(output).not.toMatch(/\x1b\[[0-9;]*m/);
  });
});
