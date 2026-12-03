import { SnakeCaseSchema } from '@crewaid/shared';
import ts from 'typescript';
import type { z } from 'zod';

import { parseJsonAnswer } from '../models/structured-answer.js';
import {
  CompiledSkillSchema,
  CompileRefused,
  toParamsSchema,
  type SkillParamsSchema,
} from './skill-compile.contract.js';

/**
 * The output validator.
 *
 * The acceptance criteria: "Generated scripts contain no `sleep(` or
 * `setTimeout(`. Enforced by a validator that retries once with a corrective
 * message before failing." The validator is the thing that decides an answer
 * is unusable, and it exists separately from the compile service so that
 * decision is a pure function of the answer — unit-testable without a model,
 * a database, or a queue in the way.
 *
 * What it judges, in order
 *
 * The raw reply text. The model is asked for a JSON object whose shape is in
 * the prompt (`answerInstructions`), because no capability record promises a
 * provider can constrain generation to a schema — so parsing and shape are
 * THIS file's verdict, not the transport's: a fenced or prose-wrapped object
 * is extracted, and anything that is not a `CompiledSkill` becomes defects the
 * corrective retry can act on, exactly like a semantic defect. What remains
 * after the shape are the two defects the shape cannot express:
 *
 * - a script the sandbox rules refuse (`validateSkillScript`: it waits by
 *   sleeping — the §6 timing rule — or does not parse, or reaches past `ctx`),
 *   and
 * - a name that is not snake_case (a regex, not a type).
 *
 * plus the assembly step that turns the model's flat parameter list into §3's
 * `paramsSchema` column, whose refusals (a parameter described twice) are
 * defects to repair rather than exceptions to throw.
 *
 * Why defects are sentences
 *
 * The same list is shown to two audiences: the model, in the corrective retry,
 * and — when the retry cannot fix it — the operator, on
 * `Recording.error`. Each sentence therefore says what is wrong AND
 * what the correct shape is, so it reads as direction to the model and as a
 * diagnosis to the person who recorded the task.
 */

/** The §6 output, assembled: exactly what would be stored in the columns. */
export interface ValidatedSkill {
  readonly name: string;
  readonly description: string;
  readonly paramsSchema: SkillParamsSchema;
  readonly steps: readonly string[];
  readonly script: string;
}

/** Either the usable skill, or the sentences saying why not. */
export type Verdict =
  | { readonly ok: true; readonly skill: ValidatedSkill }
  | { readonly ok: false; readonly defects: readonly string[] };

/** Where a predicate-shaped wait is written down; repeated in every catch. */
const WAIT_DIRECTION =
  'every wait must be `ctx.waitFor(async () => ..., timeoutMs)`, whose predicate answers whether the next step can go now';

/** A script's verdict: nothing to fix, or the sentences that say what to fix. */
export type ScriptVerdict =
  { readonly ok: true } | { readonly ok: false; readonly defects: readonly string[] };

/**
 * Judge a skill script against the sandbox rules, as TypeScript.
 *
 * WHY A PARSER AND NOT A SEARCH
 *
 * The check this replaces looked for the text `sleep(` and `setTimeout(`, so
 * `globalThis.setTimeout (r, 500)` passed it, `// no sleep( here` failed it,
 * and nothing at all was said about a script that imports `node:fs` or does
 * not parse. A skill is a module the runner imports with Node's type
 * stripping, so the rules are about the module's SYNTAX: does it parse, can
 * stripping run it, does it default-export the async function the runner
 * calls, and does it reach for anything other than `ctx`. Every one of those
 * is a question the TypeScript parser answers exactly. Only the parser runs —
 * no type checker, no program, no files — so this stays a pure function of
 * the text, cheap enough to run on every write.
 *
 * WHAT IT IS NOT
 *
 * It is not the security boundary. JavaScript has too many ways to name a
 * global for a deny-list to be complete, and the runner shares a machine with
 * every seat; the container is the boundary (D-040), and the bridge refuses
 * code inside a run on its own (D-252). This check is what keeps a
 * MODEL-WRITTEN script honest about the API it was given: a model that
 * reaches for `fetch`, `fs` or a timer has misunderstood the task, and the
 * defect sentence is what corrects it on the retry.
 *
 * Every defect is a sentence that names what is wrong and what to write
 * instead — the same audience rule as the rest of this file.
 */
export function validateSkillScript(source: string): ScriptVerdict {
  const syntax = syntaxDefects(source);
  if (syntax.length > 0) return { ok: false, defects: syntax };

  const file = ts.createSourceFile(
    'skill.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const found = new Map<string, string>();
  const add = (key: string, sentence: string) => {
    if (!found.has(key)) found.set(key, sentence);
  };

  if (!hasAsyncDefaultExport(file)) {
    add(
      'default-export',
      'the module does not `export default async function run(ctx, params) { ... }`; the runner ' +
        'imports the module and calls its default export, so that is the one export it needs',
    );
  }

  const visit = (node: ts.Node): void => {
    // Types are erased before the script runs, so nothing inside one can
    // reach anything: `cb: Function` is an annotation, not the constructor.
    if (ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
      return;
    }
    inspect(node, add);
    ts.forEachChild(node, visit);
  };
  visit(file);

  if (found.size === 0) return { ok: true };
  return { ok: false, defects: [...found.values()].slice(0, MAX_SCRIPT_DEFECTS) };
}

/** A retry message is read by a model; past this many, more sentences are noise. */
const MAX_SCRIPT_DEFECTS = 12;

/**
 * The parser's own complaints, located.
 *
 * `transpileModule` with `reportDiagnostics` is the public way to get the
 * SYNTACTIC diagnostics of one file without building a program — it never
 * reports a type error, which is right: the runner strips types without
 * checking them, so a type error is not a defect the runtime would see.
 */
function syntaxDefects(source: string): string[] {
  const output = ts.transpileModule(source, {
    fileName: 'skill.ts',
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  return (output.diagnostics ?? [])
    .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
    .slice(0, 3)
    .map((diagnostic) => {
      const text = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
      if (diagnostic.file === undefined || diagnostic.start === undefined) {
        return `the script has a syntax error: ${text}`;
      }
      const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
      return `the script has a syntax error at line ${line + 1}, column ${character + 1}: ${text}`;
    });
}

/** `export default async function …` or `export default async (…) => …`. */
function hasAsyncDefaultExport(file: ts.SourceFile): boolean {
  return file.statements.some((statement) => {
    if (ts.isFunctionDeclaration(statement)) {
      const modifiers = ts.getModifiers(statement) ?? [];
      const has = (kind: ts.SyntaxKind) => modifiers.some((modifier) => modifier.kind === kind);
      return (
        has(ts.SyntaxKind.ExportKeyword) &&
        has(ts.SyntaxKind.DefaultKeyword) &&
        has(ts.SyntaxKind.AsyncKeyword) &&
        statement.body !== undefined
      );
    }
    if (ts.isExportAssignment(statement) && statement.isExportEquals !== true) {
      const value = unwrapParentheses(statement.expression);
      return (
        (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) &&
        (ts.getModifiers(value) ?? []).some(
          (modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword,
        )
      );
    }
    return false;
  });
}

function unwrapParentheses(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

/**
 * Names a skill has no business using, and why.
 *
 * A skill is handed `ctx` and its params, and that is the whole API: the
 * prompt says "no imports, and no filesystem or network access". Each name
 * here is a way past that sentence — to the network (`fetch`, `WebSocket`),
 * to the process (`process`, `require`), to code from a string (`eval`,
 * `Function`), to every global at once (`globalThis`) — or a wait the timing
 * rule forbids.
 */
const FORBIDDEN_GLOBALS: ReadonlyMap<string, string> = new Map([
  ['fetch', 'a skill has no network access of its own; the browser it drives is `ctx.page`'],
  ['WebSocket', 'a skill has no network access of its own; the browser it drives is `ctx.page`'],
  [
    'XMLHttpRequest',
    'a skill has no network access of its own; the browser it drives is `ctx.page`',
  ],
  ['EventSource', 'a skill has no network access of its own; the browser it drives is `ctx.page`'],
  [
    'process',
    'a skill cannot read the process — its environment, arguments or exit; values it needs are params',
  ],
  ['require', 'a skill has no imports; everything it can use is on `ctx`'],
  ['module', 'a skill has no imports; everything it can use is on `ctx`'],
  ['globalThis', 'a skill reaches the machine only through `ctx`, never through the global object'],
  ['global', 'a skill reaches the machine only through `ctx`, never through the global object'],
  ['eval', 'a skill cannot run code from a string'],
  ['Function', 'a skill cannot build functions from strings'],
  ['Atomics', '`Atomics.wait` blocks for a guessed duration; ' + WAIT_DIRECTION],
  ['setInterval', 'a timer waits for a guessed duration; ' + WAIT_DIRECTION],
  ['setImmediate', 'a timer waits for a guessed duration; ' + WAIT_DIRECTION],
  ['__dirname', 'a skill has no filesystem of its own'],
  ['__filename', 'a skill has no filesystem of its own'],
]);

/** Members that are the same escapes reached through an object. */
const FORBIDDEN_MEMBERS: ReadonlyMap<string, string> = new Map([
  [
    'constructor',
    'reaching `.constructor` is how a script gets the Function constructor; a skill cannot build functions from strings',
  ],
  ['__proto__', 'a skill cannot rewrite prototypes'],
  ['fetch', 'a skill has no network access of its own; the browser it drives is `ctx.page`'],
  ['setInterval', 'a timer waits for a guessed duration; ' + WAIT_DIRECTION],
  ['setImmediate', 'a timer waits for a guessed duration; ' + WAIT_DIRECTION],
]);

/** The modules a model reaches for when it forgets it has `ctx`, named so the sentence can say why. */
const NODE_BUILTIN =
  /^(?:node:)?(?:fs|fs\/promises|child_process|net|http|https|http2|dgram|dns|tls|os|vm|worker_threads|cluster|process|module|inspector|v8)$/;

/** The agent bridge's address, in any spelling a model would write it. */
const BRIDGE_ADDRESS = /(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):7070\b/;

/** One node's defects, if it is one of the shapes a skill may not take. */
function inspect(node: ts.Node, add: (key: string, sentence: string) => void): void {
  // Syntax Node's type stripping cannot run: it removes types, and these are
  // not types — they compile to code, so the runner fails to load the module.
  if (ts.isEnumDeclaration(node) && !isAmbient(node)) {
    add(
      'enum',
      'the script declares a TypeScript `enum`, which Node’s type stripping cannot run; use a ' +
        'plain object or a union of string literals',
    );
  } else if (ts.isModuleDeclaration(node) && !isAmbient(node)) {
    add(
      'namespace',
      'the script declares a TypeScript `namespace`, which Node’s type stripping cannot run; use ' +
        'plain functions and objects in the module',
    );
  } else if (
    ts.isParameter(node) &&
    ts.isConstructorDeclaration(node.parent) &&
    hasAccessModifier(node)
  ) {
    add(
      'parameter-property',
      'the script uses a constructor parameter property, which Node’s type stripping cannot run; ' +
        'assign the field in the constructor body',
    );
  } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly) {
    add(
      'import-equals',
      'the script uses `import … = require(…)`; a skill has no imports — everything it can use is on `ctx`',
    );
  } else if (ts.isExportAssignment(node) && node.isExportEquals === true) {
    add(
      'export-equals',
      'the script uses `export =`; the runner needs `export default async function run(ctx, params)`',
    );
  } else if (ts.isDecorator(node)) {
    add('decorator', 'the script uses a decorator, which Node’s type stripping cannot run');
  }

  if (
    ts.isImportDeclaration(node) ||
    (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined)
  ) {
    const typeOnly = ts.isImportDeclaration(node)
      ? node.importClause?.isTypeOnly === true
      : node.isTypeOnly;
    // `import type` is erased before the module runs; anything else is loaded.
    if (
      !typeOnly &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const specifier = node.moduleSpecifier.text;
      add(
        `import:${specifier}`,
        `the script imports "${specifier}"; a skill has no imports — everything it can use is on \`ctx\`` +
          (NODE_BUILTIN.test(specifier)
            ? ', and it has no filesystem, process or network access of its own'
            : ''),
      );
    }
    return;
  }

  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    add(
      'dynamic-import',
      'the script uses a dynamic import `import(…)`; a skill has no imports — everything it can use is on `ctx`',
    );
  }
  if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
    add(
      'import-meta',
      'the script reads `import.meta`; a skill knows nothing about the file it was loaded from',
    );
  }

  // Waits, spelled the way the old literal check spelled them so a model that
  // met them in a corrective retry recognises the sentence.
  if (ts.isCallExpression(node)) {
    const callee = calleeName(node.expression);
    if (callee === 'sleep') {
      add(
        'sleep',
        `the script contains \`sleep(\` — a sleep waits for a guessed duration; ${WAIT_DIRECTION}`,
      );
    } else if (callee === 'setTimeout') {
      add(
        'setTimeout',
        `the script contains \`setTimeout(\` — a timer waits for a guessed duration; ${WAIT_DIRECTION}`,
      );
    }
  }
  if (ts.isIdentifier(node) && node.text === 'setTimeout' && isReference(node)) {
    add(
      'setTimeout',
      `the script contains \`setTimeout(\` — a timer waits for a guessed duration; ${WAIT_DIRECTION}`,
    );
  }

  if (ts.isIdentifier(node) && isReference(node)) {
    const why = FORBIDDEN_GLOBALS.get(node.text);
    if (why !== undefined) add(`global:${node.text}`, `the script uses \`${node.text}\` — ${why}`);
  }
  const member = memberName(node);
  if (member !== null) {
    if (member === 'setTimeout') {
      add(
        'setTimeout',
        `the script contains \`setTimeout(\` — a timer waits for a guessed duration; ${WAIT_DIRECTION}`,
      );
    }
    const why = FORBIDDEN_MEMBERS.get(member);
    if (why !== undefined) add(`member:${member}`, `the script reaches \`.${member}\` — ${why}`);
  }

  if (
    (ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)) &&
    BRIDGE_ADDRESS.test(node.text)
  ) {
    add(
      'bridge',
      'the script addresses the agent bridge on port 7070; a skill reaches its computer only through `ctx`',
    );
  }
}

function isAmbient(node: ts.EnumDeclaration | ts.ModuleDeclaration): boolean {
  return (ts.getModifiers(node) ?? []).some(
    (modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword,
  );
}

function hasAccessModifier(node: ts.ParameterDeclaration): boolean {
  return (ts.getModifiers(node) ?? []).some((modifier) =>
    [
      ts.SyntaxKind.PublicKeyword,
      ts.SyntaxKind.PrivateKeyword,
      ts.SyntaxKind.ProtectedKeyword,
      ts.SyntaxKind.ReadonlyKeyword,
      ts.SyntaxKind.OverrideKeyword,
    ].includes(modifier.kind),
  );
}

/** `sleep` for `sleep(…)`, `ctx.sleep(…)` and `timers.sleep(…)`; null otherwise. */
function calleeName(expression: ts.Expression): string | null {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (
    ts.isElementAccessExpression(expression) &&
    ts.isStringLiteralLike(expression.argumentExpression)
  ) {
    return expression.argumentExpression.text;
  }
  return null;
}

/** `name` for `x.name` and `x['name']`; null for every other node. */
function memberName(node: ts.Node): string | null {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
  return null;
}

/**
 * Whether an identifier names a VALUE in scope, rather than being a property
 * name, an object key, a label or an import/export specifier — `x.fetch`,
 * `{ process: 1 }` and `label:` are not the global they spell.
 */
function isReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isGetAccessor(parent) ||
      ts.isSetAccessor(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) return false;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return false;
  return true;
}

/**
 * Judge one model answer.
 *
 * Empty defect list = usable. Any defect = retryable (once) by the caller,
 * which is what the "retries once with a corrective message" means.
 */
export function validateCompiled(reply: string): Verdict {
  const parsed = parseJsonAnswer(reply);
  if (!parsed.ok) return { ok: false, defects: [parsed.problem] };

  const shape = CompiledSkillSchema.safeParse(parsed.value);
  if (!shape.success) {
    return { ok: false, defects: shapeDefects(shape.error.issues) };
  }
  return validateShape(shape.data);
}

/** The shape's verdict, over an answer the zod schema already admitted. */
function validateShape(answer: z.infer<typeof CompiledSkillSchema>): Verdict {
  const defects: string[] = [];

  const name = SnakeCaseSchema.safeParse(answer.name);
  if (!name.success) {
    defects.push(
      `the name "${String(answer.name)}" is not snake_case; use lower-case words joined by underscores, e.g. open_settings_panel`,
    );
  }

  if (typeof answer.script !== 'string') {
    defects.push('the answer has no script module');
  } else {
    const script = validateSkillScript(answer.script);
    if (!script.ok) defects.push(...script.defects);
  }

  const paramsSchema = assembleParams(answer, defects);
  const steps = assembleSteps(answer, defects);
  // `assembleParams`/`assembleSteps` push a defect on every path that returns
  // null, so the inner guard is unreachable — it is here so an empty
  // `defects` can never slip out of an `ok: false` verdict, and the outer
  // return is what narrows the types without a cast.
  if (paramsSchema === null || steps === null) {
    if (defects.length === 0) defects.push('the skill has no paramsSchema');
    return { ok: false, defects };
  }

  if (defects.length > 0) return { ok: false, defects };
  return {
    ok: true,
    skill: {
      // Reaching here means every check above passed, including the name's —
      // the same string the check parsed.
      name: answer.name,
      description: answer.description,
      paramsSchema,
      steps,
      script: answer.script,
    },
  };
}

/**
 * A zod rejection, as defect sentences.
 *
 * The retry asks the model to fix its answer, so each sentence names the field
 * the schema wanted and what it wanted to be — `"params" is missing` reads as
 * direction where `Invalid input: expected array, received undefined` reads as
 * a stack trace. Anything with no tighter phrasing keeps the schema's own
 * words.
 */
function shapeDefects(issues: readonly z.core.$ZodIssue[]): string[] {
  return issues.map((issue) => {
    const at = issue.path.length === 0 ? 'the answer' : `"${issue.path.join('.')}"`;
    // zod's own sentence ("Invalid input: expected array, received object")
    // carries the types; `received` the field is not populated for every
    // shape, so the wording is read off the message rather than the field.
    const typed = /^(?:Invalid input: )?expected (\S+), received (\S+)$/.exec(issue.message);
    if (typed !== null) {
      const [, expected, received] = typed;
      if (received === 'undefined') {
        return `${at} is missing; the schema asks for ${expected}`;
      }
      return `${at} must be ${expected}, not ${received}`;
    }
    return `${at}: ${issue.message}`;
  });
}

/**
 * The `paramsSchema`, or defects explaining why it cannot be assembled.
 *
 * The output schema names the field `paramsSchema`; the model is asked for a
 * flat parameter LIST (M3-BE-06 explains why) and this is where the two meet.
 * A missing list is a defect rather than a crash because the validator is a
 * pure function anyone can hand a hand-built answer to (M3-QA-03 does).
 */
function assembleParams(
  answer: z.infer<typeof CompiledSkillSchema>,
  defects: string[],
): SkillParamsSchema | null {
  if (!Array.isArray(answer.params)) {
    defects.push(
      'the skill has no paramsSchema; return the parameter list (an empty list when the task takes no arguments)',
    );
    return null;
  }

  let schema: SkillParamsSchema;
  try {
    schema = toParamsSchema(answer.params);
  } catch (error: unknown) {
    if (!(error instanceof CompileRefused)) throw error;
    // The assembler's refusal is a defect like any other — naming the
    // direction (one entry per argument) is what the corrective retry turns
    // into a fix.
    defects.push(`${error.message} — describe each argument exactly once`);
    return null;
  }

  // "every param needs a description". The shape asks for one, but an
  // empty string passes a `z.string` — a parameter the runner cannot
  // explain is one the person running the skill cannot fill in.
  for (const [param, spec] of Object.entries(schema.properties)) {
    if (spec.description.trim() === '') {
      defects.push(
        `the parameter "${param}" has no description; §6 requires one on every parameter`,
      );
    }
  }
  return schema;
}

/**
 * The plain-language summary, or defects explaining why it is unusable.
 *
 * The schema already bounds the list (≤ 30 entries, each ≤ 300 characters) and
 * maps a missing or mistyped one onto defect sentences through `shapeDefects`;
 * what it cannot express is emptiness — an empty array parses, and a summary
 * of nothing is exactly the review surface showing nothing, which is the
 * outcome this summary exists to prevent. Whitespace-only entries are the
 * same defect in a subtler form.
 */
function assembleSteps(
  answer: z.infer<typeof CompiledSkillSchema>,
  defects: string[],
): readonly string[] | null {
  if (answer.steps.length === 0) {
    defects.push(
      '"steps" is empty; describe what the skill does as one short plain-language step per action, in order',
    );
    return null;
  }
  if (answer.steps.some((step) => step.trim() === '')) {
    defects.push('"steps" has a blank entry; every step must say what happens');
    return null;
  }
  return answer.steps;
}
