import { execFileSync, spawnSync } from "node:child_process";
import { FUTURE_WINDOW_MS, formatVersion, guardNow, isValidVersion, migrations } from "./migration-versions.ts";

type DestructiveStatement =
  | { kind: "object"; name: string }
  | { kind: "column" | "enum value"; name: string; lastUsedIn: string | undefined };

const RELEASE_VERSION = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function compareVersions(left: string, right: string) {
  const rightParts = right.slice(1).split(".").map(BigInt);
  for (const [index, part] of left.slice(1).split(".").map(BigInt).entries()) {
    if (part !== rightParts[index]) return part > rightParts[index]! ? 1 : -1;
  }
  return 0;
}

function latestRelease(tags: string) {
  return tags
    .split("\n")
    .map((line) => line.split("\t")[1]?.replace(/^refs\/tags\//, "") ?? "")
    .filter((tag) => RELEASE_VERSION.test(tag))
    .sort(compareVersions)
    .at(-1);
}

// Tokenize top-level SQL so comments, strings and function bodies cannot supply
// keywords or statement separators. Preserve spelling for quoted identifiers.
function* sqlStatements(sql: string) {
  const lexer =
    /--[^\r\n]*|\/\*|((?:[uU]&)?"(?:[^"]|"")*")|([eE]'(?:[^'\\]|\\[\s\S]|'')*'|(?:[uU]&)?'(?:[^']|'')*')|(\$(?:[a-zA-Z_\u0080-\uffff][\w\u0080-\uffff]*)?\$)|[a-zA-Z_\u0080-\uffff][\w$\u0080-\uffff]*|[^\s]/g;
  let tokens: string[] = [];
  let startsAt = 0;
  let expressionDepth = 0;
  const routineHeaders: string[][] = [];
  for (let match = lexer.exec(sql); match; match = lexer.exec(sql)) {
    let token = match[0];
    if (match[3]) {
      const close = sql.indexOf(token, lexer.lastIndex);
      lexer.lastIndex = close < 0 ? sql.length : close + token.length;
      token = sql.slice(match.index, lexer.lastIndex);
    }
    if (token.startsWith("--")) continue;
    if (token === "/*") {
      const delimiters = /\/\*|\*\//g;
      delimiters.lastIndex = lexer.lastIndex;
      let depth = 1;
      for (let part = delimiters.exec(sql); part; part = delimiters.exec(sql)) {
        depth += part[0] === "/*" ? 1 : -1;
        if (depth === 0) break;
      }
      lexer.lastIndex = depth === 0 ? delimiters.lastIndex : sql.length;
      continue;
    }
    if (token === ";") {
      const closesRoutineBody = routineHeaders.length > 0 && tokens.length === 1 && tokens[0] === "end";
      if (closesRoutineBody) tokens = routineHeaders.pop()!;
      if (routineHeaders.length === 0 && tokens.length) yield { tokens, startsAt };
      tokens = [];
      expressionDepth = 0;
    } else {
      if (!tokens.length && routineHeaders.length === 0) startsAt = match.index;
      const normalized = match[1] || match[2] || match[3] ? token : token.toLowerCase();
      if (normalized === "(" || normalized === "[") expressionDepth++;
      if (normalized === ")" || normalized === "]") expressionDepth--;
      const opensBody = expressionDepth === 0 && normalized === "atomic" && tokens.at(-1) === "begin";
      tokens.push(normalized);
      if (opensBody && tokens[0] === "create") {
        const kind = tokens[1] === "or" && tokens[2] === "replace" ? tokens[3] : tokens[1];
        if (kind === "function" || kind === "procedure") {
          routineHeaders.push(tokens);
          tokens = [];
        }
      }
    }
  }
  const lastStatement = routineHeaders[0] ?? tokens;
  if (lastStatement.length) yield { tokens: lastStatement, startsAt };
}

function transactionOnlyCommand(tokens: string[], rollbackTo: boolean, prepareTransaction: boolean) {
  const [verb] = tokens;
  if (verb === "lock") return "LOCK";
  if (verb === "savepoint") return "SAVEPOINT";
  if (verb === "release") return "RELEASE SAVEPOINT";
  if (rollbackTo) return "ROLLBACK TO SAVEPOINT";
  if (verb === "declare") {
    const queryStart = tokens.indexOf("for", 2);
    if (tokens[queryStart - 2] !== "with" || tokens[queryStart - 1] !== "hold") return "DECLARE CURSOR";
  }
  if (prepareTransaction) return "PREPARE TRANSACTION";
  return undefined;
}

export function transactionErrors(sql: string) {
  const errors: string[] = [];
  let explicitTransaction = false;
  for (const { tokens, startsAt } of sqlStatements(sql)) {
    const [verb, keyword] = tokens;
    const transactionKeyword = keyword === "work" || keyword === "transaction" ? tokens[2] : keyword;
    const rollbackTo = verb === "rollback" && transactionKeyword === "to";
    const prepareTransaction =
      verb === "prepare" && keyword === "transaction" && tokens[2] !== "as" && tokens[2] !== "(";
    if (verb === "begin" || (verb === "start" && keyword === "transaction")) {
      explicitTransaction = true;
    } else if (["commit", "end", "rollback", "abort"].includes(verb ?? "") && !rollbackTo) {
      explicitTransaction &&= tokens.at(-2) === "and" && tokens.at(-1) === "chain";
    } else if (!explicitTransaction) {
      const command = transactionOnlyCommand(tokens, rollbackTo, prepareTransaction);
      if (command) {
        const line = sql.slice(0, startsAt).split(/\r\n|\r|\n/).length;
        errors.push(`Line ${line}: ${command} requires an explicit BEGIN transaction.`);
      }
    }
    if (prepareTransaction) explicitTransaction = false;
  }
  return errors;
}

function unicodeEscapeCharacter(literal: string | undefined) {
  if (!literal) return "\\";
  if (!/^e'/i.test(literal)) return literal.slice(1, -1);
  const value = literal.slice(2, -1);
  if (value === "\\b") return "\b";
  const numeric = /^\\(?:x([\da-f]{1,2})|u([\da-f]{4})|U([\da-f]{8})|([0-7]{1,3}))$/i.exec(value);
  if (numeric) {
    const octal = numeric[4];
    const codePoint = octal ? Number.parseInt(octal, 8) & 0xff : Number.parseInt(value.slice(2), 16);
    if (codePoint <= 0x10ffff) return String.fromCodePoint(codePoint);
  }
  return value.startsWith("\\") ? value.slice(1) : value;
}

function qualifiedName(tokens: readonly (string | undefined)[], start: number) {
  const parts: string[] = [];
  let name: string | undefined;
  let next = start;
  do {
    const token = tokens[next++];
    if (/^u&"/i.test(token ?? "")) {
      const content = token!.slice(3, -1).replaceAll('""', '"');
      let escapeCharacter = "\\";
      if (tokens[next] === "uescape") {
        let literal = tokens[next + 1];
        next += 2;
        while (literal && tokens[next]?.startsWith("'")) {
          literal = literal.slice(0, -1) + tokens[next]!.slice(1);
          next++;
        }
        escapeCharacter = unicodeEscapeCharacter(literal);
      }
      const marker = escapeCharacter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const escapes = new RegExp(`${marker}(${marker}|[\\da-fA-F]{4}|\\+[\\da-fA-F]{6})`, "g");
      name = content.replace(escapes, (_, value: string) =>
        value === escapeCharacter
          ? escapeCharacter
          : String.fromCodePoint(Number.parseInt(value.replace(/^\+/, ""), 16)),
      );
    } else if (token?.startsWith('"')) {
      name = token.slice(1, -1).replaceAll('""', '"');
    } else {
      name = token && /^[a-z_\u0080-\uffff][\w$\u0080-\uffff]*$/.test(token) ? token : undefined;
    }
    if (name !== undefined) parts.push(name);
    if (tokens[next] !== ".") break;
    next++;
  } while (name !== undefined);
  return { name, next, parts };
}

export function routineSettingErrors(sql: string) {
  const errors: string[] = [];
  for (const { tokens, startsAt } of sqlStatements(sql)) {
    const [verb, second, third] = tokens;
    const kind = verb === "create" && second === "or" && third === "replace" ? tokens[3] : second;
    if (verb !== "create" && verb !== "alter") continue;
    if (kind !== "function" && kind !== "procedure" && !(verb === "alter" && kind === "routine")) continue;

    let depth = 0;
    for (const [index, token] of tokens.entries()) {
      if (token === "(" || token === "[") depth++;
      if (token === ")" || token === "]") depth--;
      if (depth !== 0) continue;
      if (token !== "set") continue;

      const { next, parts } = qualifiedName(tokens, index + 1);
      const parameter = parts.join(".");
      const assignment = tokens[next];
      if (!parameter.includes(".")) continue;
      if (assignment !== "=" && assignment !== "to" && !(assignment === "from" && tokens[next + 1] === "current")) {
        continue;
      }
      const line = sql.slice(0, startsAt).split(/\r\n|\r|\n/).length;
      errors.push(
        `Line ${line}: ${verb.toUpperCase()} ${kind.toUpperCase()} cannot SET custom parameter ${parameter}. ` +
          "Use pg_catalog.set_config(name, value, true) in the routine body.",
      );
    }
  }
  return errors;
}

// Split lists of DROP targets and ALTER TABLE actions, while retaining commas
// inside function signatures, type modifiers and expressions.
function* commaSeparated(tokens: string[]) {
  let depth = 0;
  let start = 0;
  for (const [index, token] of tokens.entries()) {
    if (token === "(" || token === "[") depth++;
    if (token === ")" || token === "]") depth--;
    if (token === "," && depth === 0) {
      yield tokens.slice(start, index);
      start = index + 1;
    }
  }
  yield tokens.slice(start);
}

export function destructiveStatements(sql: string) {
  const statements: DestructiveStatement[] = [];
  for (const { tokens, startsAt } of sqlStatements(sql)) {
    const [verb, kind] = tokens;
    if (verb === "drop" && ["table", "view", "function", "type", "trigger"].includes(kind ?? "")) {
      const start = tokens[2] === "if" && tokens[3] === "exists" ? 4 : 2;
      for (const target of commaSeparated(tokens.slice(start))) {
        const { name } = qualifiedName(target, 0);
        if (name) statements.push({ kind: "object", name });
      }
      continue;
    }
    if (verb !== "alter" || (kind !== "table" && kind !== "type")) continue;
    let start = tokens[2] === "if" && tokens[3] === "exists" ? 4 : 2;
    if (tokens[start] === "only") start++;
    const { name: objectName, next } = qualifiedName(tokens, start);
    if (!objectName) continue;
    start = next + (tokens[next] === "*" ? 1 : 0);
    const previousLineEnd = sql.lastIndexOf("\n", startsAt - 1);
    const previousLineStart = previousLineEnd > 0 ? sql.lastIndexOf("\n", previousLineEnd - 1) + 1 : 0;
    const lastUsedIn = /^[ \t]*-- contract: last-used-in (v\d+\.\d+\.\d+)[ \t]*\r?\n[ \t]*$/.exec(
      sql.slice(previousLineStart, startsAt),
    )?.[1];
    for (const [action, target, ...rest] of commaSeparated(tokens.slice(start))) {
      if (kind === "type") {
        if (action === "rename" && target === "value" && rest[0]) {
          statements.push({ kind: "enum value", name: `${objectName}.${rest[0]}`, lastUsedIn });
        }
        continue;
      }
      if (action === "rename" && target === "to") {
        statements.push({ kind: "object", name: objectName });
      } else if (action === "drop" && target !== "constraint") {
        const column = target === "column" ? rest : [target, ...rest];
        const { name } = qualifiedName(column, column[0] === "if" && column[1] === "exists" ? 2 : 0);
        if (name) statements.push({ kind: "column", name: `${objectName}.${name}`, lastUsedIn });
      } else if (action === "rename" && target !== "constraint") {
        const column = target === "column" ? rest : [target, ...rest];
        const { name, next: afterName } = qualifiedName(column, 0);
        if (name && column[afterName] === "to") {
          statements.push({ kind: "column", name: `${objectName}.${name}`, lastUsedIn });
        }
      }
    }
  }
  return statements;
}

type DropSources = {
  base: string;
  latestRelease: string;
  packageVersion: string;
  references: (name: string, ref: string) => readonly string[];
};

export function dropSafety(statements: readonly DestructiveStatement[], sources: DropSources) {
  const errors: string[] = [];
  for (const statement of statements) {
    if (statement.kind === "object") {
      for (const ref of [sources.base, sources.latestRelease]) {
        const files = sources.references(statement.name, ref);
        if (files.length) errors.push(`${statement.name} is still referenced at ${ref}: ${files.join(", ")}`);
      }
      continue;
    }
    const version = statement.lastUsedIn;
    if (
      !version ||
      !RELEASE_VERSION.test(version) ||
      compareVersions(version, sources.latestRelease) > 0 ||
      compareVersions(version, sources.packageVersion) >= 0
    ) {
      errors.push(
        `${statement.kind} ${statement.name} requires -- contract: last-used-in vX.Y.Z directly above the statement, ` +
          `at or below ${sources.latestRelease} and older than ${sources.packageVersion}.`,
      );
    }
  }
  return errors;
}

const SOURCE_PATHS = [
  "packages",
  "apps",
  "scripts",
  ":(exclude)packages/core/src/database.types.ts",
  ...["test", "tests", "__tests__", "e2e", "fixture", "fixtures", "__fixtures__", "test-fixtures", "node_modules"].map(
    (directory) => `:(exclude,glob)**/${directory}/**`,
  ),
  ...["test", "spec", "probe", "fixture", "fixtures"].map((suffix) => `:(exclude,glob)**/*.${suffix}.*`),
];

function gitReferences(name: string, ref: string) {
  const result = spawnSync("git", ["grep", "-l", "-z", "-I", "-F", "-w", "-e", name, ref, "--", ...SOURCE_PATHS], {
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status === 1 && !result.stderr) return [];
  if (result.status !== 0) throw new Error(`Could not search ${ref} for ${name}: ${result.stderr || result.signal}`);
  return result.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(ref.length + 1));
}

function checkMigrationSql(paths: string[], base: string, head: string) {
  const migrations = paths.map((path) => ({
    path,
    sql: execFileSync("git", ["show", `${head}:${path}`], { encoding: "utf8" }),
  }));
  const sqlFailures = migrations.flatMap(({ path, sql }) =>
    [...transactionErrors(sql), ...routineSettingErrors(sql)].map((error) => `${path}: ${error}`),
  );
  if (sqlFailures.length) throw new Error(sqlFailures.join("\n"));

  const drops = migrations.flatMap(({ path, sql }) => {
    const statements = destructiveStatements(sql);
    return statements.length ? [{ path, statements }] : [];
  });
  if (!drops.length) return;
  const tag = latestRelease(
    execFileSync("git", ["ls-remote", "--tags", "--refs", "origin", "v*"], { encoding: "utf8" }),
  );
  if (!tag) throw new Error("Cannot check destructive migrations: origin has no stable vX.Y.Z release tag.");
  execFileSync("git", ["fetch", "--no-tags", "--depth=1", "origin", "tag", tag], { stdio: "pipe" });
  const packageVersion = `v${JSON.parse(execFileSync("git", ["show", `${head}:package.json`], { encoding: "utf8" })).version}`;
  if (!RELEASE_VERSION.test(packageVersion)) throw new Error(`Invalid package version: ${packageVersion}`);
  const sources = {
    base,
    latestRelease: tag,
    packageVersion,
    references: (name: string, ref: string) => gitReferences(name, ref === tag ? `refs/tags/${tag}` : ref),
  };
  const errors = drops.flatMap(({ path, statements }) =>
    dropSafety(statements, sources).map((error) => `${path}: ${error}`),
  );
  if (errors.length) throw new Error(errors.join("\n"));
}

export function planMigrations(
  base: string,
  baseline: ReadonlyMap<string, string>,
  head: ReadonlyMap<string, string>,
  now: number,
) {
  const errors: string[] = [];
  const versions = new Map<string, string>();
  const latest = [...baseline.values()].sort().at(-1);
  const newest = formatVersion(new Date(now + FUTURE_WINDOW_MS));
  for (const [path, version] of head) {
    const previous = versions.get(version);
    if (previous) errors.push(`Duplicate migration version ${version}: ${previous}, ${path}`);
    versions.set(version, path);
    if (baseline.has(path)) continue;
    if (!isValidVersion(version)) {
      errors.push(`New migration ${path} must have a valid UTC timestamp as its version.`);
    } else if (version.endsWith("00")) {
      errors.push(`New migration ${path} has a minute-rounded version. Use UTC seconds other than 00.`);
    } else if (version > newest) {
      errors.push(
        `New migration ${path} is more than 24 hours ahead of the current UTC time. Use a version no later than ${newest}.`,
      );
    }
    if (latest && version <= latest) {
      errors.push(`New migration ${path} must have a version strictly greater than ${latest} on ${base}`);
    }
  }
  if (errors.length) {
    // The current UTC time alone is not enough: the base may already hold a
    // version ahead of the clock, so the instruction states both bounds.
    const above = latest ? `, greater than ${latest} (the latest version on ${base})` : "";
    const clock = latest
      ? ` Start from the current UTC time (date -u +%Y%m%d%H%M%S) when it is above ${latest}; otherwise pick a time well inside the range rather than right after ${latest}, so concurrent authors do not collide.`
      : " Start from the current UTC time (date -u +%Y%m%d%H%M%S).";
    errors.push(
      `Renumber each rejected new migration: use distinct valid UTC versions with seconds other than 00${above} and no later than ${newest}, keeping your new migrations in their dependency order.${clock} Then rerun the guard.`,
    );
    throw new Error(errors.join("\n"));
  }
  return { latest, additions: [...head.keys()].filter((path) => !baseline.has(path)) };
}

function main() {
  const base = process.argv[2];
  if (!base) throw new Error("Usage: bun scripts/db/check-migrations.ts <base-ref> [head-ref]");
  const headRef = process.argv[3] ?? "HEAD";
  const head = migrations(headRef);
  const baseline = migrations(base);
  const { latest, additions } = planMigrations(base, baseline, head, guardNow());
  checkMigrationSql(additions, base, headRef);
  console.log(`Migration versions OK (${head.size} files; base ${base}, latest ${latest ?? "none"})`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
