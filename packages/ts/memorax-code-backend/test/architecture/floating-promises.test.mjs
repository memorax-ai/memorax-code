import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const backend = fileURLToPath(new URL("../../", import.meta.url));

function hasThenableBranch(checker, expression) {
  const type = checker.getApparentType(checker.getTypeAtLocation(expression));
  return (type.isUnion() ? type.types : [type]).some((branch) => {
    const then = branch.getProperty("then");
    if (!then) return false;
    const member = checker.getTypeOfSymbolAtLocation(then, expression);
    return (member.isUnion() ? member.types : [member]).some((part) => part.getCallSignatures().length > 0);
  });
}

function handlesRejection(checker, expression) {
  const call = ts.skipOuterExpressions(expression);
  if (ts.isAwaitExpression(call) || ts.isVoidExpression(call)) return true;
  if (!ts.isCallExpression(call)) return false;
  const method = ts.skipOuterExpressions(call.expression);
  let name;
  if (ts.isPropertyAccessExpression(method)) name = method.name.text;
  else if (ts.isElementAccessExpression(method) && ts.isStringLiteralLike(method.argumentExpression)) name = method.argumentExpression.text;
  if (name !== "catch" && name !== "then") return false;
  const handler = call.arguments[name === "catch" ? 0 : 1];
  return Boolean(handler && hasThenableBranch(checker, method.expression)
    && checker.getTypeAtLocation(handler).getCallSignatures().length);
}

function floatingPromises(program, source, displayPath) {
  const checker = program.getTypeChecker();
  const failures = [];
  function visit(node) {
    if (ts.isExpressionStatement(node) && hasThenableBranch(checker, node.expression)
      && !handlesRejection(checker, node.expression)) {
      const { line, character } = source.getLineAndCharacterOfPosition(node.expression.getStart(source));
      failures.push(`${displayPath}:${line + 1}:${character + 1}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return failures;
}

test("Backend expression statements handle or explicitly discard their promises", () => {
  const path = join(backend, "tsconfig.json");
  const config = ts.readConfigFile(path, ts.sys.readFile);
  assert.equal(config.error, undefined);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, backend, {}, path);
  assert.deepEqual(parsed.errors, []);
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const src = join(backend, "src");
  const files = program.getRootFileNames().filter((file) =>
    !relative(src, file).startsWith("..") && file.endsWith(".ts") && !file.endsWith(".d.ts"));
  assert.ok(files.length, "expected Backend TypeScript sources");
  assert.deepEqual(files.flatMap((file) => floatingPromises(program, program.getSourceFile(file), relative(backend, file))), []);
});

test("the gate distinguishes handled promises, mixed unions and structural thenables", (t) => {
  const root = mkdtempSync(join(tmpdir(), "memorax-code-floating-promises-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "fixture.ts");
  const declarations = [
    "declare function task(): Promise<void>;",
    "declare const mixed: number | Promise<void>;",
    "declare const thenable: { then(): void };",
    "declare const plain: { then: string; catch(callback: () => void): Promise<void> };",
    "declare const callback: () => void;",
    "declare const optionalCallback: (() => void) | undefined;",
    "let retained: Promise<void>;",
    "async function example() {",
  ];
  const examples = [
    ["task();", true],
    ["mixed;", true],
    ["thenable;", true],
    ["plain;", false],
    ["plain.catch(callback);", true],
    ["retained = task();", true],
    ["task().then(callback);", true],
    ["task().then(callback, undefined);", true],
    ["task().catch();", true],
    ["task().catch(null);", true],
    ["task().catch(optionalCallback);", true],
    ["task().finally(callback);", true],
    ["await task();", false],
    ["void task();", false],
    ["task().then(undefined, callback);", false],
    ["(task().catch(callback));", false],
    ["task()['catch'](callback);", false],
  ];
  writeFileSync(file, [...declarations, ...examples.map(([line]) => "  " + line), "}"].join("\n"));
  const program = ts.createProgram([file], { strict: true, target: ts.ScriptTarget.ES2022, types: [] });
  const source = program.getSourceFile(file);
  assert.deepEqual(program.getSemanticDiagnostics(source).map((error) => error.messageText), []);
  assert.deepEqual(floatingPromises(program, source, "fixture.ts"), examples.flatMap(([, floats], index) =>
    floats ? [`fixture.ts:${declarations.length + index + 1}:3`] : []));
});
