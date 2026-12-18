import dedent from "dedent";
import { createRuleTester } from "eslint-vitest-rule-tester";
import { describe, expect, it } from "vitest";

import { name, rule } from "#/rules/prefer-tacit";

import { typescriptConfig } from "../utils/configs";

describe(name, () => {
  describe("typescript", () => {
    const { valid, invalid } = createRuleTester({
      name,
      rule,
      configs: typescriptConfig,
    });

    it("reports visible functions and const aliases", async () => {
      const invalidResult1 = await invalid({
        code: dedent`
          function f(x) {}
          const foo = x => f(x);
        `,
        errors: ["generic"],
      });
      expect(invalidResult1.result).toMatchSnapshot();

      const invalidResult2 = await invalid({
        code: dedent`
          const f = (value: number) => value * 2;
          const alias = f;
          const next = alias;
          export const result = [2].map(value => next(value));
        `,
        errors: ["generic"],
      });
      expect(invalidResult2.result).toMatchSnapshot();
    });

    it("keeps the Boolean wrapper because the implementation is built-in", async () => {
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
      const invalidResult = await invalid({
        code: dedent`
          function f<T>(x: T): T {}
          function foo(x) { return f<number>(x); }
        `,
        errors: ["generic"],
      });
      expect(invalidResult.result).toMatchSnapshot();
    });

    it("keeps wrappers around let bindings even without reassignment", async () => {
      await valid(dedent`
        let f: (value: number) => number = (...values: number[]) => values.length;
        export const result = [2].map(value => f(value));
      `);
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

    it("keeps wrappers around declarations without a local implementation", async () => {
      await valid(dedent`
        declare function f(value: number): number;
        const cb = (value: number) => f(value);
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
        function f(x: number, y?: nunber) {}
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

      await valid(dedent`
        function count(...values: readonly unknown[]) { return values.length; }
        export const result = [2].map(value => count(value));
      `);

      await valid(dedent`
        function f(value: number, extra?: number) { return extra ?? value; }
        const alias: (value: number) => number = f;
        const next = alias;
        export const result = [2].map(value => next(value));
      `);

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
      await valid(dedent`
        function count(value: number) { return value + arguments.length; }
        export const result = [2].map(value => count(value));
      `);

      await valid(dedent`
        function count(value: number) { return value + arguments.length; }
        const alias: (value: number) => number = count;
        export const result = [2].map(value => alias(value));
      `);

      await valid(dedent`
        function f(this: unknown, value: number) { return [typeof this, value]; }
        export const result = [2].map(value => f(value), {});
      `);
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
      await valid(dedent`
        function double(value: number) { return value * 2; }
        export const result = callback(3);
        function callback(value: number) { return double(value); }
      `);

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
        import { isAbsolute } from "node:path";
        export const callback = (value: string) => isAbsolute(value);
      `);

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
          await valid({
            code: dedent`
              const obj = { f: (v: number) => v };
              const a: { readonly f: (v: number) => number } = obj;
              const cb = (v: number) => a.f(v);
              obj.f = v => v * 2;
              export const result = cb(2);
            `,
            options: [{ checkMemberExpressions: true }],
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
          const invalidResult1 = await invalid({
            code: dedent`
              const box = { f(v: number) { return v; } };
              const cb = (v: number) => box.f(v);
            `,
            options: [{ checkMemberExpressions: true }],
            errors: ["generic"],
          });
          expect(invalidResult1.result).toMatchSnapshot();

          const invalidResult2 = await invalid({
            code: dedent`
              [''].filter(str => /a/.test(str))
            `,
            options: [{ checkMemberExpressions: true }],
            errors: ["generic"],
          });
          expect(invalidResult2.result).toMatchSnapshot();
        });
      });
    });
  });
});
