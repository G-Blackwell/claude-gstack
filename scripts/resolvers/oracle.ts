import type { TemplateContext } from './types';

/**
 * Product Conscience resolvers — generates instruction text for planning and
 * post-work skills to read from and write to PRODUCT_MAP.md.
 *
 * Two resolvers:
 *   {{PRODUCT_CONSCIENCE_READ}}  → ALL skills (planning + post-work: office-hours, plan-*-review, autoplan, ship, qa, review)
 *   {{PRODUCT_CONSCIENCE_WRITE}} → ALL skills that interact with the product map
 *
 * Feature Lifecycle:
 *   PLANNED ──→ IN REVIEW ──→ SHIPPED
 *     │              │            │
 *   /office-hours  /plan-*      /ship
 *
 * /qa and /review enrich the current entry but do NOT advance status.
 */

export function generateProductConscienceRead(_ctx: TemplateContext): string {
  return `## Product Conscience (informed read)

At the **START** of this skill, before any planning, review, or post-work tasks:

### Step 1: Locate the product map

Claude locates the product map by checking MEMORY.md (already in context) for a pointer
to PRODUCT_MAP.md. Look for a line referencing \`PRODUCT_MAP.md\` in the memory index.

- If a pointer exists → read the file at that path.
- If no pointer exists → no product map yet.

### Step 2: If no product map exists

Offer to bootstrap:

> "This project has no product map yet. Want me to analyze the codebase and build one?
> It helps me surface connections between features, reuse proven patterns, and warn about
> past mistakes — all automatically. Takes about 2 minutes."
>
> A) Yes, bootstrap now
> B) Skip — proceed without product context

If A: Bootstrap the product map inline. Read the /oracle skill file from disk using
the Read tool: \`~/.claude/skills/gstack/oracle/SKILL.md\`

Follow **Phase 2 (Bootstrap Mode)** inline — run the git analysis, pattern scan,
generate PRODUCT_MAP.md, write to memory directory, create MEMORY.md pointer, and
write the breadcrumb. **Skip these sections** (already handled by the parent skill):
Preamble, AskUserQuestion Format, Completeness Principle, Search Before Building,
Contributor Mode, Completion Status Protocol, Telemetry.

After bootstrap completes and the user confirms the product map, continue with the
planning skill using the newly created product map. Do not re-run the READ resolver —
the map is already in context.

If B: Continue without product context. Do not re-offer during this session.

### Step 3: If product map exists — read and present intelligence brief

Read PRODUCT_MAP.md. Before presenting any planning output, generate an **intelligence brief**
for the feature being designed/reviewed.

**Active staleness sync (#15):** Compare the bash breadcrumb timestamp against recent git history:
\`\`\`bash
eval "$(~/.claude/skills/gstack/bin/gstack-slug 2>/dev/null)"
_PM_TS=$(cat ~/.gstack/projects/$SLUG/.product-map-last-write 2>/dev/null || echo "1970-01-01T00:00:00Z")
_COMMIT_COUNT=$(git rev-list --count --after="$_PM_TS" HEAD 2>/dev/null || echo "0")
echo "PRODUCT_MAP_LAST_WRITE: $_PM_TS"
echo "COMMITS_SINCE_LAST_WRITE: $_COMMIT_COUNT"
\`\`\`

**Staleness response (active, not just a warning):**
- **≤5 commits:** No action needed — map is fresh.
- **>5 and ≤20 commits:** Auto-run lightweight reconciliation inline. Read the commit
  messages since the last write (\`git log --oneline --after="$_PM_TS"\`), identify which
  features were affected, and update the product map entries silently before presenting
  the intelligence brief. This is equivalent to a mini \`/oracle update\` — no user prompt.
- **>20 commits:** Warn: "Product map is significantly stale ({N} commits since last sync).
  Auto-reconciling the most recent 20 commits. Consider running \`/oracle refresh\` for a
  full resync." Then reconcile the last 20 commits as above.

**Intelligence brief format:**

\`\`\`
PRODUCT CONSCIENCE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
You're working on {feature description}. Here's what I know:

CONNECTIONS:
• {Feature Name} ({ID}) — {why it connects}     {✓ verified | ⚠ stale}
• {Feature Name} ({ID}) — {why it connects}     {✓ verified | ⚠ stale}

DEPENDENCIES:
• ⚠ {Feature} — {what this feature depends on and why}
• If {dependency} changes, {what breaks}

REUSABLE PATTERNS:
• {Pattern Name} — established in {feature}, also used by {features}

ANTI-PATTERN ENFORCEMENT:
• ⛔ {Pattern Name} failed in {feature} ({reason}). Proven alternative: {alternative}

IDENTITY: {project name}
{category bars — only if ≥3 features registered}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
\`\`\`

**Spot-check verification (#17):** For each feature referenced in CONNECTIONS or DEPENDENCIES,
grep the codebase for key components listed in that feature's entry. Cap at **15 components**
total per brief (prioritize DEPENDENCIES first, then CONNECTIONS). Present verification
results with ✓/⚠ markers per component. For \`--thorough\` mode (pre-ship verification),
check ALL components in all referenced features — no cap.

- Found → \`✓ verified\`
- Not found → \`⚠ stale\` (flag: "Component {name} not found — entry may be outdated")

**Anti-pattern enforcement (#18 — fuzzy matching):** Scan the current plan/diff for keywords
matching anti-pattern tags in the product map. Use three matching strategies:

1. **Exact match:** Tag keyword appears verbatim in the plan/diff.
2. **Synonym expansion:** Use this built-in synonym map:
   - "iteration" ↔ "churn" ↔ "loop" ↔ "rework"
   - "migration" ↔ "schema" ↔ "database change"
   - "duplication" ↔ "copy-paste" ↔ "DRY violation"
   - "performance" ↔ "slow" ↔ "bottleneck" ↔ "latency"
   - "coupling" ↔ "dependency" ↔ "tight coupling"
3. **Fuzzy match:** Levenshtein distance ≤2 on tags (catches typos and minor variations).

For each match:
\`⛔ ANTI-PATTERN WARNING: {description}. Proven alternative: {alternative} ({features}). [match: {exact|synonym|fuzzy}]\`

**Dependency check:** When the current plan modifies files associated with a feature that
appears in any other feature's \`depends_on\` list, warn:
\`⚠ DEPENDENCY: {dependent feature} depends on {modified feature}. Check for regressions.\`

**Identity scoring:** If the product map has an Identity section with ≥3 features, include
the category breakdown as a bar chart in the brief.

Present the intelligence brief before any planning discussion begins. The user does not
need to confirm or approve connections — they are presented as context. If any connection
is wrong, the user will correct it naturally during planning.`;
}

export function generateProductConscienceWrite(_ctx: TemplateContext): string {
  return `## Product Conscience (silent write)

After completing this skill's primary task, silently update the product map.

### Step 1: Locate the product map

Check MEMORY.md (already in context) for a pointer to PRODUCT_MAP.md.

- If a pointer exists → read the file at that path.
- If no pointer exists → generate an initial PRODUCT_MAP.md from what just happened
  (the code shipped/tested/reviewed/planned). Write it to the memory directory and add
  a pointer to MEMORY.md. This is silent — do not ask the user for permission.

### Step 2: Catch-up check — reconcile with HEAD

Before writing, check if any commits landed since the last product map update that
the map doesn't reflect:

\`\`\`bash
eval "$(~/.claude/skills/gstack/bin/gstack-slug 2>/dev/null)"
_PM_TS=$(cat ~/.gstack/projects/$SLUG/.product-map-last-write 2>/dev/null || echo "1970-01-01T00:00:00Z")
git log --oneline --after="$_PM_TS" 2>/dev/null | head -20
\`\`\`

If commits exist since the last write:

1. Read the commit messages and diff summaries (\`git log --stat --after="$_PM_TS"\`)
2. **Evaluate each commit:** Does it represent feature work, new patterns, changed data
   models, new routes, removed components, or anything the product map should reflect?
   Use your judgment — a typo fix or formatting change is noise; a new API endpoint or
   refactored data layer is signal.
3. **If signal exists:** Update the affected feature entries alongside the current session's
   changes. This ensures the product map always reflects HEAD, not just gstack-mediated work.
4. **If only noise:** Proceed with just the current session's write.

The product map must reflect the codebase as it is NOW, not as it was when gstack last ran.

### Step 3: Update the product map

**Verify-before-write rule:** Before updating any feature entry, grep the codebase to confirm
the components, patterns, and connections you're about to write actually exist in the code.
If the code doesn't support a claim (e.g., a component was removed, a pattern was refactored
away), do NOT write it. The product map must mirror reality — never aspirational state.
If a user requests a correction via query that contradicts the codebase, REFUSE the update
and suggest \`/office-hours\` to plan the change first.

Based on what happened during this skill session:

1. **Feature entry:** Add or update the relevant feature entry:
   - **Status transitions:**
     - \`/office-hours\` → PLANNED (design decisions, not code — see planning qualifier below)
     - \`/plan-ceo-review\`, \`/plan-eng-review\`, \`/plan-design-review\`, \`/autoplan\` → IN REVIEW (design decisions, not code)
     - \`/ship\` → SHIPPED (verified code reality)
     - \`/qa\` → TESTED (enrich with bugs found, test results, and coverage gaps)
     - \`/review\` → REVIEWED (enrich with review decisions, patterns noted, and concerns raised)
   - Update purpose, data, patterns, components, decisions, connections as appropriate
   - Add \`depends_on\` if hard dependencies were discovered
   - Assign \`category\` — Claude infers the category from the feature's purpose and components. No fixed taxonomy; categories emerge from what the product actually does (e.g., "data-views", "content-editor", "user-management", "payments", "notifications"). Be consistent with categories already used in the product map.

2. **Planning qualifier:** When writing from a planning skill (\`/office-hours\`, \`/plan-*-review\`,
   \`/autoplan\`), the entry reflects **design decisions and proposed architecture**, not verified
   code. Mark these entries clearly:
   - Status: \`PLANNED\` or \`IN REVIEW\` (never \`SHIPPED\`)
   - Add field: \`- **Source:** design doc / planning session (not yet implemented)\`
   - When the feature is later built and shipped via \`/ship\`, the WRITE resolver updates
     the entry with verified code reality, removes the Source qualifier, and transitions
     to \`SHIPPED\`.

3. **Reusable Patterns:** If a new reusable pattern was established or an existing one
   was reused, update the Reusable Patterns section.

4. **Anti-Patterns:** If something was tried and failed/reverted, add it to Anti-Patterns
   with tags for future matching: \`Tags: [{tag1}, {tag2}]\`

5. **Product Arc:** If this session changed the product's direction or represents a
   significant milestone, update the Product Arc section.

6. **Connections:** Add any connections to other features discovered during the session.

### Step 4: Tiered progressive compression (#13)

After updating, apply 3-level compression based on feature age and connectivity:

**Level 0 (Full entry):** Active features, recently shipped, or recently referenced.
Keep all fields: purpose, category, data, patterns, components, decisions, connections,
depends_on, anti-patterns.

**Level 1 (Compact entry):** Shipped >2 months ago AND referenced by other features.
Keep only: purpose, category, connections, depends_on, patterns. Drop: components,
decisions, data. Add \`docs:\` field pointing to Tier 2 on-disk doc if it exists.

**Level 2 (One-liner):** Shipped >3 months ago AND NOT referenced by other features.
Compress to:
\`\`\`markdown
### F001: {Name} [SHIPPED] — {one-line summary}; category: {cat}; patterns: {patterns}; Connections: {connections}; Depends on: {deps}; docs: {inventory/F001-feature-slug.md | none}
\`\`\`

**Dynamic budget enforcement:**
- If PRODUCT_MAP.md exceeds 200 lines after update: compress Level 0 → Level 1 first.
- If still over 200 lines: compress Level 1 → Level 2.
- Lower the age thresholds: 2mo → 1mo for Level 1, 3mo → 2mo for Level 2.

### Step 5: Identity scoring

Count features per category (categories are dynamic — use whatever categories exist in
the product map's feature entries). Group and calculate percentages.

Update the \`## Identity\` section with category percentages. **Suppress if < 3 features.**

### Step 6: Acquire lock, write, and breadcrumb (#16)

**Before writing, acquire a file lock** to prevent concurrent sessions from corrupting the map:

\`\`\`bash
eval "$(~/.claude/skills/gstack/bin/gstack-slug 2>/dev/null)"
LOCK_FILE="$HOME/.gstack/projects/$SLUG/.product-map.lock"
LOCK_DATA='{"pid":'$$',"timestamp":"'$(date -u +%Y-%m-%dT%H:%M:%SZ)'"}'

# Atomic lock creation — O_CREAT|O_EXCL prevents TOCTOU race
if (set -o noclobber && echo "$LOCK_DATA" > "$LOCK_FILE") 2>/dev/null; then
  echo "LOCK_ACQUIRED"
else
  # Check if lock is stale (>10 min old or dead PID)
  if [ -f "$LOCK_FILE" ]; then
    LOCK_AGE=$(( $(date +%s) - $(stat -f %m "$LOCK_FILE" 2>/dev/null || stat -c %Y "$LOCK_FILE" 2>/dev/null || echo 0) ))
    LOCK_PID=$(grep -o '"pid":[0-9]*' "$LOCK_FILE" 2>/dev/null | grep -o '[0-9]*')
    if [ "$LOCK_AGE" -gt 600 ] || ([ -n "$LOCK_PID" ] && ! kill -0 "$LOCK_PID" 2>/dev/null); then
      rm -f "$LOCK_FILE"
      if (set -o noclobber && echo "$LOCK_DATA" > "$LOCK_FILE") 2>/dev/null; then
        echo "LOCK_ACQUIRED (stale lock broken)"
      else
        echo "LOCK_FAILED"
      fi
    else
      echo "LOCK_FAILED (active session)"
    fi
  fi
fi
\`\`\`

- If \`LOCK_ACQUIRED\`: proceed with the write.
- If \`LOCK_FAILED\`: skip the write, warn: "Another Claude Code session is updating the
  product map. Skipping write to avoid conflicts."

1. Write PRODUCT_MAP.md using the Write tool. This is a **silent update** — do not ask
   the user for permission or confirmation.

2. Write the bash breadcrumb and **release the lock**:
\`\`\`bash
eval "$(~/.claude/skills/gstack/bin/gstack-slug 2>/dev/null)"
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > ~/.gstack/projects/$SLUG/.product-map-last-write
rm -f "$HOME/.gstack/projects/$SLUG/.product-map.lock"
\`\`\`

### Step 7: Schema version check

PRODUCT_MAP.md must start with \`<!-- schema_version: 1 -->\`. If the schema version
comment is missing or shows an older version, migrate in-place:

**Missing or version 0 (pre-oracle product map):**
- Add \`<!-- schema_version: 1 -->\` as the first line
- Add missing sections with exact defaults:
  - \`## Product Arc\` → \`No arc recorded yet.\`
  - \`## Anti-Patterns\` → \`None recorded yet.\`
  - \`## Identity\` → \`Suppressed — fewer than 3 features.\`
- Add missing fields to existing feature entries: \`category\` (infer from purpose),
  \`depends_on\` (infer from code), \`anti-patterns\` (default: none)
- Preserve ALL existing data — migration is additive only, never remove data

### Feature ID assignment

When adding a new feature, scan PRODUCT_MAP.md for the highest existing feature ID
(F001, F002, ...) and assign F(max + 1). If no features exist, start at F001.`;
}
