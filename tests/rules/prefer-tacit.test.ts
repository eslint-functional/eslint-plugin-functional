import { createRequire } from "node:module";
import { isNativeError } from "node:util/types";
import { runInNewContext } from "node:vm";

import dedent from "dedent";
import { createRuleTester } from "eslint-vitest-rule-tester";
import {
  type CompilerOptions,
  ModuleKind,
  ScriptTarget,
  createCompilerHost,
  createProgram,
  createSourceFile,
  flattenDiagnosticMessageText,
  getPreEmitDiagnostics,
  transpileModule,
} from "typescript";
import { describe, expect, it } from "vitest";

import { name, rule } from "#/rules/prefer-tacit";

import { typescriptConfig } from "../utils/configs";

const equalType =
  "type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;";

type Outcome = { readonly ok: true; readonly value: unknown } | { readonly error: string };

const resolveResult = async (value: unknown): Promise<unknown> => {
  const resolved = await Promise.resolve(value);
  if (Array.isArray(resolved)) {
    return Promise.all(resolved.map(resolveResult));
  }
  if (
    Object.prototype.toString.call(resolved) === "[object Object]" &&
    typeof resolved === "object" &&
    resolved !== null
  ) {
    return Object.fromEntries(
      await Promise.all(Object.entries(resolved).map(async ([key, item]) => [key, await resolveResult(item)])),
    );
  }
  return resolved;
};

const evaluateResult = async (code: string, bindings: Readonly<Record<string, unknown>> = {}): Promise<Outcome> => {
  const { outputText } = transpileModule(code, {
    compilerOptions: {
      module: ModuleKind.CommonJS,
      target: ScriptTarget.ESNext,
    },
  });
  try {
    const result: unknown = runInNewContext(`${outputText}\nexports.result;`, {
      exports: {},
      require: createRequire(import.meta.url),
      ...bindings,
    });
    return { ok: true, value: await resolveResult(result) };
  } catch (error) {
    return { error: isNativeError(error) ? `${error.name}: ${error.message}` : String(error) };
  }
};

const getTypeDiagnostics = (code: string) => {
  const fileName = "prefer-tacit-rewrite.ts";
  const options: CompilerOptions = {
    strict: true,
    noEmit: true,
    target: ScriptTarget.ESNext,
    module: ModuleKind.NodeNext,
    types: ["node"],
  };
  const host = createCompilerHost(options);
  const program = createProgram([fileName], options, {
    ...host,
    getSourceFile: (path, version, onError, shouldCreateNewSourceFile) =>
      path === fileName
        ? createSourceFile(path, code, version)
        : host.getSourceFile(path, version, onError, shouldCreateNewSourceFile),
  });
  return getPreEmitDiagnostics(program);
};

const checkTypes = (code: string): void => {
  expect(getTypeDiagnostics(code).map(({ messageText }) => flattenDiagnosticMessageText(messageText, "\n"))).toEqual(
    [],
  );
};

describe(name, () => {
  describe("typescript", () => {
    const { valid, invalid } = createRuleTester({
      name,
      rule,
      configs: typescriptConfig,
    });

    const checkRewrite = async (
      testCase: Exclude<Parameters<typeof invalid>[0], string>,
      bindings?: Readonly<Record<string, unknown>>,
    ) => {
      const { testcase, result } = await invalid(testCase);
      const { code } = testcase;
      expect(result).toMatchSnapshot();

      const suggestions = result.messages.flatMap((message) =>
        (message.suggestions ?? []).map(
          ({ fix }) => result.output.slice(0, fix.range[0]) + fix.text + result.output.slice(fix.range[1]),
        ),
      );
      const rewrites = result.fixed ? [result.output, ...suggestions] : suggestions;
      expect(rewrites.length).toBeGreaterThan(0);

      const original = await evaluateResult(code, bindings);
      if ("ok" in original) {
        expect(original.value).toBeDefined();
      }
      await Promise.all(
        rewrites.map(async (rewrite) => {
          checkTypes(rewrite);
          expect(await evaluateResult(rewrite, bindings)).toEqual(original);
        }),
      );
    };

    it.each(["expression", "block"])("keeps a TypeScript suppression in the %s body", async (bodyKind) => {
      const call = dedent`
        f(
          // @ts-expect-error number is not a string
          x
        )
      `;
      const body = bodyKind === "block" ? `{ return ${call}; }` : call;
      const program = (callback: string) => dedent`
        function f(x: string) { return typeof x; }
        export const result = [1].map(${callback});
      `;
      const code = program(`x => ${body}`);
      await valid(code);
      checkTypes(code);
      expect(getTypeDiagnostics(program("f")).map(({ code: diagnosticCode }) => diagnosticCode)).toEqual([2345]);
    });

    it.each(["@ts-ignore", "@ts-nocheck", "eslint-disable", "eslint-disable-line", "eslint-disable-next-line"])(
      "keeps a wrapper containing %s",
      async (directive) => {
        await valid({
          code: dedent`
            function f(x: number) { return x * 2; }
            export const result = [1].map(x => {
              /* ${directive} */
              return f(x);
            });
          `,
          linterOptions: { reportUnusedDisableDirectives: "off" },
        });
      },
    );

    it("reports a wrapper when the suggestion preserves the suppression in its callee", async () => {
      await checkRewrite({
        code: dedent`
          const box = { f(x: number) { return x * 2; } };
          export const result = [1].map(x => box /* @ts-ignore */ .f(x));
        `,
        errors: ["generic"],
        options: [{ checkMemberExpressions: true }],
      });
    });

    it("reports visible functions and const aliases", async () => {
      await checkRewrite({
        code: dedent`
          function f(x: number) { return x + 1; }
          export const result = [1, 3].map(x => f(x));
        `,
        errors: ["generic"],
      });

      await checkRewrite({
        code: dedent`
          const f = (value: number) => value * 2;
          const alias = f;
          const next = alias;
          export const result = [2].map(value => next(value));
        `,
        errors: ["generic"],
      });
    });

    it("keeps the Boolean wrapper because Boolean also has a construct signature", async () => {
      await valid(dedent`
        const foo = [1, 2, 3].map(x => Boolean(x));
      `);
    });

    it("keeps wrappers around other built-ins", async () => {
      await valid({
        code: dedent`
          const foo = [2].map(x => Math.abs(x));
        `,
        options: [{ checkMemberExpressions: true }],
      });
    });

    it("reports function declarations that are just instantiations", async () => {
      await checkRewrite({
        code: dedent`
          function f<T>(x: T): T { return x; }
          function foo(x: number) { return f<number>(x); }
          export const result = [1, 3].map(foo);
        `,
        errors: ["generic"],
      });
    });

    it("compares resolved results and thrown errors", async () => {
      await checkRewrite({
        code: dedent`
          const double = (value: number) => Promise.resolve(value * 2);
          export const result = Promise.all([1, 3].map(value => double(value)));
        `,
        errors: ["generic"],
      });

      await checkRewrite({
        code: dedent`
          function fail(value: number): never { throw new Error(String(value)); }
          export const result = [1].map(value => fail(value));
        `,
        errors: ["generic"],
      });
    });

    it("resolves promises nested in arrays and objects", async () => {
      expect(
        await evaluateResult(dedent`
          export const result = [Promise.resolve({ value: [Promise.resolve(2)] })];
        `),
      ).toEqual({ ok: true, value: [{ value: [2] }] });

      expect(
        await evaluateResult(dedent`
          export const result = { values: [Promise.reject(new Error("nested"))] };
        `),
      ).toEqual({ error: "Error: nested" });
    });

    it("reports calls to function declarations across hoisted functions", async () => {
      await checkRewrite({
        code: dedent`
          function f(v: number) { return v * 2; }
          function run() { return [1, 3].map(v => f(v)); }
          export const result = run();
        `,
        errors: ["generic"],
      });

      await checkRewrite({
        code: dedent`
          function run() { return [1, 3].map(v => f(v)); }
          export const result = run();
          function f(v: number) { return v * 2; }
        `,
        errors: ["generic"],
      });
    });

    it("reports calls to a block-scoped function declaration", async () => {
      await checkRewrite({
        code: dedent`
          export const result = run();
          function run() {
            if (true) {
              function h(v: number) { return v * 2; }
              function mapValues() { return [1, 3].map(v => h(v)); }
              return mapValues();
            }
            return [];
          }
        `,
        errors: ["generic"],
      });
    });

    it("reports calls to a generator declaration through a hoisted function", async () => {
      await checkRewrite({
        code: dedent`
          function* f(v: number) { yield v * 2; }
          function run() { return [1, 3].map(v => f(v)).map(values => Array.from(values)); }
          export const result = run();
        `,
        errors: ["generic"],
      });
    });

    it("keeps an exported function's deferred read of a module const", async () => {
      await valid(dedent`
        const f = (v: number) => v * 2;
        export function run() { return [1, 3].map(v => f(v)); }
      `);
    });

    it.each([
      { definition: "const f = (v: number) => v * 2;", call: "f(v)", replacement: "f", binding: "f" },
      { definition: "const alias = double;", call: "alias(v)", replacement: "alias", binding: "alias" },
      {
        definition: "const box = { f(v: number) { return v * 2; } };",
        call: "box.f(v)",
        replacement: "box.f.bind(box)",
        binding: "box",
      },
    ])("keeps reads of $binding deferred across switch cases", async ({ definition, call, replacement, binding }) => {
      const code = dedent`
        function pick(n: number) {
          const double = (v: number) => v * 2;
          const values: number[] = [];
          switch (n) {
            case 1: ${definition}
            case 2: return values.map(v => ${call});
          }
          return [];
        }
        export const result = pick(2);
      `;
      await valid({ code, options: [{ checkMemberExpressions: true }] });
      expect(await evaluateResult(code)).toEqual({ ok: true, value: [] });
      expect(await evaluateResult(code.replace(`v => ${call}`, replacement))).toEqual({
        error: `ReferenceError: Cannot access '${binding}' before initialization`,
      });
    });

    it("reports a wrapper in the same switch case as its callee", async () => {
      await checkRewrite({
        code: dedent`
          function pick(n: number) {
            switch (n) {
              case 1:
                const f = (v: number) => v * 2;
                return [1, 3].map(v => f(v));
              default:
                return [];
            }
          }
          export const result = pick(1);
        `,
        errors: ["generic"],
      });
    });

    it("reports wrappers around consts initialized in the same function", async () => {
      await checkRewrite({
        code: dedent`
          export const result = [1, 3].map(setup());
          function setup() {
            const double = (value: number) => value * 2;
            return (value: number) => double(value);
          }
        `,
        errors: ["generic"],
      });
    });

    it.each([
      {
        definition: "const double = (v: number) => v * 2;",
        body: "return [(v: number) => double(v)];",
        rewrittenBody: "return [double];",
        binding: "double",
      },
      {
        definition: "const box = { f(v: number) { return v * 2; } };",
        body: "return [(v: number) => box.f(v)];",
        rewrittenBody: "return [box.f.bind(box)];",
        binding: "box",
      },
      {
        definition: "const f = (v: number) => v * 2;",
        body: "function g(v: number) { return f(v); } return [g];",
        rewrittenBody: "const g = f; return [g];",
        binding: "f",
      },
      {
        definition: "const double = (v: number) => v * 2; const alias = double;",
        body: "return [(v: number) => alias(v)];",
        rewrittenBody: "return [alias];",
        binding: "alias",
      },
    ])(
      "keeps wrappers that defer reading $binding in a hoisted function",
      async ({ definition, body, rewrittenBody, binding }) => {
        const code = dedent`
          const hs = setup();
          ${definition}
          export const result = hs.map(h => h(3));
          function setup() { ${body} }
        `;
        await valid({ code, options: [{ checkMemberExpressions: true }] });
        expect(await evaluateResult(code)).toEqual({ ok: true, value: [6] });
        expect(await evaluateResult(code.replace(body, rewrittenBody))).toEqual({
          error: `ReferenceError: Cannot access '${binding}' before initialization`,
        });
      },
    );

    it("keeps methods and accessors that forward calls", async () => {
      await valid(dedent`
        function f(v: number) { return v * 2; }
        function getValue() { return 1; }
        class A {
          m(v: number) { return f(v); }
          get x() { return getValue(); }
        }
        const box = {
          m(v: number) { return f(v); },
          get x() { return getValue(); },
        };
        export const result = [new A().m(2), new A().x, box.m(2), box.x];
      `);
    });

    it("keeps wrappers around let bindings even without reassignment", async () => {
      const code = dedent`
        let f: (value: number) => number = (...values: number[]) => values.length;
        export const result = [2].map(value => f(value));
      `;
      await valid(code);
      expect(await evaluateResult(code)).toEqual({ ok: true, value: [1] });
      expect(await evaluateResult(code.replace("value => f(value)", "f"))).toEqual({ ok: true, value: [3] });
    });

    it("keeps wrappers around conditional initializers", async () => {
      await valid(dedent`
        const cond = Math.random() > 0.5;
        const g = (value: number) => value;
        const h: (value: number) => number = (...values: number[]) => values.length;
        const f = cond ? g : h;
        export const result = [2].map(value => f(value));
      `);
    });

    it("keeps wrappers around factory results", async () => {
      await valid(dedent`
        function make(): (value: number) => number {
          return (...values: number[]) => values.length;
        }
        const f = make();
        export const result = [2].map(value => f(value));
      `);
    });

    it("keeps wrappers around aliases of object properties", async () => {
      await valid(dedent`
        const o: { f: (value: number) => number } = { f: (...values) => values.length };
        const f = o.f;
        export const result = [2].map(value => f(value));
      `);
    });

    it("keeps wrappers around destructured const bindings", async () => {
      await valid(dedent`
        const { f } = { f: (v: number) => v };
        const cb = (v: number) => f(v);
      `);
    });

    it("reports built-ins with a compatible declaration", async () => {
      await checkRewrite({
        code: dedent`
          export const result = [1, NaN].map(v => isNaN(v));
        `,
        errors: ["generic"],
      });
      await checkRewrite({
        code: dedent`
          export const result = ["a b", "a/b"].map(v => encodeURIComponent(v));
        `,
        errors: ["generic"],
      });
    });

    it("reports ambient functions and consts with a compatible declaration", async () => {
      await checkRewrite(
        {
          code: dedent`
            declare function f(value: number): number;
            export const result = [1, 3].map(value => f(value));
          `,
          errors: ["generic"],
        },
        { f: (value: number) => value * 2 },
      );
      await checkRewrite(
        {
          code: dedent`
            declare const f: (this: void, value: number) => number;
            export const result = [1, 3].map(value => f(value));
          `,
          errors: ["generic"],
        },
        { f: (value: number) => value * 2 },
      );
    });

    it("reports imports resolved to declarations", async () => {
      await checkRewrite({
        code: dedent`
          import { isAbsolute } from "node:path";
          export const result = ["/a", "a"].map(value => isAbsolute(value));
        `,
        errors: ["generic"],
      });
    });

    it("keeps wrappers around imports resolved to source", async () => {
      await valid(dedent`
        import { isDirectivePrologue } from "../../src/utils/misc";
        export const callback = (node: Parameters<typeof isDirectivePrologue>[0]) => isDirectivePrologue(node);
      `);
    });

    const ambientMapO = "declare function mapO<A, B>(f: (a: A) => B): (o: A) => B;";
    const mapO =
      <A, B>(f: (a: A) => B) =>
      (o: A): B =>
        f(o);

    it("reports parseInt when an ambient callback type supplies one argument", async () => {
      await checkRewrite(
        {
          code: dedent`
            ${ambientMapO}
            export const result = mapO((x: string) => parseInt(x))("10");
          `,
          errors: ["generic"],
        },
        { mapO },
      );
    });

    it("reports parseInt through a const alias of a declared consumer", async () => {
      await checkRewrite(
        {
          code: dedent`
            ${ambientMapO}
            const m = mapO;
            export const result = m((value: string) => parseInt(value))("10");
          `,
          errors: ["generic"],
        },
        { mapO },
      );
    });

    it("reports parseInt in an optional member call on a declared receiver", async () => {
      await checkRewrite(
        {
          code: dedent`
            declare const lib: { f(value: string, parse: (value: string) => number): number } | undefined;
            export const result = lib?.f("10", value => parseInt(value));
          `,
          errors: ["generic"],
        },
        { lib: { f: (value: string, parse: (value: string) => number) => parse(value) } },
      );
    });

    it("reports parseInt through a constructor on a declared receiver", async () => {
      await checkRewrite(
        {
          code: dedent`
            declare namespace lib {
              class Parser {
                constructor(parse: (value: string) => number);
                readonly result: number;
              }
            }
            export const result = new lib.Parser(value => parseInt(value)).result;
          `,
          errors: ["generic"],
        },
        {
          lib: {
            Parser: class {
              public readonly result: number;
              public constructor(parse: (value: string) => number) {
                this.result = parse("10");
              }
            },
          },
        },
      );
    });

    const tick = 'const tick2 = (t: number, extra?: number) => { seen.push(extra === undefined ? "one" : "two"); };';

    it.each([
      { consumer: "a local function", use: `${tick} raf(t => tick2(t));` },
      {
        consumer: "a parameter",
        use: `function use(raf: typeof requestAnimationFrame) { ${tick} raf(t => tick2(t)); } use(raf);`,
      },
      {
        consumer: "a local member receiver",
        use: `${tick} const lib: { f: typeof requestAnimationFrame } = { f: raf }; lib?.f(t => tick2(t));`,
      },
    ])("keeps a wrapper when $consumer borrows a declared callback type", async ({ use }) => {
      const code = dedent`
        const raf: typeof requestAnimationFrame = cb => { [5].forEach(cb); return 0; };
        const seen: string[] = [];
        ${use}
        export const result = seen;
      `;
      await valid(code);
      expect(await evaluateResult(code)).toEqual({ ok: true, value: ["one"] });
      expect(await evaluateResult(code.replace("t => tick2(t)", "tick2"))).toEqual({ ok: true, value: ["two"] });
    });

    it("reports a rest callee when an ambient callback type supplies one argument", async () => {
      await checkRewrite(
        {
          code: dedent`
            ${ambientMapO}
            function count(...values: string[]) { return values.length; }
            export const result = mapO((x: string) => count(x))("10");
          `,
          errors: ["generic"],
        },
        { mapO },
      );
    });

    it("reports a callee with a default parameter and arguments under an ambient callback type", async () => {
      await checkRewrite(
        {
          code: dedent`
            ${ambientMapO}
            function count(value: string, extra = 9) { return value.length + extra + arguments.length; }
            export const result = mapO((x: string) => count(x))("10");
          `,
          errors: ["generic"],
        },
        { mapO },
      );
    });

    it("reports parseInt when passed directly to a declared pipe", async () => {
      await checkRewrite(
        {
          code: dedent`
            declare function pipe<A, B>(value: A, step: (value: A) => B): B;
            export const result = pipe("10", (value: string) => parseInt(value));
          `,
          errors: ["generic"],
        },
        { pipe: <A, B>(value: A, step: (value: A) => B) => step(value) },
      );
    });

    it.each(["addEventListener", "window.addEventListener", "el.addEventListener"])(
      "reports a listener passed to %s when overloads agree on its arity",
      async (consumer) => {
        const dispatch = (type: string, listener: (event: { readonly type: string }) => void) =>
          void listener({ type });
        await checkRewrite(
          {
            code: dedent`
              declare const el: HTMLElement;
              const observed: string[] = [];
              function listen(event: MouseEvent, extra?: number) {
                observed.push(extra === undefined ? event.type : "extra");
              }
              ${consumer}("click", event => listen(event));
              export const result = observed;
            `,
            errors: ["generic"],
          },
          { addEventListener: dispatch, window: { addEventListener: dispatch }, el: { addEventListener: dispatch } },
        );
      },
    );

    it.each([
      'lib.f = cb => (cb as (a: string, b: number) => string)("x", 1);',
      'Object.assign(lib, { f: (cb: (a: string, b: number) => string) => cb("x", 1) });',
    ])("keeps a callback to a declared receiver modified by %s wrapped", async (patch) => {
      const code = dedent`
        declare const lib: { f: (cb: (a: string) => string) => string };
        ${patch}
        function g(a: string, b?: number) { return b === undefined ? "one" : "two"; }
        export const result = lib.f((a: string) => g(a));
      `;
      await valid(code);
      expect(await evaluateResult(code, { lib: {} })).toEqual({ ok: true, value: "one" });
      expect(await evaluateResult(code.replace("(a: string) => g(a)", "g"), { lib: {} })).toEqual({
        ok: true,
        value: "two",
      });
    });

    it.each([
      'globalThis.lib.f = cb => (cb as (a: string, b: number) => string)("x", 1);',
      'globalThis.lib = { f: cb => (cb as (a: string, b: number) => string)("x", 1) };',
    ])("keeps a callback to a global var receiver modified through globalThis wrapped (%s)", async (patch) => {
      const code = dedent`
        declare global {
          var lib: { f: (cb: (a: string) => string) => string };
        }
        ${patch}
        function g(a: string, b?: number) { return b === undefined ? "one" : "two"; }
        export const result = lib.f((a: string) => g(a));
      `;
      await valid(code);
      expect(await evaluateResult(code, { lib: {} })).toEqual({ ok: true, value: "one" });
      expect(await evaluateResult(code.replace("(a: string) => g(a)", "g"), { lib: {} })).toEqual({
        ok: true,
        value: "two",
      });
    });

    it("reports parseInt when passed directly to a declared constructor", async () => {
      await checkRewrite(
        {
          code: dedent`
            declare class Parser {
              constructor(parse: (value: string) => number);
              readonly result: number;
            }
            export const result = new Parser(value => parseInt(value)).result;
          `,
          errors: ["generic"],
        },
        {
          Parser: class {
            public readonly result: number;
            public constructor(parse: (value: string) => number) {
              this.result = parse("10");
            }
          },
        },
      );
    });

    it.each([
      {
        position: "a variable initializer",
        use: "const cb: FrameRequestCallback = t => tick(t); export const result = [5].map(cb);",
      },
      {
        position: "an argument of a source-defined consumer",
        use: "function each(xs: number[], cb: FrameRequestCallback) { return xs.map(cb); } export const result = each([5], t => tick(t));",
      },
      {
        position: "a return value",
        use: "function mk(): FrameRequestCallback { return t => tick(t); } export const result = [5].map(mk());",
      },
      {
        position: "an object property",
        use: "const box: { cb: FrameRequestCallback } = { cb: t => tick(t) }; export const result = [5].map(box.cb);",
      },
    ])("keeps a callback that would receive an index from $position wrapped", async ({ use }) => {
      const code = dedent`
        function tick(t: number, extra?: number) { return extra === undefined ? "one" : "two"; }
        ${use}
      `;
      await valid(code);
      expect(await evaluateResult(code)).toEqual({ ok: true, value: ["one"] });
      expect(await evaluateResult(code.replace("t => tick(t)", "tick"))).toEqual({ ok: true, value: ["two"] });
    });

    it("keeps an assigned callback that hides extra arguments wrapped", async () => {
      const code = dedent`
        function count(t: number) { return arguments.length; }
        const cb: FrameRequestCallback = t => count(t);
        export const result = [5].map(cb);
      `;
      await valid(code);
      expect(await evaluateResult(code)).toEqual({ ok: true, value: [1] });
      expect(await evaluateResult(code.replace("t => count(t)", "count"))).toEqual({ ok: true, value: [3] });
    });

    it("keeps an assigned zero-parameter callback from consuming the element", async () => {
      const code = dedent`
        function f(x = 1) { return x; }
        const cb: VoidFunction = () => f();
        export const result = [5].map(cb);
      `;
      await valid(code);
      expect(await evaluateResult(code)).toEqual({ ok: true, value: [1] });
      expect(await evaluateResult(code.replace("() => f()", "f"))).toEqual({ ok: true, value: [5] });
    });

    it("keeps callbacks passed to an overloaded consumer wrapped", async () => {
      const code = dedent`
        declare function each(cb: (a: string) => string): "one";
        declare function each(cb: (a: string, b: number) => string): "two";
        function g(a: string, b?: number) { return b === undefined ? "one" : "two"; }
        export const result = each((a: string) => g(a));
      `;
      const bindings = { each: (visit: (a: string, b: number) => string) => visit("x", 1) };
      await valid(code);
      expect(await evaluateResult(code, bindings)).toEqual({ ok: true, value: "one" });
      expect(await evaluateResult(code.replace("(a: string) => g(a)", "g"), bindings)).toEqual({
        ok: true,
        value: "two",
      });
    });

    it("keeps parseInt wrapped in a callback typed in source", async () => {
      await valid(dedent`
        function mapLocal<A, B>(f: (a: A) => B) {
          return (o: A) => {
            const result = f(o);
            return result;
          };
        }
        export const result = mapLocal((x: string) => parseInt(x))("10");
      `);
    });

    it("keeps a callee incompatible with an ambient callback type wrapped", async () => {
      await valid(dedent`
        declare function mapO(f: (a: string) => number): (o: string) => number;
        function double(value: number) { return value * 2; }
        export const result = mapO(x => double(x))("10");
      `);
    });

    it("keeps a wrapper when its ambient callback type can omit the argument", async () => {
      const code = dedent`
        declare function apply(f: (a?: number) => number): number;
        function count(...values: (number | undefined)[]) { return values.length; }
        export const result = apply(x => count(x));
      `;
      const bindings = { apply: (f: (a?: number) => number) => f() };
      await valid(code);
      expect(await evaluateResult(code, bindings)).toEqual({ ok: true, value: 1 });
      expect(await evaluateResult(code.replace("x => count(x)", "count"), bindings)).toEqual({ ok: true, value: 0 });
    });

    it("keeps parseInt wrapped because its radix is optional", async () => {
      const code = dedent`
        export const result = ["10", "10"].map(value => parseInt(value));
      `;
      await valid(code);
      expect(await evaluateResult(code)).toEqual({ ok: true, value: [10, 10] });
      expect(await evaluateResult(code.replace("value => parseInt(value)", "parseInt"))).toEqual({
        ok: true,
        value: [10, Number.NaN],
      });
    });

    it("keeps overloaded ambient declarations wrapped", async () => {
      await valid(dedent`
        declare function f(value: number): number;
        declare function f(value: string): string;
        export const result = [1, 3].map(value => f(value));
      `);
    });

    it("keeps ambient declarations with a non-void receiver or mutable binding wrapped", async () => {
      await valid(dedent`
        declare function f(this: unknown, value: number): number;
        export const result = [1, 3].map(value => f(value));
      `);
      await valid(dedent`
        declare let f: (value: number) => number;
        export const result = [1, 3].map(value => f(value));
      `);
    });

    it("keeps eval wrapped", async () => {
      await valid(dedent`
        export const result = ["1"].map(value => eval(value));
      `);
      await valid(dedent`
        const evaluate = eval;
        export const result = ["1"].map(value => evaluate(value));
      `);
    });

    it("keeps a callee parameter wrapped", async () => {
      await valid(dedent`
        export function apply(fn: (value: number) => number) {
          return [1, 3].map(value => fn(value));
        }
      `);
    });

    it("doesn't report functions without type defs", async () => {
      await valid(dedent`
        function foo(x) {
          f(x);
        }
      `);

      await valid(dedent`
        const foo = function (x) {
          f(x);
        };
      `);

      await valid(dedent`
        const foo = (x) => {
          f(x);
        };
      `);
    });

    it("doesn't report functions using a different number of parameters", async () => {
      await valid(dedent`
        function f(x, y) {}
        const foo = x => f(x);
      `);

      await valid(dedent`
        const a = ['1', '2'];
        a.map((x) => Number.parseInt(x));
      `);
    });

    it("doesn't report functions using default parameters", async () => {
      await valid(dedent`
        function f(x, y = 1) {}
        const foo = x => f(x);
      `);
    });

    it("doesn't report functions with optional parameters", async () => {
      await valid(dedent`
        function f(x: number, y?: number) {}
        const foo = x => f(x);
      `);
    });

    it("doesn't report instantiation expressions", async () => {
      await valid(dedent`
        function f(x) {}
        const foo = f<number>;
      `);
    });

    it("doesn't report getters", async () => {
      await valid(dedent`
        const foo = () => {
          const getBar = () => 1;
          const setBar = (value: number) => {};
          return {
            get baz() {
              return getBar();
            },
            set baz(value) {
              setBar(value);
            },
          };
        };
      `);
    });

    it("keeps wrappers that change the accepted arguments", async () => {
      await valid(dedent`
        function f(value?: number) { return value ?? 1; }
        const callback = (value: number) => f(value);
        export const required: undefined extends Parameters<typeof callback>[0] ? false : true = true;
      `);

      await valid(dedent`
        function f(value = 9) { return value; }
        const callback = (value: number) => f(value);
        export const result = callback.length;
      `);

      const code = dedent`
        function count(...values: readonly unknown[]) { return values.length; }
        export const result = [2].map(value => count(value));
      `;
      await valid(code);
      expect(await evaluateResult(code)).toEqual({ ok: true, value: [1] });
      expect(await evaluateResult(code.replace("value => count(value)", "count"))).toEqual({ ok: true, value: [3] });

      const optionalCode = dedent`
        function f(value: number, extra?: number) { return extra ?? value; }
        const alias: (value: number) => number = f;
        const next = alias;
        export const result = [2].map(value => next(value));
      `;
      await valid(optionalCode);
      expect(await evaluateResult(optionalCode)).toEqual({ ok: true, value: [2] });
      expect(await evaluateResult(optionalCode.replace("value => next(value)", "next"))).toEqual({
        ok: true,
        value: [0],
      });

      await valid(dedent`
        const f: (value: number) => number = (value, extra = 9) => value + extra;
        export const result = [2].map(value => f(value));
      `);

      await valid(dedent`
        function count(...values: readonly number[]) { return values.length; }
        const alias: (value: number) => number = count;
        export const result = [2].map(value => alias(value));
      `);

      await valid(dedent`
        function f(value: number | undefined) { return value; }
        const callback = (value?: number) => f(value);
        export const result = callback();
      `);
    });

    it("keeps wrappers that isolate the receiver or arguments object", async () => {
      const code = dedent`
        function count(value: number) { return value + arguments.length; }
        export const result = [2].map(value => count(value));
      `;
      await valid(code);
      expect(await evaluateResult(code)).toEqual({ ok: true, value: [3] });
      expect(await evaluateResult(code.replace("value => count(value)", "count"))).toEqual({ ok: true, value: [5] });

      await valid(dedent`
        function count(value: number) { return value + arguments.length; }
        const alias: (value: number) => number = count;
        export const result = [2].map(value => alias(value));
      `);

      const receiverCode = dedent`
        function f(this: unknown, value: number) { return [typeof this, value]; }
        export const result = [2].map(value => f(value), {});
      `;
      await valid(receiverCode);
      expect(await evaluateResult(receiverCode)).toEqual({ ok: true, value: [["undefined", 2]] });
      expect(await evaluateResult(receiverCode.replace("value => f(value)", "f"))).toEqual({
        ok: true,
        value: [["object", 2]],
      });
    });

    it("keeps the overload selected by the wrapper", async () => {
      await valid(dedent`
        function f(value: number): number;
        function f(value: string): string;
        function f(value: number | string) { return value; }
        export const result = [2].map(value => f(value));
      `);
    });

    it("keeps hoisted and exported function declarations", async () => {
      const code = dedent`
        function double(value: number) { return value * 2; }
        export const result = callback(3);
        function callback(value: number) { return double(value); }
      `;
      await valid(code);
      expect(await evaluateResult(code)).toEqual({ ok: true, value: 6 });
      expect(
        await evaluateResult(
          code.replace("function callback(value: number) { return double(value); }", "const callback = double;"),
        ),
      ).toEqual({ error: "ReferenceError: Cannot access 'callback' before initialization" });

      await valid(dedent`
        function double(value: number) { return value * 2; }
        export function callback(value: number) { return double(value); }
      `);
    });

    it("keeps declarations called early through another hoisted function", async () => {
      await valid(dedent`
        function double(value: number) { return value * 2; }
        export const result = run();
        function callback(value: number) { return double(value); }
        function run() { return callback(3); }
      `);
    });

    it("keeps function declarations exported through a specifier", async () => {
      await valid(dedent`
        function double(value: number) { return value * 2; }
        function callback(value: number) { return double(value); }
        export { callback };
      `);
    });

    it("keeps wrappers around references read at call time", async () => {
      await valid(dedent`
        function capture(fn: (value: number) => number) {
          const callback = (value: number) => fn(value);
          fn = value => value * 2;
          return callback;
        }
        export const result = capture(value => value)(2);
      `);

      await valid(dedent`
        function apply(fn: (value: number) => number) { return [2].map(value => fn(value)); }
        export const result = apply((value, extra = 9) => value + extra);
      `);

      await valid(dedent`
        const callback = (value: number) => f(value);
        const f = (value: number) => value * 2;
        export const result = callback(2);
      `);

      await valid(dedent`
        let f = (value: number) => value;
        const callback = (value: number) => f(value);
        f = value => value * 2;
        export const result = callback(2);
      `);
    });

    it("keeps wrappers that infer type arguments for the call", async () => {
      await valid(dedent`
        declare function decode<T>(value: string): T;
        const values = ['a'].map((value): string => decode(value));
        export const result = values[0].toUpperCase();
      `);
    });

    it.each([
      [
        "an identity function",
        "function f<T>(value: T): T { return value; }",
        "[1, 2].map(value => f(value))",
        "number[]",
      ],
      [
        "a const alias",
        "const g = <T>(value: T): T => value; const f = g;",
        "[1, 2].map(value => f(value))",
        "number[]",
      ],
      [
        "a matching return annotation",
        "const f = <T>(value: T): T => value;",
        "[1].map((value): number => f(value))",
        "number[]",
      ],
      [
        "a wrapped result",
        "const f = <T>(value: T) => ({ value });",
        "[1, 2].map(value => f(value))",
        "{ value: number }[]",
      ],
      [
        "a constrained literal",
        "const f = <T extends string>(value: T): T => value;",
        '(["a", "b"] as const).map(value => f(value))',
        '("a" | "b")[]',
      ],
      [
        "several type parameters",
        "const f = <A, B>(a: A, b: B): readonly [A, B] => [a, b];",
        '["x"].map((a, b) => f(a, b))',
        "(readonly [string, number])[]",
      ],
      [
        "a nullable callback type",
        "const f = <T>(value: T): T => value;",
        "Promise.resolve(1).then(value => f(value))",
        "Promise<number>",
      ],
      [
        "a constructor",
        "const f = <T>(value: T): T => value; class Box<B> { value: B; constructor(fn: (value: number) => B) { this.value = fn(1); } }",
        "new Box(value => f(value)).value",
        "number",
      ],
    ])(
      "reports a generic callee whose arguments fix its type parameters: %s",
      async (_, declarations, expression, type) => {
        await checkRewrite({
          code: dedent`
            ${declarations}
            ${equalType}
            export const result = ${expression};
            export const same: Equal<typeof result, ${type}> = true;
          `,
          errors: ["generic"],
        });
      },
    );

    const checkKeptType = async ({
      declarations,
      wrapped,
      rewritten,
      type,
    }: Readonly<Record<"declarations" | "wrapped" | "rewritten" | "type", string>>) => {
      const program = (expression: string) => dedent`
        ${declarations}
        ${equalType}
        export const result = ${expression};
        export const same: Equal<typeof result, ${type}> = true;
      `;
      await valid(program(wrapped));
      checkTypes(program(wrapped));
      expect(getTypeDiagnostics(program(rewritten)).map(({ code }) => code)).toEqual([2322]);
    };

    it.each([
      [
        "a type parameter missing from the parameters",
        "declare function f<T, U>(value: T): [T, U];",
        "[1].map((value): [number, string] => f(value))",
        "[1].map(f)",
        "[number, string][]",
      ],
      [
        "a wider return annotation",
        "declare function f<T>(value: T): T;",
        "[1].map((value): number | string => f(value))",
        "[1].map(f)",
        "(number | string)[]",
      ],
      [
        "a wider parameter annotation",
        "declare function f<T>(value: T): T;",
        "[1].map((value: number | string) => f(value))",
        "[1].map(f)",
        "(number | string)[]",
      ],
      [
        "a standalone wrapper",
        "declare function f<T>(value: T): T;",
        "(value: number) => f(value)",
        "f",
        "(value: number) => number",
      ],
      [
        "a consumer that returns a function",
        "declare function f<T>(value: T): T; declare function lift<A, B>(fn: (value: A) => B): (value: A) => B;",
        "lift(value => f(value))",
        "lift(f)",
        "(value: unknown) => unknown",
      ],
      [
        "a consumer that infers the callback's own type",
        "declare function f<T>(value: T): T; declare function keep<F extends (value: number) => number>(fn: F): { fn: F };",
        "keep(value => f(value))",
        "keep(f)",
        "{ fn: (value: number) => number }",
      ],
      [
        "a consumer that infers the callback's own type from a union",
        "declare function f<T>(value: T): T; declare function keep<F extends (value: number) => number>(fn: F | string): { fn: F };",
        "keep(value => f(value))",
        "keep(f)",
        "{ fn: (value: number) => number }",
      ],
      [
        "a consumer that infers the callback's own type from a rest parameter",
        "declare function f<T>(value: T): T; declare function keep<F extends (value: number) => number>(...fns: F[]): { fn: F };",
        "keep(value => f(value))",
        "keep(f)",
        "{ fn: (value: number) => number }",
      ],
      [
        "a consumer that returns a constructor",
        "declare function f<T>(value: T): T; declare function lift<A, B>(fn: (value: A) => B): new (value: A) => B;",
        "lift(value => f(value))",
        "lift(f)",
        "new (value: unknown) => unknown",
      ],
      [
        "a consumer that infers the callback's own type from an intersection",
        "declare function f<T>(value: T): T; declare function keep<F extends (value: number) => number>(fn: F & ((value: number) => number)): { fn: F };",
        "keep(value => f(value))",
        "keep(f)",
        "{ fn: (value: number) => number }",
      ],
      [
        "a spread before the callback",
        "declare function f<T>(value: T): T; type Unary = (value: number) => number; declare const args: [string, Unary]; declare function keep<F extends Unary>(a: string, b: Unary, fn: F): { fn: F };",
        "keep(...args, value => f(value))",
        "keep(...args, f)",
        "{ fn: (value: number) => number }",
      ],
      [
        "an overload that only the callee matches",
        "declare function f<T>(value: T): T; declare namespace f { const tag: true; } declare function take(fn: ((value: number) => number) & { tag: true }): 1; declare function take(fn: (value: number) => number): 2;",
        "take(value => f(value))",
        "take(f)",
        "2",
      ],
      [
        "a callback type that declares its own type parameter",
        "declare function f<T>(value: T): T; declare function use<T>(fn: <X extends T>(value: X) => X, value: T): T;",
        'use(value => f(value), "a")',
        'use(f, "a")',
        "string",
      ],
      [
        "a union of callback types",
        "declare function f<T>(value: T): T; declare function use<T>(fn: ((value: number) => T) | ((value: number) => boolean)): T;",
        "use(value => f(value))",
        "use(f)",
        "number",
      ],
    ])("keeps a generic callee wrapped with %s", async (_, declarations, wrapped, rewritten, type) => {
      await checkKeptType({ declarations, wrapped, rewritten, type });
    });

    it("keeps a generic callee wrapped when its properties conflict with the callback type", async () => {
      const program = (callback: string) => dedent`
        declare function f<T>(value: T): T;
        declare namespace f { const tag: number; }
        declare function take(fn: ((value: number) => number) & { tag?: string }): number;
        export const result = take(${callback});
      `;
      await valid(program("value => f(value)"));
      checkTypes(program("value => f(value)"));
      expect(getTypeDiagnostics(program("f")).map(({ code }) => code)).toEqual([2345]);
    });

    it.each([
      [
        "the callee's properties select another overload",
        "function f(value: number) { return value; } f.tag = true; declare function use(fn: ((value: number) => number) & { tag: boolean }): 1; declare function use(fn: (value: number) => number): 2;",
        "use(value => f(value))",
        "use(f)",
        "2",
      ],
      [
        "a satisfies type narrows the wrapper's parameter",
        "function f(value: number | string) { return value.toString(); }",
        "(value => f(value)) satisfies (value: number) => string",
        "f satisfies (value: number) => string",
        "(value: number) => string",
      ],
      [
        "the consumer infers the wrapper's narrower parameter",
        "function f(value: number | string) { return value.toString(); } declare function keep<F extends (value: number) => string>(fn: F): { fn: F };",
        "keep(value => f(value))",
        "keep(f)",
        "{ fn: (value: number) => string }",
      ],
    ])("keeps a wrapper when %s", async (_, declarations, wrapped, rewritten, type) => {
      await checkKeptType({ declarations, wrapped, rewritten, type });
    });

    it("keeps a script's function declaration, which is also a global property", async () => {
      const code = dedent`
        declare const exports: { result: number };
        function f(value: number) { return value; }
        function wrap(value: number) { return f(value); }
        exports.result = globalThis.wrap(1);
      `;
      await valid(code);
      expect(await evaluateResult(code)).toEqual({ ok: true, value: 1 });
      expect(
        await evaluateResult(code.replace("function wrap(value: number) { return f(value); }", "const wrap = f;")),
      ).toEqual({ error: "TypeError: globalThis.wrap is not a function" });
    });

    it("keeps a generic callee passed to an overloaded consumer", async () => {
      await valid(dedent`
        function f<T>(value: T): T { return value; }
        export const result = [0, 1].filter(value => f(value));
      `);
    });

    it("keeps a generic callee whose type argument is wider than the wrapper's parameter", async () => {
      await valid(dedent`
        declare function f<T>(value: T, values: readonly T[]): T;
        declare function use<B>(fn: (value: 1, values: readonly number[]) => B): B;
        export const result = use((value, values) => f(value, values));
      `);
    });

    it("keeps wrappers that change the inferred callback type", async () => {
      await valid(dedent`
        function id<T>(value: T): T { return value; }
        export const values = [2].map((value): number | string => id<number>(value));
        values.push('x');
      `);

      await valid(dedent`
        function f(value: number) { return value; }
        export const values = [2].map((value): number | string => f(value));
        values.push('x');
      `);

      await valid(dedent`
        function f(value: unknown): value is string { return typeof value === 'string'; }
        const callback = (value: unknown): boolean => f(value);
        const result = [1, 'x'].filter(callback);
        result.push(2);
        export { result };
      `);

      await valid(dedent`
        declare function collect<T>(fn: (value: T) => string): T;
        function describe(value: string | number) { return value.toString(); }
        export const result = collect((value: string) => describe(value)).toUpperCase();
      `);
    });

    it("avoids capturing a mutable member or stateful receiver", async () => {
      await valid({
        code: dedent`
          export const result = ["a", "a"].map(value => /a/g.test(value));
        `,
        options: [{ checkMemberExpressions: true }],
      });

      await valid({
        code: dedent`
          const box = { offset: 1, f(value: number) { return this.offset + value; } };
          const callback = (value: number) => box.f(value);
          box.f = value => value * 2;
          export const result = callback(3);
        `,
        options: [{ checkMemberExpressions: true }],
      });
    });

    it("keeps the receiver when calling a method with type arguments", async () => {
      await valid({
        code: dedent`
          const box = { base: 1, f<T>(value: T) { return [this.base, value]; } };
          export const result = [2].map(value => box.f<number>(value));
        `,
        options: [{ checkMemberExpressions: true }],
      });
    });

    it("keeps the wrapper callable surface", async () => {
      await valid(dedent`
        const f = (value: unknown) => typeof value;
        const callback = <T>(value: T) => f(value);
        export const result = callback<number>(2);
      `);

      await valid(dedent`
        interface Converter {
          (value: number): number;
          new (value: number): { value: number };
        }
        declare const convert: Converter;
        const callback = (value: number) => convert(value);
        export const plain: typeof callback extends (new (value: number) => unknown) ? false : true = true;
      `);
    });

    describe("options", () => {
      describe("checkMemberExpressions", () => {
        it("doesn't report member expressions when disabled", async () => {
          await valid({
            code: dedent`
              declare const a: { b(arg: string): string; };
              function foo(x) { return a.b(x); }
            `,
            options: [{ checkMemberExpressions: false }],
          });

          await valid({
            code: dedent`
              [''].filter(str => /a/.test(str))
            `,
            options: [{ checkMemberExpressions: false }],
          });
        });

        it("keeps declared methods because their implementation is not visible", async () => {
          await valid({
            code: dedent`
              declare const a: { b(arg: string): string; };
              function foo(x) { return a.b(x); }
            `,
            options: [{ checkMemberExpressions: true }],
          });
        });

        it("keeps a readonly alias of a mutable member", async () => {
          const code = dedent`
            const obj = { f: (v: number) => v };
            const a: { readonly f: (v: number) => number } = obj;
            const cb = (v: number) => a.f(v);
            obj.f = v => v * 2;
            export const result = cb(2);
          `;
          await valid({ code, options: [{ checkMemberExpressions: true }] });
          expect(await evaluateResult(code)).toEqual({ ok: true, value: 4 });
          expect(await evaluateResult(code.replace("(v: number) => a.f(v)", "a.f.bind(a)"))).toEqual({
            ok: true,
            value: 2,
          });
        });

        it("keeps a local object method that is reassigned", async () => {
          await valid({
            code: dedent`
              const box = { f(v: number) { return v; } };
              const cb = (v: number) => box.f(v);
              box.f = v => v * 2;
              export const result = cb(2);
            `,
            options: [{ checkMemberExpressions: true }],
          });
        });

        it("keeps members whose type hides a rest parameter", async () => {
          await valid({
            code: dedent`
              const box: { readonly f: (v: number) => number } = {
                f: (...values: number[]) => values.length,
              };
              export const result = [2].map(v => box.f(v));
            `,
            options: [{ checkMemberExpressions: true }],
          });
        });

        it("keeps methods that observe the receiver or arguments", async () => {
          await valid({
            code: dedent`
              const box = { offset: 1, f(v: number) { return this.offset + v; } };
              const cb = (v: number) => box.f(v);
            `,
            options: [{ checkMemberExpressions: true }],
          });

          await valid({
            code: dedent`
              const box = { f(v: number) { return arguments.length + v; } };
              const cb = (v: number) => box.f(v);
            `,
            options: [{ checkMemberExpressions: true }],
          });
        });

        it("reports stable local methods and regular expression tests", async () => {
          await checkRewrite({
            code: dedent`
              const box = { f(v: number) { return v * 2; } };
              const cb = (v: number) => box.f(v);
              export const result = [1, 3].map(cb, { factor: 100 });
            `,
            options: [{ checkMemberExpressions: true }],
            errors: ["generic"],
          });

          await checkRewrite({
            code: dedent`
              export const result = ["a", "b"].map(str => /a/.test(str), {});
            `,
            options: [{ checkMemberExpressions: true }],
            errors: ["generic"],
          });
        });
      });
    });
  });
});
