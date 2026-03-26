/**
 * scanner/aliases.ts — Vite alias resolution (#2)
 *
 * Two-tier approach:
 * 1. AST parse vite.config with ts.createSourceFile() — handles object literal,
 *    defineConfig() wrapper, array form [{find, replacement}], path.resolve(),
 *    import.meta.dirname, __dirname
 * 2. Runtime eval fallback — if AST finds unresolvable expressions, run
 *    bun --eval to import vite config and extract resolve.alias at runtime.
 *    Falls back to AST-only on eval failure.
 */

import * as ts from "typescript";
import * as path from "path";
import * as fs from "fs";

export interface AliasResult {
  aliases: Record<string, string>;
  method: "ast" | "eval" | "regex-fallback";
  warning?: string;
}

/**
 * Parse Vite config to extract resolve.alias mappings.
 * Returns a map of alias prefix → absolute directory path.
 */
export function parseViteAliases(
  root: string,
  noEval = false
): Record<string, string> {
  const result = parseViteAliasesDetailed(root, noEval);
  if (result.warning) {
    console.error(`Warning: ${result.warning}`);
  }
  return result.aliases;
}

/**
 * Detailed alias parsing with method reporting.
 */
export function parseViteAliasesDetailed(
  root: string,
  noEval = false
): AliasResult {
  const viteConfigs = ["vite.config.ts", "vite.config.js", "vite.config.mts"];

  for (const name of viteConfigs) {
    const configPath = path.join(root, name);
    if (!fs.existsSync(configPath)) continue;

    const content = fs.readFileSync(configPath, "utf-8");

    // Tier 1: AST parse
    const astResult = parseViteAliasesAST(content, root);
    if (astResult.aliases && Object.keys(astResult.aliases).length > 0) {
      if (!astResult.needsEval) {
        return { aliases: astResult.aliases, method: "ast" };
      }
    }

    // If AST found unresolvable expressions and eval is allowed, try runtime
    if (astResult.needsEval && !noEval) {
      const evalResult = parseViteAliasesEval(configPath, root);
      if (evalResult) {
        // Merge: eval results take priority over partial AST results
        const merged = { ...astResult.aliases, ...evalResult };
        return { aliases: merged, method: "eval" };
      }
      // Eval failed — use partial AST results
      return {
        aliases: astResult.aliases,
        method: "ast",
        warning: `Vite config has dynamic expressions that couldn't be resolved. Some aliases may be missing.`,
      };
    }

    // AST found aliases without needing eval
    if (Object.keys(astResult.aliases).length > 0) {
      return { aliases: astResult.aliases, method: "ast" };
    }

    // Fallback: regex (legacy approach for edge cases AST misses)
    const regexResult = parseViteAliasesRegex(content, root);
    if (Object.keys(regexResult).length > 0) {
      return { aliases: regexResult, method: "regex-fallback" };
    }

    break; // only try the first config found
  }

  return { aliases: {}, method: "ast" };
}

// ─── Tier 1: AST Parse ─────────────────────────────────────────────────────

interface ASTParseResult {
  aliases: Record<string, string>;
  needsEval: boolean;
}

function parseViteAliasesAST(content: string, root: string): ASTParseResult {
  const aliases: Record<string, string> = {};
  let needsEval = false;

  const sourceFile = ts.createSourceFile(
    "vite.config.ts",
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );

  // Find the default export or defineConfig call
  const configNode = findConfigObject(sourceFile);
  if (!configNode) {
    return { aliases, needsEval: false };
  }

  // Find resolve.alias property
  const aliasNode = findResolveAlias(configNode);
  if (!aliasNode) {
    return { aliases, needsEval: false };
  }

  // Parse the alias value
  if (ts.isObjectLiteralExpression(aliasNode)) {
    // Object form: { "@": path.resolve(__dirname, "src"), "~": "./lib" }
    for (const prop of aliasNode.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const key = getPropertyName(prop);
      if (!key) continue;

      const value = resolveStaticValue(prop.initializer, root);
      if (value !== null) {
        aliases[key] = value;
      } else {
        needsEval = true;
      }
    }
  } else if (ts.isArrayLiteralExpression(aliasNode)) {
    // Array form: [{ find: "@", replacement: path.resolve(...) }]
    for (const elem of aliasNode.elements) {
      if (!ts.isObjectLiteralExpression(elem)) continue;
      let find: string | null = null;
      let replacement: string | null = null;
      let replacementUnresolvable = false;

      for (const prop of elem.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const name = getPropertyName(prop);
        if (name === "find") {
          if (ts.isStringLiteral(prop.initializer)) {
            find = prop.initializer.text;
          } else if (ts.isRegularExpressionLiteral(prop.initializer)) {
            // Regex find — extract the pattern text
            const regexText = prop.initializer.text;
            const match = regexText.match(/^\/(.+)\/[gimsuy]*$/);
            if (match) find = match[1];
          }
        } else if (name === "replacement") {
          replacement = resolveStaticValue(prop.initializer, root);
          if (replacement === null) replacementUnresolvable = true;
        }
      }

      if (find && replacement) {
        aliases[find] = replacement;
      } else if (find && replacementUnresolvable) {
        needsEval = true;
      }
    }
  } else {
    // Alias is a variable reference or function call — needs eval
    needsEval = true;
  }

  return { aliases, needsEval };
}

/** Find the config object: default export, defineConfig() call, or module.exports */
function findConfigObject(sourceFile: ts.SourceFile): ts.ObjectLiteralExpression | null {
  let result: ts.ObjectLiteralExpression | null = null;

  ts.forEachChild(sourceFile, function visit(node: ts.Node) {
    // export default { ... }
    if (ts.isExportAssignment(node)) {
      const expr = unwrapExpression(node.expression);
      if (ts.isObjectLiteralExpression(expr)) {
        result = expr;
        return;
      }
      // export default defineConfig({ ... })
      if (ts.isCallExpression(expr)) {
        const arg = expr.arguments[0];
        if (arg && ts.isObjectLiteralExpression(arg)) {
          result = arg;
          return;
        }
      }
    }

    // const config = defineConfig({ ... }); export default config;
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (decl.initializer) {
          const expr = unwrapExpression(decl.initializer);
          if (ts.isCallExpression(expr)) {
            const callee = expr.expression;
            if (ts.isIdentifier(callee) && callee.text === "defineConfig") {
              const arg = expr.arguments[0];
              if (arg && ts.isObjectLiteralExpression(arg)) {
                result = arg;
                return;
              }
            }
          }
        }
      }
    }

    // module.exports = { ... }
    if (ts.isExpressionStatement(node) && ts.isBinaryExpression(node.expression)) {
      const bin = node.expression;
      if (
        bin.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(bin.left) &&
        ts.isIdentifier(bin.left.expression) &&
        bin.left.expression.text === "module" &&
        bin.left.name.text === "exports"
      ) {
        const expr = unwrapExpression(bin.right);
        if (ts.isObjectLiteralExpression(expr)) {
          result = expr;
        }
      }
    }
  });

  return result;
}

/** Find resolve.alias within a config object */
function findResolveAlias(config: ts.ObjectLiteralExpression): ts.Expression | null {
  for (const prop of config.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    if (getPropertyName(prop) !== "resolve") continue;

    const resolveObj = unwrapExpression(prop.initializer);
    if (!ts.isObjectLiteralExpression(resolveObj)) continue;

    for (const innerProp of resolveObj.properties) {
      if (!ts.isPropertyAssignment(innerProp)) continue;
      if (getPropertyName(innerProp) !== "alias") continue;
      return unwrapExpression(innerProp.initializer);
    }
  }
  return null;
}

/** Unwrap parenthesized, as-expression, satisfies, and type assertion expressions */
function unwrapExpression(node: ts.Expression): ts.Expression {
  while (true) {
    if (ts.isParenthesizedExpression(node)) {
      node = node.expression;
    } else if (ts.isAsExpression(node)) {
      node = node.expression;
    } else if (ts.isTypeAssertionExpression(node)) {
      node = node.expression;
    } else if (ts.isSatisfiesExpression(node)) {
      node = node.expression;
    } else {
      return node;
    }
  }
}

/** Get the string name of a property assignment */
function getPropertyName(prop: ts.PropertyAssignment): string | null {
  if (ts.isIdentifier(prop.name)) return prop.name.text;
  if (ts.isStringLiteral(prop.name)) return prop.name.text;
  if (ts.isComputedPropertyName(prop.name)) {
    const expr = prop.name.expression;
    if (ts.isStringLiteral(expr)) return expr.text;
  }
  return null;
}

/**
 * Attempt to statically resolve a value expression to an absolute path.
 * Handles: string literals, path.resolve(), path.join(), __dirname,
 * import.meta.dirname, fileURLToPath(import.meta.url), template literals.
 * Returns null if the expression can't be statically resolved.
 */
function resolveStaticValue(node: ts.Expression, root: string): string | null {
  node = unwrapExpression(node);

  // String literal: "./src" or "src"
  if (ts.isStringLiteral(node)) {
    return path.resolve(root, node.text);
  }

  // Template literal with no substitutions: `./src`
  if (ts.isNoSubstitutionTemplateLiteral(node)) {
    return path.resolve(root, node.text);
  }

  // path.resolve(...) or path.join(...)
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const obj = node.expression.expression;
    const method = node.expression.name.text;

    if (ts.isIdentifier(obj) && obj.text === "path" && (method === "resolve" || method === "join")) {
      const segments: string[] = [];
      let allResolvable = true;

      for (const arg of node.arguments) {
        const val = resolveStaticValue(arg, root);
        if (val !== null) {
          segments.push(val);
        } else {
          // Check for __dirname / import.meta.dirname
          const dirVal = resolveDirname(arg, root);
          if (dirVal !== null) {
            segments.push(dirVal);
          } else {
            allResolvable = false;
            break;
          }
        }
      }

      if (allResolvable && segments.length > 0) {
        return method === "resolve"
          ? path.resolve(...segments)
          : path.join(...segments);
      }
    }
  }

  // __dirname or import.meta.dirname
  const dirVal = resolveDirname(node, root);
  if (dirVal !== null) return dirVal;

  // new URL("./src", import.meta.url).pathname — common ESM pattern
  if (ts.isPropertyAccessExpression(node) && node.name.text === "pathname") {
    const obj = node.expression;
    if (ts.isNewExpression(obj) && ts.isIdentifier(obj.expression) && obj.expression.text === "URL") {
      const args = obj.arguments;
      if (args && args.length >= 1 && ts.isStringLiteral(args[0])) {
        return path.resolve(root, args[0].text);
      }
    }
  }

  // fileURLToPath(new URL("./src", import.meta.url))
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "fileURLToPath") {
    const arg = node.arguments[0];
    if (arg && ts.isNewExpression(arg) && ts.isIdentifier(arg.expression) && arg.expression.text === "URL") {
      const urlArgs = arg.arguments;
      if (urlArgs && urlArgs.length >= 1 && ts.isStringLiteral(urlArgs[0])) {
        return path.resolve(root, urlArgs[0].text);
      }
    }
  }

  return null;
}

/** Resolve __dirname or import.meta.dirname to the project root */
function resolveDirname(node: ts.Expression, root: string): string | null {
  // __dirname
  if (ts.isIdentifier(node) && node.text === "__dirname") {
    return root;
  }
  // import.meta.dirname
  if (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === "dirname" &&
    ts.isMetaProperty(node.expression)
  ) {
    return root;
  }
  return null;
}

// ─── Tier 2: Runtime Eval Fallback ──────────────────────────────────────────

function parseViteAliasesEval(
  configPath: string,
  root: string
): Record<string, string> | null {
  try {
    // Use bun --eval to import the config and extract resolve.alias
    const evalScript = `
      import config from "${configPath}";
      const cfg = typeof config === 'function' ? config({}) : config;
      const resolved = cfg?.default ?? cfg;
      const alias = resolved?.resolve?.alias;
      if (!alias) { console.log("{}"); process.exit(0); }
      if (Array.isArray(alias)) {
        const obj = {};
        for (const entry of alias) {
          if (entry.find && entry.replacement) obj[String(entry.find)] = entry.replacement;
        }
        console.log(JSON.stringify(obj));
      } else {
        console.log(JSON.stringify(alias));
      }
    `;

    const result = Bun.spawnSync(["bun", "--eval", evalScript], {
      cwd: root,
      timeout: 5000,
      env: { ...process.env, NODE_ENV: "production" },
    });

    if (result.exitCode !== 0) {
      const stderr = result.stderr.toString().trim();
      console.error(`Warning: Vite config eval failed — using AST-only. (${stderr.slice(0, 200)})`);
      return null;
    }

    const output = result.stdout.toString().trim();
    if (!output) return null;

    const parsed = JSON.parse(output);
    if (typeof parsed !== "object" || parsed === null) return null;

    // Resolve relative paths to absolute
    const aliases: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") {
        aliases[key] = path.isAbsolute(value) ? value : path.resolve(root, value);
      }
    }

    return aliases;
  } catch (e) {
    const msg = e instanceof Error ? e.message : "unknown error";
    console.error(`Warning: Vite config eval failed — using AST-only. (${msg})`);
    return null;
  }
}

// ─── Legacy Regex Fallback ──────────────────────────────────────────────────

function parseViteAliasesRegex(content: string, root: string): Record<string, string> {
  const aliases: Record<string, string> = {};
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
  return aliases;
}
