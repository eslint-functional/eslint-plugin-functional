import { ASTUtils, TSESTree } from "@typescript-eslint/utils";
import { getParserServices } from "@typescript-eslint/utils/eslint-utils";
import type { JSONSchema4 } from "@typescript-eslint/utils/json-schema";
import type {
  ReportDescriptor,
  ReportSuggestionArray,
  RuleContext,
  RuleFix,
  RuleFixer,
} from "@typescript-eslint/utils/ts-eslint";
import type { Node as TSNode } from "typescript";

import tsApiUtils from "#/conditional-imports/ts-api-utils";
import typescript from "#/conditional-imports/typescript";
import { ruleNameScope } from "#/utils/misc";
import type { ESFunction } from "#/utils/node-types";
import { type NamedCreateRuleCustomMeta, type Rule, type RuleResult, createRule, getTypeOfNode } from "#/utils/rule";
import {
  isBlockStatement,
  isCallExpression,
  isIdentifier,
  isMemberExpression,
  isReturnStatement,
} from "#/utils/type-guards";

/**
 * The name of this rule.
 */
export const name = "prefer-tacit";

/**
 * The full name of this rule.
 */
export const fullName: `${typeof ruleNameScope}/${typeof name}` = `${ruleNameScope}/${name}`;

/**
 * The options this rule can take.
 */
type RawOptions = [
  {
    checkMemberExpressions: boolean;
  },
];

/**
 * The schema for the rule options.
 */
const schema: JSONSchema4[] = [
  {
    type: "object",
    properties: {
      checkMemberExpressions: {
        type: "boolean",
      },
    },
    additionalProperties: false,
  },
];

/**
 * The default options for the rule.
 */
const defaultOptions: RawOptions = [
  {
    checkMemberExpressions: false,
  },
];

/**
 * The possible error messages.
 */
const errorMessages = {
  generic: "Potentially unnecessary function wrapper.",
  genericSuggestion: "Remove unnecessary function wrapper.",
} as const;

/**
 * The meta data for this rule.
 */
const meta: NamedCreateRuleCustomMeta<keyof typeof errorMessages, RawOptions> = {
  type: "suggestion",
  docs: {
    category: "Stylistic",
    description: "Replaces `x => f(x)` with just `f`.",
    recommended: "recommended",
    recommendedSeverity: "warn",
    requiresTypeChecking: true,
  },
  messages: errorMessages,
  hasSuggestions: true,
  schema,
};

const getConstInitializer = (
  identifier: TSESTree.Identifier,
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
): TSESTree.Expression | null => {
  const variable = ASTUtils.findVariable(context.sourceCode.getScope(identifier), identifier);
  const [definition] = variable?.defs ?? [];
  return definition?.type === "Variable" &&
    definition.parent.kind === "const" &&
    definition.node.range[1] <= identifier.range[0]
    ? definition.node.init
    : null;
};

const isStableReference = (
  identifier: TSESTree.Identifier,
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
): boolean => {
  const variable = ASTUtils.findVariable(context.sourceCode.getScope(identifier), identifier);
  const [definition] = variable?.defs ?? [];
  return (
    definition === undefined ||
    (definition.type !== "ImportBinding" &&
      definition.type !== "Parameter" &&
      (definition.type !== "Variable" || definition.node.range[1] <= identifier.range[0]) &&
      variable?.references.every((reference) => !reference.isWrite() || reference.init === true) === true)
  );
};

const canBindMember = (
  member: TSESTree.MemberExpression,
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
): boolean => {
  if (
    typescript === undefined ||
    tsApiUtils === undefined ||
    member.computed ||
    member.optional ||
    !isIdentifier(member.property)
  ) {
    return false;
  }

  const { object, property } = member;
  const { esTreeNodeToTSNodeMap, program } = getParserServices(context);
  const receiver = esTreeNodeToTSNodeMap.get(object);
  if (typescript.isRegularExpressionLiteral(receiver)) {
    const flags = new Set(receiver.text.slice(receiver.text.lastIndexOf("/") + 1));
    return property.name === "test" && !flags.has("g") && !flags.has("y");
  }

  if (!isIdentifier(object) || !isStableReference(object, context)) {
    return false;
  }

  const type = getTypeOfNode(object, context);
  const symbol = type.getProperty(property.name);
  const checker = program.getTypeChecker();
  return (
    symbol !== undefined &&
    symbol.getDeclarations()?.some(typescript.isAccessor) === false &&
    tsApiUtils.isPropertyReadonlyInType(type, symbol.getEscapedName(), checker)
  );
};

const observesCall = (node: TSNode, receiverChanges: boolean): boolean =>
  typescript !== undefined &&
  ((receiverChanges && node.kind === typescript.SyntaxKind.ThisKeyword) ||
    (typescript.isIdentifier(node) && node.text === "arguments") ||
    typescript.forEachChild(node, (child) => observesCall(child, receiverChanges) || undefined) === true);

const canForwardCall = (
  callee: TSESTree.Expression,
  arity: number,
  hasExplicitTypeArguments: boolean,
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
): boolean => {
  if (typescript === undefined) {
    return false;
  }

  const { isParameter } = typescript;
  const type = getTypeOfNode(callee, context);
  const signatures = type.getCallSignatures();
  const receiverChanges = isIdentifier(callee);
  const matchingSignature =
    !type.isUnion() &&
    type.getConstructSignatures().length === 0 &&
    signatures.length === 1 &&
    signatures.every((signature) => {
      const declaration = signature.getDeclaration();
      return (
        signature.getParameters().length === arity &&
        declaration !== undefined &&
        (hasExplicitTypeArguments || (signature.getTypeParameters()?.length ?? 0) === 0) &&
        (!receiverChanges || signature.thisParameter === undefined) &&
        declaration.parameters.every(
          (parameter) =>
            isParameter(parameter) &&
            parameter.questionToken === undefined &&
            parameter.initializer === undefined &&
            parameter.dotDotDotToken === undefined,
        ) &&
        !observesCall(declaration, receiverChanges)
      );
    });

  const initializer = isIdentifier(callee) ? getConstInitializer(callee, context) : null;
  return (
    matchingSignature && (initializer === null || canForwardCall(initializer, arity, hasExplicitTypeArguments, context))
  );
};

const preservesWrapperType = (
  node: ESFunction,
  caller: TSESTree.CallExpression,
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
): boolean => {
  if (typescript === undefined) {
    return false;
  }

  const { esTreeNodeToTSNodeMap, program } = getParserServices(context);
  const tsWrapper = esTreeNodeToTSNodeMap.get(node);
  const tsCall = esTreeNodeToTSNodeMap.get(caller);

  if (!typescript.isFunctionLike(tsWrapper) || !typescript.isCallExpression(tsCall)) {
    return false;
  }

  const checker = program.getTypeChecker();
  const wrapper = checker.getSignatureFromDeclaration(tsWrapper);
  const target = checker.getResolvedSignature(tsCall);
  if (wrapper === undefined || wrapper.getReturnType() !== target?.getReturnType()) {
    return false;
  }

  const wrapperPredicate = checker.getTypePredicateOfSignature(wrapper);
  const targetPredicate = checker.getTypePredicateOfSignature(target);
  const targetParameters = target.getParameters();
  return (
    wrapperPredicate?.kind === targetPredicate?.kind &&
    wrapperPredicate?.type === targetPredicate?.type &&
    wrapperPredicate?.parameterIndex === targetPredicate?.parameterIndex &&
    wrapper.getParameters().every((parameter, index) => {
      const targetParameter = targetParameters[index];
      return (
        tsWrapper.parameters[index]?.type === undefined ||
        (targetParameter !== undefined &&
          checker.getTypeOfSymbolAtLocation(parameter, tsWrapper) ===
            checker.getTypeOfSymbolAtLocation(targetParameter, tsCall.expression))
      );
    })
  );
};

/**
 * Is the given node a direct child of a getter.
 */
function isDirectChildOfGetter(node: TSESTree.Node): boolean {
  const { parent } = node;
  if (parent?.type !== TSESTree.AST_NODE_TYPES.Property) {
    return false;
  }

  return parent.kind === "get";
}

/**
 * Get the fixes for a call to a reference violation.
 */
function fixFunctionCallToReference(
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
  fixer: RuleFixer,
  node: ESFunction,
  caller: TSESTree.CallExpression,
): RuleFix[] {
  // Fix to Instantiation Expression.
  if (caller.typeArguments !== undefined && caller.typeArguments.params.length > 0) {
    return [
      fixer.removeRange([node.range[0], caller.callee.range[0]]),
      fixer.removeRange([caller.typeArguments.range[1], node.range[1]]),
    ];
  }

  return [
    fixer.replaceText(
      node,
      isMemberExpression(caller.callee)
        ? `${context.sourceCode.getText(caller.callee)}.bind(${context.sourceCode.getText(caller.callee.object)})`
        : context.sourceCode.getText(caller.callee),
    ),
  ];
}

/**
 * Creates the suggestions.
 */
function buildSuggestions(
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
  node: ESFunction,
  caller: TSESTree.CallExpression,
): ReportSuggestionArray<keyof typeof errorMessages> {
  return [
    {
      messageId: "genericSuggestion",
      fix: (fixer) => fixFunctionCallToReference(context, fixer, node, caller),
    },
  ];
}

/**
 * Check for violations based on the given caller.
 */
function getCallDescriptors(
  node: ESFunction,
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
  options: RawOptions,
  caller: TSESTree.CallExpression,
): Array<ReportDescriptor<keyof typeof errorMessages>> {
  const [{ checkMemberExpressions }] = options;

  if (
    !isIdentifier(caller.callee) &&
    !(
      checkMemberExpressions &&
      caller.typeArguments === undefined &&
      !caller.optional &&
      isMemberExpression(caller.callee) &&
      canBindMember(caller.callee, context)
    )
  ) {
    return [];
  }

  if (
    (!isIdentifier(caller.callee) || isStableReference(caller.callee, context)) &&
    node.params.length === caller.arguments.length &&
    node.params.every((param, index) => {
      const callArg = caller.arguments[index]!;
      return isIdentifier(callArg) && isIdentifier(param) && !param.optional && callArg.name === param.name;
    })
  ) {
    if (
      canForwardCall(caller.callee, caller.arguments.length, caller.typeArguments !== undefined, context) &&
      preservesWrapperType(node, caller, context)
    ) {
      return [
        {
          node,
          messageId: "generic",
          suggest: buildSuggestions(context, node, caller),
        },
      ];
    }
    return [];
  }
  return [];
}

/**
 * Check for violations in the form: `x => f(x)`.
 */
function getDirectCallDescriptors(
  node: ESFunction,
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
  options: RawOptions,
): Array<ReportDescriptor<keyof typeof errorMessages>> {
  if (isCallExpression(node.body)) {
    return getCallDescriptors(node, context, options, node.body);
  }
  return [];
}

/**
 * Check for violations in the form: `x => { return f(x); }`.
 */
function getNestedCallDescriptors(
  node: ESFunction,
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
  options: RawOptions,
): Array<ReportDescriptor<keyof typeof errorMessages>> {
  if (
    isBlockStatement(node.body) &&
    node.body.body.length === 1 &&
    isReturnStatement(node.body.body[0]!) &&
    node.body.body[0].argument !== null &&
    isCallExpression(node.body.body[0].argument)
  ) {
    return getCallDescriptors(node, context, options, node.body.body[0].argument);
  }
  return [];
}

/**
 * Check if the given function node violates this rule.
 */
function checkFunction(
  node: ESFunction,
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
  options: RawOptions,
): RuleResult<keyof typeof errorMessages, RawOptions> {
  if (node.typeParameters !== undefined || isDirectChildOfGetter(node)) {
    return {
      context,
      descriptors: [],
    };
  }

  return {
    context,
    descriptors: [
      ...getDirectCallDescriptors(node, context, options),
      ...getNestedCallDescriptors(node, context, options),
    ],
  };
}

// Create the rule.
export const rule: Rule<keyof typeof errorMessages, RawOptions> = createRule<keyof typeof errorMessages, RawOptions>(
  name,
  meta,
  defaultOptions,
  {
    FunctionExpression: checkFunction,
    ArrowFunctionExpression: checkFunction,
  },
);
