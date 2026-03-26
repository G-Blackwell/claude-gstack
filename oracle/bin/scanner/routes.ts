/**
 * scanner/routes.ts — Route discovery for all frameworks (#3)
 *
 * AST-powered route discovery for:
 * - React Router: JSX <Route path="..." element={...}/>, createBrowserRouter(),
 *   nested children, lazy routes, layout routes, index routes
 * - TanStack Router: createFileRoute(), createRootRoute(), file-based routeTree.gen.ts
 * - Wouter: <Route path="..." component={...}/>
 * - Vue Router: createRouter({ routes: [...] })
 * - File-based routing: Next.js pages/app, SvelteKit, Nuxt, Remix, Astro
 * - API routes: Supabase Edge Functions
 * - Workers: src/workers, src/jobs, src/cron, src/webhooks
 *
 * DRY: detectFramework() returns router file content for reuse in route discovery.
 * Belt-and-suspenders: findPageFileForRoute() uses exact case-insensitive matching.
 */

import * as ts from "typescript";
import * as path from "path";
import * as fs from "fs";
import type { DiscoveredRoute } from "./core";

// ─── Framework Detection ────────────────────────────────────────────────────
export type Framework =
  | "react-router"
  | "tanstack-router"
  | "wouter"
  | "nextjs-pages"
  | "nextjs-app"
  | "nuxt"
  | "sveltekit"
  | "remix"
  | "astro"
  | "vue-router"
  | "file-based"
  | "unknown";

export interface FrameworkDetectionResult {
  framework: Framework;
  routerFile?: string;
  routerContent?: string;
}

/**
 * Detect framework and optionally return the router file content.
 * DRY: single pass — reads router files once for both detection and route discovery.
 */
export function detectFramework(root: string): FrameworkDetectionResult {
  // Next.js
  if (
    fs.existsSync(path.join(root, "next.config.js")) ||
    fs.existsSync(path.join(root, "next.config.ts")) ||
    fs.existsSync(path.join(root, "next.config.mjs"))
  ) {
    if (fs.existsSync(path.join(root, "app"))) return { framework: "nextjs-app" };
    if (fs.existsSync(path.join(root, "pages"))) return { framework: "nextjs-pages" };
    if (fs.existsSync(path.join(root, "src", "app"))) return { framework: "nextjs-app" };
    if (fs.existsSync(path.join(root, "src", "pages"))) return { framework: "nextjs-pages" };
    return { framework: "nextjs-pages" };
  }

  // Nuxt
  if (
    fs.existsSync(path.join(root, "nuxt.config.ts")) ||
    fs.existsSync(path.join(root, "nuxt.config.js"))
  ) {
    return { framework: "nuxt" };
  }

  // SvelteKit
  if (
    fs.existsSync(path.join(root, "svelte.config.js")) ||
    fs.existsSync(path.join(root, "svelte.config.ts"))
  ) {
    return { framework: "sveltekit" };
  }

  // Remix
  if (
    fs.existsSync(path.join(root, "remix.config.js")) ||
    fs.existsSync(path.join(root, "remix.config.ts"))
  ) {
    return { framework: "remix" };
  }

  // Astro
  if (
    fs.existsSync(path.join(root, "astro.config.mjs")) ||
    fs.existsSync(path.join(root, "astro.config.ts"))
  ) {
    return { framework: "astro" };
  }

  // Check package.json dependencies for router libraries
  const pkgJsonPath = path.join(root, "package.json");
  let deps: Record<string, string> = {};
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
      deps = { ...pkg.dependencies, ...pkg.devDependencies };
    } catch { /* ignore */ }
  }

  // SPA Router detection — check deps first, then scan router files
  const srcDir = path.join(root, "src");
  if (fs.existsSync(srcDir)) {
    // TanStack Router detection
    if (deps["@tanstack/react-router"]) {
      const routerFiles = ["routeTree.gen.ts", "router.tsx", "router.ts", "routes.tsx"];
      for (const f of routerFiles) {
        const fp = path.join(srcDir, f);
        if (fs.existsSync(fp)) {
          return {
            framework: "tanstack-router",
            routerFile: fp,
            routerContent: fs.readFileSync(fp, "utf-8"),
          };
        }
      }
      return { framework: "tanstack-router" };
    }

    // Wouter detection
    if (deps["wouter"]) {
      const routerFiles = ["App.tsx", "App.jsx", "router.tsx", "routes.tsx"];
      for (const f of routerFiles) {
        const fp = path.join(srcDir, f);
        if (!fs.existsSync(fp)) continue;
        const content = fs.readFileSync(fp, "utf-8");
        if (content.includes("wouter")) {
          return { framework: "wouter", routerFile: fp, routerContent: content };
        }
      }
      return { framework: "wouter" };
    }

    // React Router / Vue Router — scan router files
    const routerFiles = [
      "App.tsx", "App.jsx", "router.tsx", "router.ts",
      "routes.tsx", "routes.ts", "main.tsx", "main.ts",
    ];
    for (const f of routerFiles) {
      const fp = path.join(srcDir, f);
      if (!fs.existsSync(fp)) continue;
      const content = fs.readFileSync(fp, "utf-8");
      if (
        content.includes("react-router") ||
        content.includes("createBrowserRouter") ||
        content.includes("BrowserRouter")
      ) {
        return { framework: "react-router", routerFile: fp, routerContent: content };
      }
      if (
        content.includes("vue-router") ||
        content.includes("createRouter")
      ) {
        return { framework: "vue-router", routerFile: fp, routerContent: content };
      }
    }
  }

  // File-based (Vite plugin pages)
  if (
    fs.existsSync(path.join(root, "src", "pages")) &&
    (fs.existsSync(path.join(root, "vite.config.ts")) ||
      fs.existsSync(path.join(root, "vite.config.js")))
  ) {
    return { framework: "file-based" };
  }

  return { framework: "unknown" };
}

// ─── Route Discovery Dispatcher ─────────────────────────────────────────────
export function discoverRoutes(
  root: string,
  detection: FrameworkDetectionResult,
  viteAliases: Record<string, string> = {}
): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];

  switch (detection.framework) {
    case "react-router":
      routes.push(...discoverReactRouterRoutesAST(root, detection, viteAliases));
      break;
    case "tanstack-router":
      routes.push(...discoverTanStackRoutes(root, detection));
      break;
    case "wouter":
      routes.push(...discoverWouterRoutes(root, detection));
      break;
    case "vue-router":
      routes.push(...discoverVueRouterRoutes(root, detection));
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
      routes.push(...discoverFileBasedRoutes(root, path.join("src", "routes"), false));
      break;
    case "remix":
      routes.push(...discoverFileBasedRoutes(root, path.join("app", "routes"), false));
      break;
    case "astro":
      routes.push(...discoverFileBasedRoutes(root, path.join("src", "pages"), false));
      break;
    case "file-based":
      routes.push(...discoverFileBasedRoutes(root, path.join("src", "pages"), false));
      break;
    case "unknown":
      for (const dir of ["src/pages", "pages", "src/views", "src/screens", "app"]) {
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

// ─── React Router AST Discovery ─────────────────────────────────────────────

function discoverReactRouterRoutesAST(
  root: string,
  detection: FrameworkDetectionResult,
  viteAliases: Record<string, string> = {}
): DiscoveredRoute[] {
  const srcDir = path.join(root, "src");
  if (!fs.existsSync(srcDir)) return [];

  // Get router file content
  let content = detection.routerContent;
  let routerFilePath = detection.routerFile;

  if (!content) {
    const routerFiles = [
      "App.tsx", "App.jsx", "router.tsx", "router.ts",
      "routes.tsx", "routes.ts",
    ];
    for (const f of routerFiles) {
      const fp = path.join(srcDir, f);
      if (!fs.existsSync(fp)) continue;
      const c = fs.readFileSync(fp, "utf-8");
      if (
        c.includes("react-router") || c.includes("createBrowserRouter") ||
        c.includes("BrowserRouter")
      ) {
        content = c;
        routerFilePath = fp;
        break;
      }
    }
  }

  if (!content || !routerFilePath) return [];

  const sourceFile = ts.createSourceFile(
    routerFilePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );

  const routes: DiscoveredRoute[] = [];

  // Collect import → lazy file mappings from the source
  const importMap = buildImportMap(sourceFile, srcDir, root, viteAliases);

  // Walk AST for route definitions
  ts.forEachChild(sourceFile, function visit(node: ts.Node) {
    // JSX: <Route path="..." element={<Component/>} />
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      const tagName = node.tagName.getText(sourceFile);
      if (tagName === "Route") {
        const routeInfo = extractJSXRouteProps(node, sourceFile);
        if (routeInfo?.path) {
          const pageFile = resolveRouteElement(routeInfo.element, importMap, srcDir, root);
          if (pageFile) {
            routes.push({
              routePath: routeInfo.path.startsWith("/") ? routeInfo.path : `/${routeInfo.path}`,
              type: "page",
              pageFile,
            });
          }
        }
      }
    }

    // Object config: { path: "...", element: <Component/> } or createBrowserRouter([...])
    if (ts.isObjectLiteralExpression(node)) {
      const routeInfo = extractObjectRouteProps(node, sourceFile);
      if (routeInfo?.path) {
        const pageFile = resolveRouteElement(routeInfo.element, importMap, srcDir, root);
        if (pageFile) {
          routes.push({
            routePath: routeInfo.path.startsWith("/") ? routeInfo.path : `/${routeInfo.path}`,
            type: "page",
            pageFile,
          });
        }
      }
      // Handle index routes: { index: true, element: ... }
      if (routeInfo?.isIndex && !routeInfo?.path) {
        const pageFile = resolveRouteElement(routeInfo.element, importMap, srcDir, root);
        if (pageFile) {
          routes.push({ routePath: "/", type: "page", pageFile });
        }
      }
    }

    ts.forEachChild(node, visit);
  });

  // If AST found no routes, fall back to regex belt-and-suspenders
  if (routes.length === 0) {
    return discoverReactRouterRoutesRegex(root, content, srcDir);
  }

  return routes;
}

interface RouteProps {
  path?: string;
  element?: string; // component name or lazy expression text
  isIndex?: boolean;
  isLazy?: boolean;
}

function extractJSXRouteProps(
  node: ts.JsxSelfClosingElement | ts.JsxOpeningElement,
  sourceFile: ts.SourceFile
): RouteProps | null {
  const props: RouteProps = {};
  const attributes = node.attributes;

  for (const attr of attributes.properties) {
    if (!ts.isJsxAttribute(attr) || !attr.name) continue;
    const name = attr.name.getText(sourceFile);

    if (name === "path" && attr.initializer) {
      if (ts.isStringLiteral(attr.initializer)) {
        props.path = attr.initializer.text;
      } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
        if (ts.isStringLiteral(attr.initializer.expression)) {
          props.path = attr.initializer.expression.text;
        }
      }
    }

    if (name === "element" && attr.initializer) {
      if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
        props.element = attr.initializer.expression.getText(sourceFile);
      }
    }

    if (name === "Component" && attr.initializer) {
      if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
        props.element = attr.initializer.expression.getText(sourceFile);
      }
    }

    if (name === "lazy" && attr.initializer) {
      if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
        props.element = attr.initializer.expression.getText(sourceFile);
        props.isLazy = true;
      }
    }

    if (name === "index") {
      props.isIndex = true;
      // index can be a bare attribute (no value = true)
      if (!attr.initializer) {
        props.isIndex = true;
      }
    }
  }

  return (props.path || props.isIndex) ? props : null;
}

function extractObjectRouteProps(
  node: ts.ObjectLiteralExpression,
  sourceFile: ts.SourceFile
): RouteProps | null {
  const props: RouteProps = {};

  for (const prop of node.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const name = prop.name.getText(sourceFile);

    if (name === "path" && ts.isStringLiteral(prop.initializer)) {
      props.path = prop.initializer.text;
    }

    if (name === "element") {
      props.element = prop.initializer.getText(sourceFile);
    }

    if (name === "Component") {
      props.element = prop.initializer.getText(sourceFile);
    }

    if (name === "lazy") {
      props.element = prop.initializer.getText(sourceFile);
      props.isLazy = true;
    }

    if (name === "index") {
      if (prop.initializer.kind === ts.SyntaxKind.TrueKeyword) {
        props.isIndex = true;
      }
    }
  }

  return (props.path || props.isIndex) ? props : null;
}

/** Build a map of component name → relative file path from import declarations */
function buildImportMap(
  sourceFile: ts.SourceFile,
  srcDir: string,
  root: string,
  viteAliases: Record<string, string> = {}
): Map<string, string> {
  const map = new Map<string, string>();

  // Track import sources so we can follow wrapper functions to their definitions
  const importSources = new Map<string, string>(); // funcName → moduleSpecifier

  ts.forEachChild(sourceFile, (node: ts.Node) => {
    // import Component from "./pages/Component"
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;

      // Track all named imports for wrapper resolution (regardless of relative/alias)
      if (node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
        for (const el of node.importClause.namedBindings.elements) {
          importSources.set(el.name.text, specifier);
        }
      }
      if (node.importClause?.name) {
        importSources.set(node.importClause.name.text, specifier);
      }

      if (!specifier.startsWith(".")) return;

      const resolvedPath = resolveImportSpecifier(specifier, srcDir, root);
      if (!resolvedPath) return;

      // Default import
      if (node.importClause?.name) {
        map.set(node.importClause.name.text, resolvedPath);
      }
      // Named imports
      if (node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
        for (const el of node.importClause.namedBindings.elements) {
          map.set(el.name.text, resolvedPath);
        }
      }
    }

    // const Component = lazy(() => import("./pages/Component"))
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const lazyPath = extractLazyImportPath(decl.initializer, srcDir, root);
        if (lazyPath) {
          map.set(decl.name.text, lazyPath);
        }
      }
    }
  });

  // Second pass: resolve wrapper function calls like const X = createLazyRoute('key')
  // Must run after first pass so we know which names are already resolved
  ts.forEachChild(sourceFile, (node: ts.Node) => {
    if (!ts.isVariableStatement(node)) return;

    for (const decl of node.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      if (map.has(decl.name.text)) continue; // Already resolved via lazy() or direct import

      // const Component = wrapperFunc('routeKey')
      if (!ts.isCallExpression(decl.initializer)) continue;
      const callee = decl.initializer.expression;
      if (!ts.isIdentifier(callee)) continue;
      if (decl.initializer.arguments.length < 1) continue;
      const arg = decl.initializer.arguments[0];
      if (!ts.isStringLiteral(arg)) continue;

      // Skip known non-wrapper calls (lazy, React.lazy are handled above)
      if (callee.text === "lazy") continue;

      const funcSource = importSources.get(callee.text);
      if (!funcSource) continue;

      // Follow the import → find a route map object → resolve the key
      const resolved = resolveWrapperRouteMap(
        funcSource, arg.text, srcDir, root, viteAliases
      );
      if (resolved) {
        map.set(decl.name.text, resolved);
      }
    }
  });

  return map;
}

/** Extract the import path from lazy(() => import("./pages/X")) */
function extractLazyImportPath(
  node: ts.Expression,
  srcDir: string,
  root: string
): string | null {
  // React.lazy(() => import("...")) or lazy(() => import("..."))
  if (!ts.isCallExpression(node)) return null;

  const callee = node.expression;
  const isLazy =
    (ts.isIdentifier(callee) && callee.text === "lazy") ||
    (ts.isPropertyAccessExpression(callee) && callee.name.text === "lazy");

  if (!isLazy || node.arguments.length === 0) return null;

  const arg = node.arguments[0];
  if (!ts.isArrowFunction(arg) && !ts.isFunctionExpression(arg)) return null;

  // Body should be import("...")
  let body = arg.body;
  if (ts.isBlock(body)) {
    // { return import("...") }
    for (const stmt of body.statements) {
      if (ts.isReturnStatement(stmt) && stmt.expression) {
        body = stmt.expression;
        break;
      }
    }
  }

  if (
    ts.isCallExpression(body) &&
    body.expression.kind === ts.SyntaxKind.ImportKeyword &&
    body.arguments.length === 1 &&
    ts.isStringLiteral(body.arguments[0])
  ) {
    const specifier = body.arguments[0].text;
    return resolveImportSpecifier(specifier, srcDir, root);
  }

  return null;
}

/** Resolve a relative import specifier to a relative file path from root */
function resolveImportSpecifier(specifier: string, srcDir: string, root: string): string | null {
  const resolved = path.resolve(srcDir, specifier);
  const extensions = [".tsx", ".ts", ".jsx", ".js"];

  // Try exact match first
  for (const ext of extensions) {
    const fullPath = resolved + ext;
    if (fs.existsSync(fullPath)) return path.relative(root, fullPath);
  }

  // Try as directory with index
  for (const ext of extensions) {
    const indexPath = path.join(resolved, `index${ext}`);
    if (fs.existsSync(indexPath)) return path.relative(root, indexPath);
  }

  // Try without extension (already has one)
  if (fs.existsSync(resolved)) return path.relative(root, resolved);

  return null;
}

/** Resolve an import specifier that may use Vite aliases (e.g. @/pages/Dashboard) */
function resolveSpecifierWithAliases(
  specifier: string,
  srcDir: string,
  root: string,
  viteAliases: Record<string, string>
): string | null {
  // Relative imports — use existing resolver
  if (specifier.startsWith(".")) {
    return resolveImportSpecifier(specifier, srcDir, root);
  }

  // Try each alias prefix (sort longest-first to match most specific)
  const sorted = Object.entries(viteAliases).sort(
    (a, b) => b[0].length - a[0].length
  );
  for (const [alias, aliasPath] of sorted) {
    // Match "@" prefix for "@/..." or exact match
    if (specifier === alias || specifier.startsWith(alias + "/")) {
      const rest = specifier.slice(alias.length);
      const resolved = path.join(aliasPath, rest);
      const extensions = [".tsx", ".ts", ".jsx", ".js"];
      for (const ext of extensions) {
        if (fs.existsSync(resolved + ext)) return path.relative(root, resolved + ext);
      }
      for (const ext of extensions) {
        const indexPath = path.join(resolved, `index${ext}`);
        if (fs.existsSync(indexPath)) return path.relative(root, indexPath);
      }
      if (fs.existsSync(resolved)) return path.relative(root, resolved);
    }
  }

  return null;
}

/**
 * Follow a wrapper function import to find a route map object and resolve
 * a route key to its import path.
 *
 * Handles patterns like:
 *   // route-preloader.ts
 *   export const routes = { dashboard: () => import('@/pages/Dashboard'), ... }
 *   export const createLazyRoute = (key) => lazy(() => routes[key]())
 *
 *   // App.tsx
 *   const Dashboard = createLazyRoute('dashboard')
 */
function resolveWrapperRouteMap(
  moduleSpecifier: string,
  routeKey: string,
  srcDir: string,
  root: string,
  viteAliases: Record<string, string>
): string | null {
  // Resolve the wrapper module file
  const modulePath = resolveSpecifierWithAliases(moduleSpecifier, srcDir, root, viteAliases);
  if (!modulePath) return null;

  const absPath = path.resolve(root, modulePath);
  if (!fs.existsSync(absPath)) return null;

  const content = fs.readFileSync(absPath, "utf-8");
  const sf = ts.createSourceFile(
    absPath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX
  );
  const moduleDir = path.dirname(absPath);

  // Scan top-level variable declarations for route map objects
  // i.e. objects where values are () => import('...')
  let result: string | null = null;

  ts.forEachChild(sf, (node: ts.Node) => {
    if (result) return;
    if (!ts.isVariableStatement(node)) return;

    for (const decl of node.declarationList.declarations) {
      if (result) break;
      if (!decl.initializer) continue;

      // Handle `{ ... } as const` (TSAsExpression wrapping the object)
      let objExpr = decl.initializer;
      if (ts.isAsExpression(objExpr)) {
        objExpr = objExpr.expression;
      }

      if (!ts.isObjectLiteralExpression(objExpr)) continue;

      result = extractRouteMapEntry(objExpr, routeKey, sf, moduleDir, root, viteAliases);
    }
  });

  return result;
}

/** Extract an import path from a route map entry: { key: () => import('...') } */
function extractRouteMapEntry(
  obj: ts.ObjectLiteralExpression,
  key: string,
  sourceFile: ts.SourceFile,
  moduleDir: string,
  root: string,
  viteAliases: Record<string, string>
): string | null {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const propName = prop.name.getText(sourceFile);
    if (propName !== key) continue;

    // Value should be () => import('...')
    const init = prop.initializer;
    if (!ts.isArrowFunction(init) && !ts.isFunctionExpression(init)) continue;

    let body: ts.Node = init.body;
    if (ts.isBlock(body)) {
      for (const stmt of (body as ts.Block).statements) {
        if (ts.isReturnStatement(stmt) && stmt.expression) {
          body = stmt.expression;
          break;
        }
      }
    }

    if (
      ts.isCallExpression(body) &&
      (body as ts.CallExpression).expression.kind === ts.SyntaxKind.ImportKeyword &&
      (body as ts.CallExpression).arguments.length === 1 &&
      ts.isStringLiteral((body as ts.CallExpression).arguments[0])
    ) {
      const specifier = ((body as ts.CallExpression).arguments[0] as ts.StringLiteral).text;
      return resolveSpecifierWithAliases(specifier, moduleDir, root, viteAliases);
    }
  }

  return null;
}

/** Resolve a route's element/component reference to a file path */
function resolveRouteElement(
  element: string | undefined,
  importMap: Map<string, string>,
  srcDir: string,
  root: string
): string | null {
  if (!element) return null;

  // Extract ALL component names from JSX (handles wrappers like <Suspense><Dashboard /></Suspense>)
  const jsxMatches = element.matchAll(/<(\w+)/g);
  for (const match of jsxMatches) {
    const componentName = match[1];
    const mapped = importMap.get(componentName);
    if (mapped) return mapped;
  }

  // Direct component reference: Component
  const directMatch = element.match(/^(\w+)$/);
  if (directMatch) {
    const mapped = importMap.get(directMatch[1]);
    if (mapped) return mapped;
  }

  // Lazy import inline: lazy(() => import("./pages/X"))
  const lazyMatch = element.match(/import\(\s*['"]([^'"]+)['"]\s*\)/);
  if (lazyMatch) {
    return resolveImportSpecifier(lazyMatch[1], srcDir, root);
  }

  return null;
}

// ─── Regex Fallback (belt-and-suspenders) ───────────────────────────────────

function discoverReactRouterRoutesRegex(
  root: string,
  content: string,
  srcDir: string
): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];
  const routeRegex = /path:\s*['"]([^'"]+)['"]|path=\s*['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null;

  while ((match = routeRegex.exec(content)) !== null) {
    const routePath = match[1] || match[2];
    if (!routePath || routePath === "*") continue;

    const pageFile = findPageFileForRoute(content, routePath, srcDir);
    if (pageFile) {
      routes.push({
        routePath: routePath.startsWith("/") ? routePath : `/${routePath}`,
        type: "page",
        pageFile: path.relative(root, pageFile),
      });
    }
  }

  return routes;
}

// ─── TanStack Router Discovery ──────────────────────────────────────────────

function discoverTanStackRoutes(
  root: string,
  _detection: FrameworkDetectionResult
): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];
  const srcDir = path.join(root, "src");
  if (!fs.existsSync(srcDir)) return routes;

  // Check for file-based routing via routeTree.gen.ts
  const routeTreePath = path.join(srcDir, "routeTree.gen.ts");
  if (fs.existsSync(routeTreePath)) {
    const content = fs.readFileSync(routeTreePath, "utf-8");
    return parseTanStackRouteTree(content, root, srcDir);
  }

  // Fall back to scanning for createFileRoute / createRootRoute
  const routeDir = path.join(srcDir, "routes");
  if (fs.existsSync(routeDir)) {
    return scanTanStackRouteDir(routeDir, root);
  }

  return routes;
}

function parseTanStackRouteTree(
  content: string,
  root: string,
  srcDir: string
): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];
  const sourceFile = ts.createSourceFile(
    "routeTree.gen.ts",
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );

  // TanStack generates: import { Route as XImport } from './routes/path'
  // and creates route tree objects with path properties
  ts.forEachChild(sourceFile, (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (spec.startsWith("./routes/") || spec.startsWith("./")) {
        const resolved = resolveImportSpecifier(spec, srcDir, root);
        if (resolved) {
          // Extract the route path from the file path
          const routePath = spec
            .replace(/^\.\/routes/, "")
            .replace(/\.(lazy|route)$/, "")
            .replace(/\/index$/, "/")
            .replace(/\$/, ":")
            .replace(/^$/, "/");

          routes.push({
            routePath: routePath || "/",
            type: "page",
            pageFile: resolved,
          });
        }
      }
    }
  });

  return routes;
}

function scanTanStackRouteDir(routeDir: string, root: string): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];

  function walk(dir: string, prefix: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch { return; }

    for (const entry of entries) {
      if (entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        const segment = entry.name.replace(/^\$/, ":");
        walk(fullPath, `${prefix}${segment}/`);
      } else if (/\.(tsx?|jsx?)$/.test(entry.name)) {
        let routeName = entry.name
          .replace(/\.(tsx?|jsx?)$/, "")
          .replace(/\.(lazy|route)$/, "")
          .replace(/^\$/, ":");

        if (routeName === "index" || routeName === "__root") {
          routeName = "";
        }

        const routePath = `${prefix}${routeName}`.replace(/\/+$/, "") || "/";
        routes.push({
          routePath,
          type: "page",
          pageFile: path.relative(root, fullPath),
        });
      }
    }
  }

  walk(routeDir, "/");
  return routes;
}

// ─── Wouter Discovery ───────────────────────────────────────────────────────

function discoverWouterRoutes(
  root: string,
  detection: FrameworkDetectionResult
): DiscoveredRoute[] {
  const srcDir = path.join(root, "src");
  if (!fs.existsSync(srcDir)) return [];

  let content = detection.routerContent;
  let routerFilePath = detection.routerFile;

  if (!content) {
    const routerFiles = ["App.tsx", "App.jsx", "router.tsx", "routes.tsx"];
    for (const f of routerFiles) {
      const fp = path.join(srcDir, f);
      if (!fs.existsSync(fp)) continue;
      const c = fs.readFileSync(fp, "utf-8");
      if (c.includes("wouter")) {
        content = c;
        routerFilePath = fp;
        break;
      }
    }
  }

  if (!content || !routerFilePath) return [];

  // Wouter uses the same JSX pattern as React Router: <Route path="..." component={...}/>
  const sourceFile = ts.createSourceFile(
    routerFilePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );

  const importMap = buildImportMap(sourceFile, srcDir, root);
  const routes: DiscoveredRoute[] = [];

  ts.forEachChild(sourceFile, function visit(node: ts.Node) {
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      const tagName = node.tagName.getText(sourceFile);
      if (tagName === "Route") {
        const routeInfo = extractWouterRouteProps(node, sourceFile);
        if (routeInfo?.path) {
          const pageFile = resolveRouteElement(routeInfo.component, importMap, srcDir, root);
          if (pageFile) {
            routes.push({
              routePath: routeInfo.path.startsWith("/") ? routeInfo.path : `/${routeInfo.path}`,
              type: "page",
              pageFile,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  });

  return routes;
}

function extractWouterRouteProps(
  node: ts.JsxSelfClosingElement | ts.JsxOpeningElement,
  sourceFile: ts.SourceFile
): { path?: string; component?: string } | null {
  const props: { path?: string; component?: string } = {};

  for (const attr of node.attributes.properties) {
    if (!ts.isJsxAttribute(attr) || !attr.name) continue;
    const name = attr.name.getText(sourceFile);

    if (name === "path" && attr.initializer) {
      if (ts.isStringLiteral(attr.initializer)) {
        props.path = attr.initializer.text;
      }
    }

    if (name === "component" && attr.initializer) {
      if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
        props.component = attr.initializer.expression.getText(sourceFile);
      }
    }
  }

  return props.path ? props : null;
}

// ─── Vue Router Discovery ───────────────────────────────────────────────────

function discoverVueRouterRoutes(
  root: string,
  detection: FrameworkDetectionResult
): DiscoveredRoute[] {
  const srcDir = path.join(root, "src");
  if (!fs.existsSync(srcDir)) return [];

  let content = detection.routerContent;
  let routerFilePath = detection.routerFile;

  if (!content) {
    const routerFiles = ["router.ts", "router.js", "router/index.ts", "router/index.js"];
    for (const f of routerFiles) {
      const fp = path.join(srcDir, f);
      if (!fs.existsSync(fp)) continue;
      content = fs.readFileSync(fp, "utf-8");
      routerFilePath = fp;
      break;
    }
  }

  if (!content || !routerFilePath) return [];

  const sourceFile = ts.createSourceFile(
    routerFilePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );

  const routes: DiscoveredRoute[] = [];

  // Parse route objects from createRouter({ routes: [...] })
  ts.forEachChild(sourceFile, function visit(node: ts.Node) {
    if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const propName = prop.name.getText(sourceFile);

        if (propName === "path" && ts.isStringLiteral(prop.initializer)) {
          const routePath = prop.initializer.text;
          if (routePath === "*") return;

          // Look for component property in the same object
          let componentFile: string | null = null;
          for (const sibling of node.properties) {
            if (!ts.isPropertyAssignment(sibling)) continue;
            const sibName = sibling.name.getText(sourceFile);
            if (sibName === "component") {
              // Inline import: () => import("./views/Home.vue")
              const importPath = extractInlineImportPath(sibling.initializer, sourceFile);
              if (importPath) {
                componentFile = resolveImportSpecifier(importPath, srcDir, root);
              }
            }
          }

          if (componentFile) {
            routes.push({
              routePath: routePath.startsWith("/") ? routePath : `/${routePath}`,
              type: "page",
              pageFile: componentFile,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  });

  return routes;
}

function extractInlineImportPath(node: ts.Expression, _sourceFile: ts.SourceFile): string | null {
  // () => import("./views/Home.vue")
  if (ts.isArrowFunction(node)) {
    let body = node.body;
    if (ts.isBlock(body)) {
      for (const stmt of body.statements) {
        if (ts.isReturnStatement(stmt) && stmt.expression) {
          body = stmt.expression;
          break;
        }
      }
    }
    if (
      ts.isCallExpression(body) &&
      body.expression.kind === ts.SyntaxKind.ImportKeyword &&
      body.arguments.length === 1 &&
      ts.isStringLiteral(body.arguments[0])
    ) {
      return body.arguments[0].text;
    }
  }
  return null;
}

// ─── Page File Matching (belt-and-suspenders for regex fallback) ────────────

/**
 * Find page file for a route path. Uses exact case-insensitive matching
 * to avoid false positives from substring matching.
 * e.g., /user-profile should NOT match UserProfileSettings.tsx
 */
export function findPageFileForRoute(
  _routerContent: string,
  routePath: string,
  srcDir: string
): string | null {
  // Strip route to a name: /user-profile → userprofile
  const routeName = routePath
    .replace(/^\//, "")
    .replace(/[/:*]/g, "")
    .replace(/-/g, "");
  const pagesDir = path.join(srcDir, "pages");
  if (!fs.existsSync(pagesDir)) return null;

  // Try exact filename match (case-insensitive)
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

  // Exact case-insensitive match on filename stem (no substring matching)
  try {
    const files = fs.readdirSync(pagesDir);
    const targetLower = routeName.toLowerCase();
    for (const f of files) {
      const stem = f.replace(/\.(tsx?|jsx?)$/, "").toLowerCase().replace(/-/g, "");
      if (stem === targetLower) {
        return path.join(pagesDir, f);
      }
    }
  } catch {
    // ignore
  }

  return null;
}

// ─── File-Based Routes ──────────────────────────────────────────────────────
function discoverFileBasedRoutes(
  root: string,
  dir: string,
  isNextPages: boolean
): DiscoveredRoute[] {
  const fullDir = path.join(root, dir);
  if (!fs.existsSync(fullDir)) {
    const srcDir = path.join(root, "src", dir);
    if (!fs.existsSync(srcDir)) return [];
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
      let segment = entry.name
        .replace(/^\[\.\.\.(.+)\]$/, "*$1")
        .replace(/^\[\[\.\.\.(.+)\]\]$/, "*$1") // catch-all [[...slug]]
        .replace(/^\[(.+)\]$/, ":$1");
      routes.push(
        ...discoverFileBasedRoutesRecursive(
          root, fullPath, `${prefix}${segment}/`, isNextPages
        )
      );
    } else if (/\.(tsx?|jsx?|svelte|astro|vue)$/.test(entry.name)) {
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
      routeName = routeName
        .replace(/^\[\.\.\.(.+)\]$/, "*$1")
        .replace(/^\[\[\.\.\.(.+)\]\]$/, "*$1")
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

// ─── Next.js App Router ─────────────────────────────────────────────────────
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
      if (entry.name.startsWith("(") && entry.name.endsWith(")")) {
        routes.push(...discoverNextAppRoutesRecursive(root, fullPath, prefix));
      } else {
        let segment = entry.name
          .replace(/^\[\.\.\.(.+)\]$/, "*$1")
          .replace(/^\[\[\.\.\.(.+)\]\]$/, "*$1")
          .replace(/^\[(.+)\]$/, ":$1");
        routes.push(
          ...discoverNextAppRoutesRecursive(root, fullPath, `${prefix}${segment}/`)
        );
      }
    } else if (
      entry.name === "page.tsx" || entry.name === "page.jsx" ||
      entry.name === "page.ts" || entry.name === "page.js"
    ) {
      const routePath = prefix.replace(/\/+$/, "") || "/";
      routes.push({ routePath, type: "page", pageFile: path.relative(root, fullPath) });
    } else if (
      entry.name === "route.tsx" || entry.name === "route.ts" ||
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

// ─── API Routes ─────────────────────────────────────────────────────────────
function discoverApiRoutes(root: string): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];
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
    } catch { /* ignore */ }
  }
  return routes;
}

// ─── Workers ────────────────────────────────────────────────────────────────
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
    } catch { /* ignore */ }
  }
  return routes;
}
