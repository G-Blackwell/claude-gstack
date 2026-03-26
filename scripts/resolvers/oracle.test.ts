/**
 * oracle.test.ts — Resolver tests (~20 tests)
 *
 * Tests Product Conscience READ/WRITE resolvers:
 * - Staleness sync (#15)
 * - Spot-check verification (#17)
 * - Anti-pattern fuzzy matching (#18)
 * - File locking (#16)
 * - Tiered compression (#13)
 * - Export mode (#11)
 * - Shared map (#12)
 */

import { describe, test, expect } from "bun:test";
import {
  generateProductConscienceRead,
  generateProductConscienceWrite,
} from "./oracle";

// The resolvers return instruction strings (markdown templates).
// We test that the generated instructions contain the expected directives.

const CTX = {} as any; // TemplateContext is not used by oracle resolvers

describe("resolver: READ — staleness sync (#15)", () => {
  const readOutput = generateProductConscienceRead(CTX);

  test("includes staleness check instructions", () => {
    expect(readOutput).toContain("staleness");
  });

  test("includes commit counting logic", () => {
    expect(readOutput).toContain("COMMITS_SINCE_LAST_WRITE");
    expect(readOutput).toContain("git rev-list --count");
  });

  test("auto-reconciles for >5 commits", () => {
    expect(readOutput).toContain(">5 and");
    expect(readOutput).toContain("Auto-run lightweight reconciliation");
  });

  test("warns for >20 commits", () => {
    expect(readOutput).toContain(">20 commits");
    expect(readOutput).toContain("significantly stale");
  });

  test("includes breadcrumb timestamp check", () => {
    expect(readOutput).toContain(".product-map-last-write");
  });
});

describe("resolver: READ — spot-check (#17)", () => {
  const readOutput = generateProductConscienceRead(CTX);

  test("caps at 15 components", () => {
    expect(readOutput).toContain("15 components");
  });

  test("prioritizes DEPENDENCIES over CONNECTIONS", () => {
    expect(readOutput).toContain("prioritize DEPENDENCIES first");
  });

  test("includes thorough mode", () => {
    expect(readOutput).toContain("thorough");
    expect(readOutput).toContain("ALL components");
  });

  test("uses verification markers", () => {
    expect(readOutput).toContain("✓ verified");
    expect(readOutput).toContain("⚠ stale");
  });
});

describe("resolver: READ — anti-pattern fuzzy matching (#18)", () => {
  const readOutput = generateProductConscienceRead(CTX);

  test("includes synonym expansion", () => {
    expect(readOutput).toContain("Synonym expansion");
    expect(readOutput).toContain("iteration");
    expect(readOutput).toContain("churn");
  });

  test("includes fuzzy matching", () => {
    expect(readOutput).toContain("Fuzzy match");
    expect(readOutput).toContain("Levenshtein");
  });

  test("includes match type labels", () => {
    expect(readOutput).toContain("exact");
    expect(readOutput).toContain("synonym");
    expect(readOutput).toContain("fuzzy");
  });
});

describe("resolver: WRITE — file locking (#16)", () => {
  const writeOutput = generateProductConscienceWrite(CTX);

  test("includes lock acquisition", () => {
    expect(writeOutput).toContain(".product-map.lock");
    expect(writeOutput).toContain("LOCK_ACQUIRED");
  });

  test("includes stale lock detection", () => {
    expect(writeOutput).toContain("stale");
    expect(writeOutput).toContain("600"); // 10 min = 600 seconds
  });

  test("includes dead PID check", () => {
    expect(writeOutput).toContain("kill -0");
  });

  test("includes lock release", () => {
    expect(writeOutput).toContain("rm -f");
    expect(writeOutput).toContain(".product-map.lock");
  });

  test("warns on lock failure", () => {
    expect(writeOutput).toContain("LOCK_FAILED");
    expect(writeOutput).toContain("Another Claude Code session");
  });
});

describe("resolver: WRITE — tiered compression (#13)", () => {
  const writeOutput = generateProductConscienceWrite(CTX);

  test("includes 3-level compression", () => {
    expect(writeOutput).toContain("Level 0");
    expect(writeOutput).toContain("Level 1");
    expect(writeOutput).toContain("Level 2");
  });

  test("includes dynamic budget enforcement", () => {
    expect(writeOutput).toContain("200 lines");
    expect(writeOutput).toContain("budget");
  });

  test("includes age-based thresholds", () => {
    expect(writeOutput).toContain("2 months");
    expect(writeOutput).toContain("3 months");
  });

  test("includes docs pointer for compressed entries", () => {
    expect(writeOutput).toContain("docs:");
  });
});

describe("resolver: WRITE — schema version (#13 related)", () => {
  const writeOutput = generateProductConscienceWrite(CTX);

  test("includes schema version check", () => {
    expect(writeOutput).toContain("schema_version: 1");
  });

  test("includes migration instructions", () => {
    expect(writeOutput).toContain("Product Arc");
    expect(writeOutput).toContain("Anti-Patterns");
    expect(writeOutput).toContain("Identity");
  });
});

describe("resolver: WRITE — feature ID assignment", () => {
  const writeOutput = generateProductConscienceWrite(CTX);

  test("includes feature ID assignment", () => {
    expect(writeOutput).toContain("F001");
    expect(writeOutput).toContain("F(max + 1)");
  });
});

describe("resolver: WRITE — identity scoring", () => {
  const writeOutput = generateProductConscienceWrite(CTX);

  test("includes identity scoring", () => {
    expect(writeOutput).toContain("Identity");
    expect(writeOutput).toContain("category");
  });

  test("suppresses identity for < 3 features", () => {
    expect(writeOutput).toContain("3 features");
  });
});
