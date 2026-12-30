import dedent from "dedent";
import { createRuleTester } from "eslint-vitest-rule-tester";
import { describe, expect, it } from "vitest";

import { name, rule } from "#/rules/no-conditional-statements";

import { typescriptConfig } from "../utils/configs";

describe(name, () => {
  describe("typescript", () => {
    const { valid, invalid } = createRuleTester({
      name,
      rule,
      configs: typescriptConfig,
    });

    describe("if statements", () => {
      it("reports if statements", async () => {
        const invalidResult = await invalid({
          code: dedent`
            if (true) {
              console.log("hello world");
            }
          `,
          errors: ["unexpectedIf"],
        });
        expect(invalidResult.result).toMatchSnapshot();
      });

      describe("options", () => {
        describe("allowReturningBranches", () => {
          describe("true", () => {
            it("allows return", async () => {
              await valid({
                code: dedent`
                  function foo(i) {
                    if (i === 1) {
                      return 1;
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });
            });

            it("supports break and continue as returning", async () => {
              await valid({
                code: dedent`
                  for(var i = 0; i < j; i++) {
                    if (e === 1) {
                      break;
                    }
                    if (e === 2) {
                      continue;
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });
            });

            it("supports throw as returning", async () => {
              await valid({
                code: dedent`
                  function foo(i) {
                    if (i === 1) {
                      throw 1;
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });
            });

            it("supports never as returning", async () => {
              await valid({
                code: dedent`
                  declare function neverReturn(): never;
                  function foo(i) {
                    if (i === 1) {
                      neverReturn();
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });
            });

            it("supports non-fallthrough loops as returning", async () => {
              await valid({
                code: dedent`
                  function foo(cond) {
                    if (cond) {
                      while (true) {
                        return 1;
                      }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });

              await valid({
                code: dedent`
                  function foo(cond, x) {
                    if (cond) {
                      do {
                        return 1;
                      } while (x);
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });
            });

            it("reports loops that can fall through", async () => {
              await invalid({
                code: dedent`
                  function foo(cond, x) {
                    if (cond) {
                      while (x) {
                        return 1;
                      }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });

              await invalid({
                code: dedent`
                  function foo(cond, x) {
                    if (cond) {
                      while (true) {
                        if (x) break;
                      }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });

              await invalid({
                code: dedent`
                  L: if (cond) {
                    while (true) {
                      break L;
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });

              await invalid({
                code: dedent`
                  L: {
                    if (cond) {
                      while (true) {
                        break L;
                      }
                    }
                    return 1;
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });
            });

            it("allows labeled breaks out of an enclosing loop", async () => {
              await valid({
                code: dedent`
                  L: for (;;) {
                    if (cond) {
                      while (true) {
                        break L;
                      }
                    }
                    x = 1;
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });

              await valid({
                code: dedent`
                  function foo(cond) {
                    if (cond) {
                      while (true) {
                        continue;
                        break;
                      }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });
            });
          });

          describe("ifExhaustive", () => {
            it("else required", async () => {
              await valid({
                code: dedent`
                  function foo(i) {
                    if (i === 1) {
                      return 1;
                    } else {
                      return 0;
                    }
                  }
                `,
                options: [{ allowReturningBranches: "ifExhaustive" }],
              });

              const invalidResult = await invalid({
                code: dedent`
                  function foo(i) {
                    if (i === 1) {
                      return 1;
                    }
                  }
                `,
                options: [{ allowReturningBranches: "ifExhaustive" }],
                errors: ["incompleteIf"],
              });
              expect(invalidResult.result).toMatchSnapshot();
            });

            it("supports break and continue as returning", async () => {
              await valid({
                code: dedent`
                  for(var i = 0; i < j; i++) {
                    if (e === 1) {
                      break;
                    } else {
                      continue;
                    }
                  }
                `,
                options: [{ allowReturningBranches: "ifExhaustive" }],
              });
            });

            it("reports breaks targeting an enclosing labeled if or block", async () => {
              await invalid({
                code: dedent`
                  L: if (cond) {
                    while (true) {
                      break L;
                    }
                  } else {
                    return 1;
                  }
                `,
                options: [{ allowReturningBranches: "ifExhaustive" }],
                errors: ["incompleteBranch"],
              });
            });

            it("supports non-fallthrough loops and reports fallible ones", async () => {
              await valid({
                code: dedent`
                  function foo(i, x) {
                    if (i === 1) {
                      while (true) {
                        return 1;
                      }
                    } else {
                      return x;
                    }
                  }
                `,
                options: [{ allowReturningBranches: "ifExhaustive" }],
              });

              await invalid({
                code: dedent`
                  function foo(i, cond, x) {
                    if (i === 1) {
                      while (cond) {
                        return 1;
                      }
                    } else {
                      return x;
                    }
                  }
                `,
                options: [{ allowReturningBranches: "ifExhaustive" }],
                errors: ["incompleteBranch"],
              });
            });
          });
        });

        describe("ignoreCodePattern", () => {
          it("ignores matching conditionals", async () => {
            await valid({
              code: dedent`
                if (import.meta.vitest) {
                  const { it, expect } = import.meta.vitest;
                }
              `,
              options: [{ ignoreCodePattern: ["import\\.meta\\.vitest"] }],
            });
          });
        });
      });
    });

    describe("switch statements", () => {
      it("reports switch statements", async () => {
        const invalidResult = await invalid({
          code: dedent`
            switch(i) {
              case "a":
                console.log("hello");
              case "b":
              case "c":
                console.log("world");
            }
          `,
          errors: ["unexpectedSwitch"],
        });
        expect(invalidResult.result).toMatchSnapshot();
      });

      describe("options", () => {
        describe("allowReturningBranches", () => {
          describe("true", () => {
            it("allows return", async () => {
              await valid({
                code: dedent`
                  function foo(i) {
                    switch(i) {
                      case "a":
                        return 1;
                      case "b":
                        return 2;
                      default:
                        return 3;
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });
            });

            it("supports break and continue as returning", async () => {
              await valid({
                code: dedent`
                  label: for(var i = 0; i < j; i++) {
                    switch(i) {
                      case "a":
                        break label;
                      case "b":
                        continue;
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });
            });

            it("supports throw as returning", async () => {
              await valid({
                code: dedent`
                  function foo(i) {
                    switch(i) {
                      case "a":
                        throw 1;
                      case "b":
                        throw 2;
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });
            });

            it("supports never as returning", async () => {
              await valid({
                code: dedent`
                  declare function neverReturn(): never;
                  function foo(i) {
                    switch(i) {
                      case "a":
                        neverReturn();
                      case "b":
                        neverReturn();
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });
            });

            it("supports non-fallthrough loops as returning", async () => {
              await valid({
                code: dedent`
                  function foo(i, someResult) {
                    switch (i) {
                      case "a": {
                        return false;
                      }
                      case "b": {
                        return true;
                      }
                      default: {
                        while (true) {
                          return someResult;
                        }
                      }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });

              await valid({
                code: dedent`
                  function foo(i) {
                    switch (i) {
                      case "a": return 1;
                      default: while (true) { return 2; }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });

              await valid({
                code: dedent`
                  function foo(i) {
                    switch (i) {
                      case "a": return 1;
                      default: for (;;) { return 2; }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });

              await valid({
                code: dedent`
                  function foo(i, cond) {
                    switch (i) {
                      case "a": return 1;
                      default: do { return 2; } while (cond);
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });

              await valid({
                code: dedent`
                  declare function neverReturn(): never;
                  function foo(i) {
                    switch (i) {
                      case "a": return 1;
                      default: while (true) { neverReturn(); }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });

              await valid({
                code: dedent`
                  function foo(i) {
                    switch (i) {
                      case "a": return 1;
                      default:
                        while (true) {
                          inner: for (;;) {
                            break inner;
                          }
                          l: {
                            break l;
                          }
                          return 2;
                        }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });
            });

            it("supports try/catch/finally and labeled statements as returning", async () => {
              await valid({
                code: dedent`
                  function foo(i, e) {
                    switch (i) {
                      case "a": return 1;
                      default: {
                        try {
                          return 2;
                        } catch {
                          throw e;
                        }
                      }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });

              await valid({
                code: dedent`
                  function foo(i, x) {
                    switch (i) {
                      case "a": return 1;
                      default: {
                        try {
                          x = 2;
                        } finally {
                          return 3;
                        }
                      }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });

              await valid({
                code: dedent`
                  function foo(i) {
                    switch (i) {
                      case "a": return 1;
                      default: label: { return 2; }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });
            });

            it("reports loops that can fall through", async () => {
              await invalid({
                code: dedent`
                  function foo(i, cond) {
                    switch (i) {
                      case "a": return 1;
                      default: while (cond) { return 2; }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });

              await invalid({
                code: dedent`
                  function foo(i, xs) {
                    switch (i) {
                      case "a": return 1;
                      default: for (const x of xs) { return x; }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });

              await invalid({
                code: dedent`
                  function foo(i, cond, x) {
                    switch (i) {
                      case "a": return 1;
                      default: do { if (x) return 2; } while (cond);
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });

              await invalid({
                code: dedent`
                  function foo(i, x) {
                    switch (i) {
                      case "a": return 1;
                      default: while (true) { if (x) break; }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });

              await invalid({
                code: dedent`
                  declare function neverReturn(): never;
                  function foo(i, cond) {
                    switch (i) {
                      case "a": return 1;
                      default: while (cond) { neverReturn(); }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });

              await invalid({
                code: dedent`
                  function foo(i) {
                    switch (i) {
                      case "a": return 1;
                      default: outer: while (true) { break outer; }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });

              await invalid({
                code: dedent`
                  outer: switch (i) {
                    case "a": return 1;
                    default: while (true) { break outer; }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });

              await invalid({
                code: dedent`
                  function foo(i) {
                    switch (i) {
                      case "a": return 1;
                      default: label: { while (true) { break label; } }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });
            });

            it("supports terminal finally and unreachable breaks", async () => {
              await valid({
                code: dedent`
                  function foo(x) {
                    switch (x) {
                      case 1: return 1;
                      default: try { break; } finally { return 2; }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });

              await valid({
                code: dedent`
                  function foo(x) {
                    switch (x) {
                      case 1: return 1;
                      default: {
                        while (true) {
                          try { break; } finally { return 2; }
                        }
                      }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });

              await valid({
                code: dedent`
                  function foo(x, cond) {
                    switch (x) {
                      case 1: return 1;
                      default: do { try { continue; } finally { return 2; } } while (cond);
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });

              await valid({
                code: dedent`
                  function foo(x) {
                    switch (x) {
                      case 1: return 1;
                      default: return 2; break;
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });

              await valid({
                code: dedent`
                  function foo(x) {
                    switch (x) {
                      case 1: return 1;
                      default: while (true) { continue; break; }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });

              await invalid({
                code: dedent`
                  function foo(x, obj) {
                    switch (x) {
                      case 1: return 1;
                      default: while (true) { with (obj) { break; } }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });

              await invalid({
                code: dedent`
                  function foo(x, cond) {
                    if (cond) {
                      switch (x) {
                        case 1: return 1;
                        case 2: break;
                        default: return 3;
                      }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch", "incompleteBranch"],
              });

              await invalid({
                code: dedent`
                  function foo(x) {
                    switch (x) {
                      case 1: return 1;
                      default: try { break; } finally { x = 1; }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });

              await invalid({
                code: dedent`
                  function foo(x) {
                    switch (x) {
                      case 1: return 1;
                      default: try { return 2; } finally { break; }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });

              await valid({
                code: dedent`
                  function foo(x) {
                    switch (x) {
                      case 1: return 1;
                      default: try { return 2; } finally { return 3; }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
              });
            });

            it("reports breaks that escape the switch through nested conditionals", async () => {
              await invalid({
                code: dedent`
                  function foo(cond, x, y) {
                    if (cond) {
                      switch (x) {
                        default:
                          if (y) break;
                          return 1;
                      }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch", "incompleteBranch"],
              });

              await invalid({
                code: dedent`
                  function foo(cond, x, y) {
                    if (cond) {
                      do {
                        switch (x) {
                          default:
                            if (y) break;
                            return 1;
                        }
                      } while (cond);
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch", "incompleteBranch"],
              });
            });

            it("reports incomplete try statements", async () => {
              await invalid({
                code: dedent`
                  function foo(i) {
                    switch (i) {
                      case "a": return 1;
                      default: {
                        try {
                          return 2;
                        } catch {}
                      }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });

              await invalid({
                code: dedent`
                  function foo(i) {
                    switch (i) {
                      case "a": return 1;
                      default: label: { break label; }
                    }
                  }
                `,
                options: [{ allowReturningBranches: true }],
                errors: ["incompleteBranch"],
              });
            });
          });

          describe("ifExhaustive", () => {
            it("requires default case", async () => {
              await valid({
                code: dedent`
                  function foo(i) {
                    switch(i) {
                      case "a":
                        return 1;
                      case "b":
                        return 2;
                      default:
                        return 3;
                    }
                  }
                `,
                options: [{ allowReturningBranches: "ifExhaustive" }],
              });

              const invalidResult = await invalid({
                code: dedent`
                  function foo(i) {
                    switch(i) {
                      case "a":
                        return 1;
                      case "b":
                        return 2;
                    }
                  }
                `,
                options: [{ allowReturningBranches: "ifExhaustive" }],
                errors: ["incompleteSwitch"],
              });
              expect(invalidResult.result).toMatchSnapshot();
            });

            it("supports exhaustive type testing", async () => {
              await valid({
                code: dedent`
                  type T = "a" | "b";
                  function foo(i: T) {
                    switch(i) {
                      case "a":
                        return 1;
                      case "b":
                        return 2;
                    }
                  }
                `,
                options: [{ allowReturningBranches: "ifExhaustive" }],
              });
            });

            it("supports non-fallthrough loops and reports fallible ones", async () => {
              await valid({
                code: dedent`
                  function foo(i, someResult) {
                    switch (i) {
                      case "a": return false;
                      case "b": return true;
                      default: {
                        while (true) {
                          return someResult;
                        }
                      }
                    }
                  }
                `,
                options: [{ allowReturningBranches: "ifExhaustive" }],
              });

              await invalid({
                code: dedent`
                  function foo(i, cond) {
                    switch (i) {
                      case "a": return 1;
                      default: while (cond) { return 2; }
                    }
                  }
                `,
                options: [{ allowReturningBranches: "ifExhaustive" }],
                errors: ["incompleteBranch"],
              });
            });
          });
        });
      });
    });
  });
});
