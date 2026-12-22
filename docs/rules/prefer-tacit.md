<!-- markdownlint-disable -->
<!-- begin auto-generated rule header -->

# functional/prefer-tacit

📝 Replaces `x => f(x)` with just `f`.

⚠️ This rule _warns_ in the 🎨 `stylistic` config.

💡 This rule is manually fixable by [editor suggestions](https://eslint.org/docs/latest/use/core-concepts#rule-suggestions).

💭 This rule requires [type information](https://typescript-eslint.io/linting/typed-linting).

<!-- end auto-generated rule header -->
<!-- markdownlint-restore -->
<!-- markdownlint-restore -->

This rule enforces using functions directly if they can be without wrapping them.

## Rule Details

The rule reports a wrapper when the callee's implementation is visible in the same file
and can safely receive the forwarded arguments. It checks function declarations and
functions or arrows assigned to `const`, including chains of simple `const` aliases.

For identifier callees without an implementation in the TypeScript program, the rule
trusts signatures from declaration files and ambient declarations. This includes built-ins
and imports that resolve to declaration files. A declaration that misstates the
implementation is a bug in the declaration.

Because the rule trusts declared signatures, a stale declaration can let a suggestion change behavior.
For example, `lib.es5.d.ts` declares the `JSON.parse` reviver with two arguments, `key` and
`value`, while current V8 also passes a third `context` argument.
Replacing `JSON.parse(text, (k, v) => rev(k, v))` with `JSON.parse(text, rev)` can change the
result when `rev` uses that optional third parameter.

The rule skips `eval`, imports that resolve to source files, parameters, destructured
bindings, and mutable bindings. It also skips overloads, callees with properties, callees
with optional, default, or rest parameters, and implementations that read `this` or
`arguments`. A trusted signature must omit the `this` parameter or declare it as `void`. For
example, a wrapper around `parseInt` protects it from receiving the array index as its radix
when used with `map`.

A wrapper passed directly to a call or constructor declared in a declaration file or
ambient declaration can use relaxed arity checks. The called binding or member receiver
must resolve to a declaration-only symbol. References to a member receiver must be plain
member reads so that writes, deletions, and passing the receiver elsewhere block the relaxation.
A `var` receiver qualifies only if all its declarations come from TypeScript's default libraries.

Every overload must agree on the callback's arity at the wrapper's argument position.
At that position, each overload must accept a callback with one call signature, no optional
or rest parameters, and the same parameter count as the wrapper forwards. This allows a trusted identifier
callee with optional, default, or rest parameters, or one that reads `arguments`, if it
is assignable to the selected callback type. Array callbacks such as `map` still use the
stricter checks because they can pass an index and the array in addition to the element.
A spread before the wrapper blocks the relaxation.

A declared callback type does not say how the consumer calls it. A consumer declared to take
`(value: string) => number` can still pass its callback straight to `map`, and the
relaxation then lets the callee see the extra arguments.

The rule skips callees with union types or construct signatures, and wrappers whose
parameter or return annotations differ from the forwarded signature. An unannotated
parameter must match too, unless the wrapper is passed to a parameter declared as a plain
function type.

The rule reports a generic callee called without type arguments only when the rewrite infers
the same types. Each type parameter must be the whole type of a forwarded parameter, as in
`<T>(value: T) => T`. The wrapper must be in a TypeScript file, have no parameter
annotations, and be passed directly, with no spread before it, to a call or constructor that
has one signature and does not return a function or constructor. The matching parameter must
be declared as one plain function type without type parameters of its own, optionally in a
union with `null`, `undefined` or a non-callable object. For example, the rule skips
`<T>(values: readonly T[]) => T`, `<T>(value: string) => T`, and callbacks passed to the
overloaded `filter` and `reduce` methods.

A function declaration wrapper can be rewritten to a `const` at module or block scope when
it is non-exported, is not at the top level of a script, has no earlier references or
writes, and has no references inside later hoisted functions. The rule also skips a wrapper
when a hoisted function declaration lies between it and the scope of a `const` callee,
alias, or member receiver. It also skips those bindings when they are declared directly in a
different switch case. In either situation, the wrapper may be created before the binding is
initialized. The rule leaves method and accessor declarations in place.

The rule skips rewrites that would remove a TypeScript or ESLint suppression directive.

The rule does not analyze code executed by direct `eval`, such as
`eval("arguments.length")` in a callee. A rewrite changes the function's identity
and can change its `.name`, `.prototype`, and whether it can be called with `new`. Replacing
a function declaration with `const C = f` makes `new C()` use the construction behavior of
`f`, which may reject construction.

A rewrite can also change the function's `.length`. For example, `parseInt.length` is 2,
whereas a one-parameter wrapper has a length of 1. Express uses callback length to
identify error middleware. TypeScript callback types cannot express this distinction,
so the rule cannot detect it.

### ❌ Incorrect

<!-- eslint-skip -->

```ts
/* eslint functional/prefer-tacit: "error" */

function f(x) {
  return x + 1;
}

const foo = [1, 2, 3].map((x) => f(x));
```

### ✅ Correct

```ts
/* eslint functional/prefer-tacit: "error" */

function f(x) {
  return x + 1;
}

const foo = [1, 2, 3].map(f);

const bar = { f };
const baz = [1, 2, 3].map((x) => bar.f(x));
```

## Options

This rule accepts an options object of the following type:

```ts
type Options = {
  checkMemberExpressions: boolean;
};
```

### Default Options

```ts
type Options = {
  checkMemberExpressions: false;
};
```

### `checkMemberExpressions`

If `true`, the rule also checks named methods and function properties defined in local
object literals assigned to `const`. It requires the object to be used only for direct calls
to that member, so the suggestion can bind the receiver without capturing a property that
might change. A `readonly` type alone does not guarantee a stable property.

The rule also checks `test` calls on regular expression literals without the global or
sticky flag. If the option is `false`, only calls of identifiers are checked.

#### ❌ Incorrect

<!-- eslint-skip -->

```ts
/* eslint functional/prefer-tacit: ["error", { "checkMemberExpressions": true }] */

const bar = {
  f(x: number) {
    return x + 1;
  },
};

const foo = [1, 2, 3].map((x) => bar.f(x));
```

#### ✅ Correct

```ts
/* eslint functional/prefer-tacit: ["error", { "checkMemberExpressions": true }] */

const bar = {
  f(x: number) {
    return x + 1;
  },
};

const foo = [1, 2, 3].map(bar.f.bind(bar));
```
