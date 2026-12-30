import type { TSESTree } from "@typescript-eslint/utils";
import type { RuleContext } from "@typescript-eslint/utils/ts-eslint";

import tsApiUtils from "#/conditional-imports/ts-api-utils";

import { type BaseOptions, getTypeOfNode } from "./rule";
import {
  type IterationStatement,
  isBlockStatement,
  isBreakStatement,
  isContinueStatement,
  isDoWhileStatement,
  isExpressionStatement,
  isForStatement,
  isFunctionLike,
  isIfStatement,
  isIterationStatement,
  isLabeledStatement,
  isLiteral,
  isReturnStatement,
  isSwitchStatement,
  isThrowStatement,
  isTryStatement,
  isWhileStatement,
  isWithStatement,
} from "./type-guards";

type IsTerminal = (statement: TSESTree.Statement) => boolean;

type JumpContext = {
  iterationDepth: number;
  iterationOrSwitchDepth: number;
  labels: ReadonlyArray<string>;
};

type JumpPredicate = (
  jump: TSESTree.BreakStatement | TSESTree.ContinueStatement,
  context: Readonly<JumpContext>,
) => boolean;

const initialJumpContext: Readonly<JumpContext> = {
  iterationDepth: 0,
  iterationOrSwitchDepth: 0,
  labels: [],
};

/**
 * Get a function that tests if the given statement is never returning.
 */
function getIsNeverExpressions<Context extends RuleContext<string, BaseOptions>>(context: Context): IsTerminal {
  return (statement) => {
    if (isExpressionStatement(statement)) {
      const expressionStatementType = getTypeOfNode(statement.expression, context);
      return expressionStatementType !== null && tsApiUtils?.isIntrinsicNeverType(expressionStatementType) === true;
    }
    return false;
  };
}

/**
 * Is the given test statically truthy?
 */
function isStaticallyTruthy(test: TSESTree.Expression | null): boolean {
  return test === null || (isLiteral(test) && Boolean(test.value));
}

/**
 * Get the labels directly enclosing the given node.
 */
export function getEnclosingLabels(node: TSESTree.Node): ReadonlySet<string> {
  const { parent } = node;
  if (parent === null || parent === undefined || !isLabeledStatement(parent)) {
    return new Set();
  }
  return new Set([parent.label.name, ...getEnclosingLabels(parent)]);
}

/**
 * Get the single child statements of the given statement.
 * Function bodies are intentionally not traversed, as jumps cannot cross them.
 */
function getChildStatements(statement: TSESTree.Statement): ReadonlyArray<TSESTree.Statement> {
  if (isIfStatement(statement)) {
    return statement.alternate === null ? [statement.consequent] : [statement.consequent, statement.alternate];
  }
  if (isIterationStatement(statement) || isLabeledStatement(statement) || isWithStatement(statement)) {
    return [statement.body];
  }
  return [];
}

/**
 * Get the jump context for statements nested inside the given statement.
 */
function getChildJumpContext(statement: TSESTree.Statement, context: Readonly<JumpContext>): Readonly<JumpContext> {
  if (isIterationStatement(statement)) {
    return {
      iterationDepth: context.iterationDepth + 1,
      iterationOrSwitchDepth: context.iterationOrSwitchDepth + 1,
      labels: context.labels,
    };
  }
  if (isSwitchStatement(statement)) {
    return { ...context, iterationOrSwitchDepth: context.iterationOrSwitchDepth + 1 };
  }
  if (isLabeledStatement(statement)) {
    return { ...context, labels: [...context.labels, statement.label.name] };
  }
  return context;
}

/**
 * Is the jump's label declared inside the scanned subtree?
 */
function isInnerLabel(
  jump: TSESTree.BreakStatement | TSESTree.ContinueStatement,
  context: Readonly<JumpContext>,
): boolean {
  return jump.label !== null && context.labels.includes(jump.label.name);
}

/**
 * Can control reach the statement after the given statement within the same sequence?
 */
function canFollow(statement: TSESTree.Statement, isTerminal: IsTerminal): boolean {
  return !isTerminal(statement) && !isBreakStatement(statement) && !isContinueStatement(statement);
}

/**
 * Does any break/continue in a sequence of reachable statements satisfy the predicate?
 */
function hasMatchingJumpsInSequence(
  statements: ReadonlyArray<TSESTree.Statement>,
  context: Readonly<JumpContext>,
  predicate: JumpPredicate,
  isTerminal: IsTerminal,
): boolean {
  const [first, ...rest] = statements;
  if (first === undefined) {
    return false;
  }
  return (
    hasMatchingJump(first, context, predicate, isTerminal) ||
    (canFollow(first, isTerminal) && hasMatchingJumpsInSequence(rest, context, predicate, isTerminal))
  );
}

/**
 * Does any break/continue in the subtree satisfy the predicate, with jump targets
 * resolved relative to the subtree's root?
 */
function hasMatchingJump(
  statement: TSESTree.Statement,
  context: Readonly<JumpContext>,
  predicate: JumpPredicate,
  isTerminal: IsTerminal,
): boolean {
  if (isBreakStatement(statement) || isContinueStatement(statement)) {
    return predicate(statement, context);
  }

  if (isBlockStatement(statement)) {
    return hasMatchingJumpsInSequence(statement.body, context, predicate, isTerminal);
  }
  if (isSwitchStatement(statement)) {
    const childContext = getChildJumpContext(statement, context);
    return statement.cases.some((c) => hasMatchingJumpsInSequence(c.consequent, childContext, predicate, isTerminal));
  }
  if (isTryStatement(statement)) {
    // A terminal `finally` preempts jumps from the `try` and `catch` blocks.
    const statements: ReadonlyArray<TSESTree.Statement> =
      statement.finalizer !== null && isTerminal(statement.finalizer)
        ? [statement.finalizer]
        : [
            statement.block,
            ...(statement.handler === null ? [] : [statement.handler.body]),
            ...(statement.finalizer === null ? [] : [statement.finalizer]),
          ];
    // Each body is an alternative path: a terminal `try`/`catch` still runs a
    // non-terminal `finally`, whose jumps can override the earlier terminal.
    return statements.some((body) => hasMatchingJump(body, context, predicate, isTerminal));
  }

  const childContext = getChildJumpContext(statement, context);
  return getChildStatements(statement).some((child) => hasMatchingJump(child, childContext, predicate, isTerminal));
}

/**
 * Does any break in the subtree jump to the end of the given labeled statement?
 */
export function hasBreakTargetingLabel(statement: TSESTree.LabeledStatement, isTerminal: IsTerminal): boolean {
  return hasMatchingJump(
    statement.body,
    initialJumpContext,
    (jump, context) =>
      isBreakStatement(jump) &&
      jump.label !== null &&
      jump.label.name === statement.label.name &&
      !context.labels.includes(jump.label.name),
    isTerminal,
  );
}

/**
 * Do any of the given statements break out of the switch with the given labels?
 *
 * An unlabeled `break` (not captured by a nested loop or switch) or a `break`
 * labeled with one of the switch's own labels jumps to just after the switch.
 */
export function hasBreakExitingSwitch(
  statements: ReadonlyArray<TSESTree.Statement>,
  switchLabels: ReadonlySet<string>,
  isTerminal: IsTerminal,
): boolean {
  return hasMatchingJumpsInSequence(
    statements,
    initialJumpContext,
    (jump, context) =>
      !isInnerLabel(jump, context) &&
      isBreakStatement(jump) &&
      (jump.label === null ? context.iterationOrSwitchDepth === 0 : switchLabels.has(jump.label.name)),
    isTerminal,
  );
}

/**
 * Get the labels on ancestors up to the enclosing `if`, stopping at loops and
 * function boundaries (breaking out of an enclosing loop skips the rest of its
 * body, so it is an early escape rather than a fallthrough of the `if`).
 */
function getIfBoundaryLabels(node: TSESTree.Node): ReadonlySet<string> {
  const { parent } = node;
  if (parent === null || parent === undefined || isFunctionLike(parent) || isIterationStatement(parent)) {
    return new Set();
  }
  const labels = isLabeledStatement(parent) ? [parent.label.name] : [];
  return new Set([...labels, ...getIfBoundaryLabels(parent)]);
}

/**
 * Do any reachable statements in an `if` branch break a label that would exit
 * the `if` (or a statement wrapping it) and land after it?
 */
export function hasBreakExitingIfBranch(
  node: TSESTree.IfStatement,
  branch: TSESTree.Statement,
  isTerminal: IsTerminal,
): boolean {
  const boundaryLabels = getIfBoundaryLabels(node);
  if (boundaryLabels.size === 0) {
    return false;
  }

  return hasMatchingJump(
    branch,
    initialJumpContext,
    (jump, context) =>
      !isInnerLabel(jump, context) &&
      isBreakStatement(jump) &&
      jump.label !== null &&
      boundaryLabels.has(jump.label.name),
    isTerminal,
  );
}

type LoopExits = {
  breakToLoop: boolean;
  continueToLoop: boolean;
};

/**
 * Find breaks that land just after the loop, and continues that jump back to its test.
 */
function getLoopExits(loop: IterationStatement, isTerminal: IsTerminal): LoopExits {
  const loopLabels = getEnclosingLabels(loop);

  return {
    breakToLoop: hasMatchingJump(
      loop.body,
      initialJumpContext,
      (jump, context) =>
        !isInnerLabel(jump, context) &&
        isBreakStatement(jump) &&
        (jump.label === null ? context.iterationOrSwitchDepth === 0 : loopLabels.has(jump.label.name)),
      isTerminal,
    ),
    continueToLoop: hasMatchingJump(
      loop.body,
      initialJumpContext,
      (jump, context) =>
        !isInnerLabel(jump, context) &&
        isContinueStatement(jump) &&
        (jump.label === null ? context.iterationDepth === 0 : loopLabels.has(jump.label.name)),
      isTerminal,
    ),
  };
}

/**
 * Get a function that tests if the given statement can never complete normally.
 *
 * Unlike branch predicates, nested if/switch statements only count as terminal
 * here when all of their own paths terminate.
 */
export function getIsUnconditionallyTerminal<Context extends RuleContext<string, BaseOptions>>(
  context: Context,
): IsTerminal {
  const isNeverExpressions = getIsNeverExpressions(context);

  const isUnconditionallyTerminal: IsTerminal = (statement) => {
    if (isReturnStatement(statement) || isThrowStatement(statement)) {
      return true;
    }
    if (isExpressionStatement(statement)) {
      return isNeverExpressions(statement);
    }
    if (isBlockStatement(statement)) {
      return statement.body.some(isUnconditionallyTerminal);
    }
    if (isLabeledStatement(statement)) {
      return !hasBreakTargetingLabel(statement, isUnconditionallyTerminal) && isUnconditionallyTerminal(statement.body);
    }
    if (isIfStatement(statement)) {
      return (
        statement.alternate !== null &&
        isUnconditionallyTerminal(statement.consequent) &&
        isUnconditionallyTerminal(statement.alternate)
      );
    }
    if (isSwitchStatement(statement)) {
      // Any case that hasn't terminated flows into later cases, so a terminal
      // last case stops every path - unless a break can jump out of the switch.
      const switchLabels = getEnclosingLabels(statement);
      return (
        statement.cases.every((c) => !hasBreakExitingSwitch(c.consequent, switchLabels, isUnconditionallyTerminal)) &&
        statement.cases.some((c) => c.test === null) &&
        (statement.cases.at(-1)?.consequent.some(isUnconditionallyTerminal) ?? false)
      );
    }
    if (isTryStatement(statement)) {
      return (
        (statement.finalizer !== null && isUnconditionallyTerminal(statement.finalizer)) ||
        (isUnconditionallyTerminal(statement.block) &&
          (statement.handler === null || isUnconditionallyTerminal(statement.handler.body)))
      );
    }
    if (isIterationStatement(statement)) {
      const { breakToLoop, continueToLoop } = getLoopExits(statement, isUnconditionallyTerminal);
      if (breakToLoop) {
        return false;
      }
      if (isDoWhileStatement(statement)) {
        return isStaticallyTruthy(statement.test) || (!continueToLoop && isUnconditionallyTerminal(statement.body));
      }
      // Pre-test loops can be skipped entirely, and for-of/for-in on an empty
      // iterable never run their body, so a truthy entry test is required.
      return (isWhileStatement(statement) || isForStatement(statement)) && isStaticallyTruthy(statement.test);
    }
    return false;
  };

  return isUnconditionallyTerminal;
}
