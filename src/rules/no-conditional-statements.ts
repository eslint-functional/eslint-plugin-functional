import type { TSESTree } from "@typescript-eslint/utils";
import type { JSONSchema4, JSONSchema4ObjectSchema } from "@typescript-eslint/utils/json-schema";
import type { RuleContext } from "@typescript-eslint/utils/ts-eslint";
import { deepmerge } from "deepmerge-ts";
import type { Type } from "typescript";

import { type IgnoreCodePatternOption, ignoreCodePatternOptionSchema, shouldIgnorePattern } from "#/options";
import { ruleNameScope } from "#/utils/misc";
import { type NamedCreateRuleCustomMeta, type Rule, type RuleResult, createRule, getTypeOfNode } from "#/utils/rule";
import {
  getEnclosingLabels,
  getIsUnconditionallyTerminal,
  hasBreakExitingIfBranch,
  hasBreakExitingSwitch,
  hasBreakTargetingLabel,
} from "#/utils/terminal-statements";
import {
  isBlockStatement,
  isBreakStatement,
  isContinueStatement,
  isIfStatement,
  isLabeledStatement,
  isReturnStatement,
  isSwitchStatement,
  isThrowStatement,
} from "#/utils/type-guards";

/**
 * The name of this .
 */
export const name = "no-conditional-statements";

/**
 * The full name of this rule.
 */
export const fullName: `${typeof ruleNameScope}/${typeof name}` = `${ruleNameScope}/${name}`;

/**
 * The options this rule can take.
 */
type RawOptions = [
  IgnoreCodePatternOption & {
    allowReturningBranches: boolean | "ifExhaustive";
  },
];

/**
 * The schema for the rule options.
 */
const schema: JSONSchema4[] = [
  {
    type: "object",
    properties: deepmerge(ignoreCodePatternOptionSchema, {
      allowReturningBranches: {
        oneOf: [
          {
            type: "boolean",
          },
          {
            type: "string",
            enum: ["ifExhaustive"],
          },
        ],
      },
    } satisfies JSONSchema4ObjectSchema["properties"]),
    additionalProperties: false,
  },
];

/**
 * The default options for the rule.
 */
const defaultOptions: RawOptions = [{ allowReturningBranches: false }];

/**
 * The possible error messages.
 */
const errorMessages = {
  incompleteBranch: "Incomplete branch, every branch in a conditional statement must contain a return statement.",
  incompleteIf: "Incomplete if, it must have an else statement and every branch must contain a return statement.",
  incompleteSwitch:
    "Incomplete switch, it must be exhaustive or have an default case and every case must contain a return statement.",
  unexpectedIf: "Unexpected if, use a conditional expression (ternary operator) instead.",
  unexpectedSwitch: "Unexpected switch, use a conditional expression (ternary operator) instead.",
} as const;

/**
 * The meta data for this rule.
 */
const meta: NamedCreateRuleCustomMeta<keyof typeof errorMessages, RawOptions> = {
  type: "suggestion",
  docs: {
    category: "No Statements",
    description: "Disallow conditional statements.",
    recommended: "recommended",
    recommendedSeverity: "error",
    requiresTypeChecking: true,
  },
  messages: errorMessages,
  schema,
};

/**
 * Report the given node as an incomplete branch violation.
 *
 * @param node - The node to report.
 * @returns A violation rule result.
 */
function incompleteBranchViolation(
  node: TSESTree.Node,
): RuleResult<keyof typeof errorMessages, RawOptions>["descriptors"] {
  return [{ node, messageId: "incompleteBranch" }];
}

/**
 * Get a function that tests if the given statement is a returning branch.
 */
function getIsReturningBranch(
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
  isDirectTerminal: (statement: TSESTree.Statement) => boolean,
) {
  const isUnconditionallyTerminal = getIsUnconditionallyTerminal(context);

  const isReturningBranch = (statement: TSESTree.Statement): boolean => {
    if (isDirectTerminal(statement)) {
      return true;
    }
    if (isBlockStatement(statement)) {
      return statement.body.some(isReturningBranch);
    }
    if (isLabeledStatement(statement)) {
      return !hasBreakTargetingLabel(statement, isUnconditionallyTerminal) && isReturningBranch(statement.body);
    }
    return isUnconditionallyTerminal(statement);
  };

  return isReturningBranch;
}

/**
 * Get all of the violations in the given if statement assuming if statements
 * are allowed.
 */
function getIfBranchViolations(
  node: TSESTree.IfStatement,
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
): RuleResult<keyof typeof errorMessages, RawOptions>["descriptors"] {
  const isReturningBranch = getIsReturningBranch(
    context,
    (statement) =>
      // Another instance of this rule will check nested if statements.
      isIfStatement(statement) ||
      isReturnStatement(statement) ||
      isThrowStatement(statement) ||
      isBreakStatement(statement) ||
      isContinueStatement(statement),
  );

  const isUnconditionallyTerminal = getIsUnconditionallyTerminal(context);
  const branches = [node.consequent, node.alternate];
  const violations = branches.filter<NonNullable<(typeof branches)[0]>>(
    (branch): branch is NonNullable<typeof branch> =>
      branch !== null &&
      (!isReturningBranch(branch) || hasBreakExitingIfBranch(node, branch, isUnconditionallyTerminal)),
  );

  return violations.flatMap(incompleteBranchViolation);
}

/**
 * Get all of the violations in the given switch statement assuming switch
 * statements are allowed.
 */
function getSwitchViolations(
  node: TSESTree.SwitchStatement,
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
): RuleResult<keyof typeof errorMessages, RawOptions>["descriptors"] {
  const label = isLabeledStatement(node.parent) ? node.parent.label.name : null;
  const isReturningBranch = getIsReturningBranch(
    context,
    (statement) =>
      // Another instance of this rule will check nested switch statements.
      isSwitchStatement(statement) ||
      isReturnStatement(statement) ||
      isThrowStatement(statement) ||
      (isBreakStatement(statement) && statement.label !== null && statement.label.name !== label) ||
      isContinueStatement(statement),
  );

  // A labeled break with the switch's own label jumps to just after the switch.
  const switchLabels = getEnclosingLabels(node);
  const isUnconditionallyTerminal = getIsUnconditionallyTerminal(context);

  const violations = node.cases.filter(
    (branch) =>
      branch.consequent.length > 0 &&
      (!branch.consequent.some(isReturningBranch) ||
        hasBreakExitingSwitch(branch.consequent, switchLabels, isUnconditionallyTerminal)),
  );

  return violations.flatMap(incompleteBranchViolation);
}

/**
 * Does the given if statement violate this rule if it must be exhaustive.
 */
function isExhaustiveIfViolation(node: TSESTree.IfStatement): boolean {
  return node.alternate === null;
}

/**
 * Does the given typed switch statement violate this rule if it must be exhaustive.
 */
function isExhaustiveTypeSwitchViolation(
  node: TSESTree.SwitchStatement,
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
): boolean {
  const discriminantType = getTypeOfNode(node.discriminant, context);
  if (!discriminantType?.isUnion()) {
    return true;
  }

  const caseTypes = node.cases.reduce<ReadonlySet<Type>>(
    (types, c) => new Set([...types, getTypeOfNode(c.test!, context)]),
    new Set(),
  );

  return discriminantType.types.some((unionType) => !caseTypes.has(unionType));
}

/**
 * Does the given switch statement violate this rule if it must be exhaustive.
 */
function isExhaustiveSwitchViolation(
  node: TSESTree.SwitchStatement,
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
): boolean {
  return (
    // No cases defined.
    node.cases.every((c) => c.test !== null) ? isExhaustiveTypeSwitchViolation(node, context) : false
  );
}

/**
 * Check if the given IfStatement violates this rule.
 */
function checkIfStatement(
  node: TSESTree.IfStatement,
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
  options: Readonly<RawOptions>,
): RuleResult<keyof typeof errorMessages, RawOptions> {
  const [{ allowReturningBranches, ignoreCodePattern }] = options;

  if (shouldIgnorePattern(node.test, context, undefined, undefined, ignoreCodePattern)) {
    return {
      context,
      descriptors: [],
    };
  }

  return {
    context,
    descriptors:
      allowReturningBranches === false
        ? [{ node, messageId: "unexpectedIf" }]
        : allowReturningBranches === "ifExhaustive"
          ? isExhaustiveIfViolation(node)
            ? [{ node, messageId: "incompleteIf" }]
            : getIfBranchViolations(node, context)
          : getIfBranchViolations(node, context),
  };
}

/**
 * Check if the given SwitchStatement violates this rule.
 */
function checkSwitchStatement(
  node: TSESTree.SwitchStatement,
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
  options: Readonly<RawOptions>,
): RuleResult<keyof typeof errorMessages, RawOptions> {
  const [{ allowReturningBranches }] = options;

  return {
    context,
    descriptors:
      allowReturningBranches === false
        ? [{ node, messageId: "unexpectedSwitch" }]
        : allowReturningBranches === "ifExhaustive"
          ? isExhaustiveSwitchViolation(node, context)
            ? [{ node, messageId: "incompleteSwitch" }]
            : getSwitchViolations(node, context)
          : getSwitchViolations(node, context),
  };
}

// Create the rule.
export const rule: Rule<keyof typeof errorMessages, RawOptions> = createRule<keyof typeof errorMessages, RawOptions>(
  name,
  meta,
  defaultOptions,
  {
    IfStatement: checkIfStatement,
    SwitchStatement: checkSwitchStatement,
  },
);
