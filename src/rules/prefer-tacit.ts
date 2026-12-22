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
import type { ParameterDeclaration, Signature, Node as TSNode, Symbol as TSSymbol, Type } from "typescript";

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
  isNewExpression,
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

type Context = Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>;

const findVariable = (identifier: TSESTree.Identifier, context: Context) =>
  ASTUtils.findVariable(context.sourceCode.getScope(identifier), identifier);

const getConstDefinition = (identifier: TSESTree.Identifier, wrapper: ESFunction, context: Context) => {
  const variable = findVariable(identifier, context);
  const [definition] = variable?.defs ?? [];
  if (
    variable === null ||
    definition?.type !== "Variable" ||
    definition.parent.kind !== "const" ||
    definition.node.id !== definition.name ||
    definition.node.range[1] > identifier.range[0]
  ) {
    return undefined;
  }

  const scope = variable.scope.block;
  const ancestors = context.sourceCode.getAncestors(wrapper);
  const declarationParent = definition.parent.parent;
  const crossesFunction = ancestors.some(
    (ancestor) =>
      ancestor.type === TSESTree.AST_NODE_TYPES.FunctionDeclaration &&
      ancestor !== scope &&
      ancestor.range[0] >= scope.range[0],
  );
  const crossesSwitchCase =
    declarationParent?.type === TSESTree.AST_NODE_TYPES.SwitchCase && !ancestors.includes(declarationParent);
  return crossesFunction || crossesSwitchCase ? undefined : definition;
};

const isRequiredParameter = (parameter: ParameterDeclaration): boolean =>
  parameter.questionToken === undefined &&
  parameter.initializer === undefined &&
  parameter.dotDotDotToken === undefined;

const observesCall = (node: TSNode, checksArguments: boolean): boolean =>
  typescript !== undefined &&
  (node.kind === typescript.SyntaxKind.ThisKeyword ||
    node.kind === typescript.SyntaxKind.SuperKeyword ||
    (checksArguments && typescript.isIdentifier(node) && node.text === "arguments") ||
    typescript.forEachChild(node, (child) => observesCall(child, checksArguments) || undefined) === true);

const canForwardImplementation = (node: ESFunction, arity: number | undefined, context: Context): boolean => {
  const implementation = getParserServices(context).esTreeNodeToTSNodeMap.get(node);
  return (
    typescript !== undefined &&
    typescript.isFunctionLike(implementation) &&
    (arity === undefined ||
      (implementation.parameters.length === arity && implementation.parameters.every(isRequiredParameter))) &&
    !observesCall(implementation, arity !== undefined)
  );
};

const getNamedMemberAccess = (identifier: TSESTree.Node) => {
  const access = identifier.parent;
  return access !== undefined &&
    isMemberExpression(access) &&
    access.object === identifier &&
    !access.computed &&
    isIdentifier(access.property)
    ? access
    : undefined;
};

const canBindMember = (
  member: TSESTree.MemberExpression,
  wrapper: ESFunction,
  arity: number,
  context: Context,
): boolean => {
  if (typescript === undefined || member.computed || member.optional || !isIdentifier(member.property)) {
    return false;
  }

  const { object, property } = member;
  const receiver = getParserServices(context).esTreeNodeToTSNodeMap.get(object);
  if (typescript.isRegularExpressionLiteral(receiver)) {
    const flags = new Set(receiver.text.slice(receiver.text.lastIndexOf("/") + 1));
    return property.name === "test" && !flags.has("g") && !flags.has("y");
  }

  if (!isIdentifier(object)) {
    return false;
  }

  const definition = getConstDefinition(object, wrapper, context);
  const initializer = definition?.node.init;
  if (
    initializer?.type !== TSESTree.AST_NODE_TYPES.ObjectExpression ||
    definition?.parent.parent?.type === TSESTree.AST_NODE_TYPES.ExportNamedDeclaration ||
    !initializer.properties.every(
      (entry) => entry.type === TSESTree.AST_NODE_TYPES.Property && !entry.computed && isIdentifier(entry.key),
    )
  ) {
    return false;
  }

  const entries = initializer.properties.filter(
    (entry) =>
      entry.type === TSESTree.AST_NODE_TYPES.Property && isIdentifier(entry.key) && entry.key.name === property.name,
  );
  const [entry] = entries;
  return (
    entries.length === 1 &&
    entry?.type === TSESTree.AST_NODE_TYPES.Property &&
    entry.kind === "init" &&
    (entry.value.type === TSESTree.AST_NODE_TYPES.ArrowFunctionExpression ||
      entry.value.type === TSESTree.AST_NODE_TYPES.FunctionExpression) &&
    canForwardImplementation(entry.value, arity, context) &&
    findVariable(object, context)?.references.every(({ identifier, init }) => {
      const access = getNamedMemberAccess(identifier);
      return (
        init === true ||
        (access !== undefined &&
          isIdentifier(access.property) &&
          access.property.name === property.name &&
          isCallExpression(access.parent) &&
          access.parent.callee === access)
      );
    }) === true
  );
};

const isAmbientDeclaration = (node: TSNode): boolean => {
  if (typescript === undefined) {
    return false;
  }

  return (
    ((typescript.isFunctionDeclaration(node) ||
      typescript.isVariableDeclaration(node) ||
      typescript.isClassDeclaration(node) ||
      typescript.isModuleDeclaration(node)) &&
      (typescript.getCombinedModifierFlags(node) & typescript.ModifierFlags.Ambient) !== 0) ||
    (node.parent !== undefined && isAmbientDeclaration(node.parent))
  );
};

const canTrustDeclaration = (
  callee: TSESTree.Identifier,
  thisParameter: TSSymbol | undefined,
  context: Context,
  allowsDefaultLibraryVar = false,
) => {
  if (typescript === undefined) {
    return false;
  }

  const { esTreeNodeToTSNodeMap, program } = getParserServices(context);
  const checker = program.getTypeChecker();
  const identifier = esTreeNodeToTSNodeMap.get(callee);
  const symbol = checker.getSymbolAtLocation(identifier);
  if (symbol === undefined) {
    return false;
  }

  const isImport = (symbol.flags & typescript.SymbolFlags.Alias) !== 0;
  const target = isImport ? checker.getAliasedSymbol(symbol) : symbol;
  const declarations = target.getDeclarations();
  if (
    target.getName() === "eval" ||
    declarations === undefined ||
    declarations.length === 0 ||
    (thisParameter !== undefined &&
      (checker.getTypeOfSymbolAtLocation(thisParameter, identifier).flags & typescript.TypeFlags.Void) === 0)
  ) {
    return false;
  }

  const allowsVar =
    allowsDefaultLibraryVar &&
    declarations.every((declaration) => program.isSourceFileDefaultLibrary(declaration.getSourceFile()));
  const {
    NodeFlags,
    isFunctionDeclaration,
    isClassDeclaration,
    isModuleDeclaration,
    isVariableDeclaration,
    isVariableDeclarationList,
    isIdentifier: isTSIdentifier,
    isBindingElement,
    isParameter,
  } = typescript;
  return declarations.every((declaration) => {
    const fromDeclarationFile = declaration.getSourceFile().isDeclarationFile;
    const isAmbient = !isImport && isAmbientDeclaration(declaration);
    if (isVariableDeclaration(declaration)) {
      return (
        (fromDeclarationFile || isAmbient) &&
        declaration.initializer === undefined &&
        isTSIdentifier(declaration.name) &&
        isVariableDeclarationList(declaration.parent) &&
        ((declaration.parent.flags & NodeFlags.Const) !== 0 ||
          (allowsVar && (declaration.parent.flags & NodeFlags.BlockScoped) === 0))
      );
    }

    return (
      (fromDeclarationFile && !isBindingElement(declaration) && !isParameter(declaration)) ||
      (isAmbient &&
        ((isFunctionDeclaration(declaration) && declaration.body === undefined) ||
          isClassDeclaration(declaration) ||
          isModuleDeclaration(declaration)))
    );
  });
};

const canTrustConsumer = (identifier: TSESTree.Identifier, wrapper: ESFunction, context: Context): boolean => {
  if (
    findVariable(identifier, context)?.references.some(
      (reference) => reference.isWrite() && reference.init !== true,
    ) === true
  ) {
    return false;
  }

  if (canTrustDeclaration(identifier, undefined, context)) {
    return true;
  }

  const initializer = getConstDefinition(identifier, wrapper, context)?.node.init;
  return (
    initializer !== undefined &&
    initializer !== null &&
    isIdentifier(initializer) &&
    canTrustConsumer(initializer, wrapper, context)
  );
};

const canTrustMemberReceiver = (receiver: TSESTree.Identifier, context: Context): boolean => {
  if (
    typescript === undefined ||
    tsApiUtils === undefined ||
    !canTrustDeclaration(receiver, undefined, context, true)
  ) {
    return false;
  }

  const { esTreeNodeToTSNodeMap } = getParserServices(context);
  const { isPropertyAccessExpression } = typescript;
  const { getAccessKind, AccessKind } = tsApiUtils;
  const references =
    findVariable(receiver, context)?.references ??
    context.sourceCode.scopeManager?.globalScope?.through.filter(({ identifier }) => identifier.name === receiver.name);
  return (
    references?.every(({ identifier }) => {
      const member = getNamedMemberAccess(identifier);
      if (member === undefined) {
        return false;
      }

      const access = esTreeNodeToTSNodeMap.get(member);
      const { parent } = member;
      return (
        isPropertyAccessExpression(access) &&
        getAccessKind(access) === AccessKind.Read &&
        ((!isCallExpression(parent) && !isNewExpression(parent)) || parent.callee === member)
      );
    }) === true
  );
};

const getFixedCallbackSignature = (type: Type, arity: number) => {
  const constituents = type.isUnion() ? type.types : [type];
  const signatures = constituents.flatMap((part) => part.getCallSignatures());
  const [signature] = signatures;
  return signatures.length === 1 &&
    signature?.getParameters().length === arity &&
    signature.getDeclaration()?.parameters.every(isRequiredParameter)
    ? signature
    : undefined;
};

const getCallbackSite = (wrapper: ESFunction, context: Context) => {
  if (typescript === undefined) {
    return undefined;
  }

  const { esTreeNodeToTSNodeMap, program } = getParserServices(context);
  const node = esTreeNodeToTSNodeMap.get(wrapper);
  if (!typescript.isArrowFunction(node) && !typescript.isFunctionExpression(node)) {
    return undefined;
  }

  const call = node.parent;
  if (!typescript.isCallExpression(call) && !typescript.isNewExpression(call)) {
    return undefined;
  }

  const argumentIndex = call.arguments?.indexOf(node) ?? -1;
  if (argumentIndex === -1 || call.arguments?.slice(0, argumentIndex).some(typescript.isSpreadElement) === true) {
    return undefined;
  }

  const checker = program.getTypeChecker();
  const consumer = checker.getTypeAtLocation(call.expression);
  const signatures = typescript.isNewExpression(call)
    ? consumer.getConstructSignatures()
    : (typescript.isCallChain(call) ? checker.getNonNullableType(consumer) : consumer).getCallSignatures();
  return { node, call, argumentIndex, signatures };
};

const isAssignableToDeclaredCallback = (wrapper: ESFunction, callee: TSESTree.Identifier, context: Context) => {
  const site = getCallbackSite(wrapper, context);
  if (typescript === undefined || site === undefined) {
    return undefined;
  }

  const { tsNodeToESTreeNodeMap, program } = getParserServices(context);
  const { node, call, argumentIndex, signatures } = site;
  const { expression } = call;
  const isMember =
    typescript.isPropertyAccessExpression(expression) || typescript.isElementAccessExpression(expression);
  const receiver = tsNodeToESTreeNodeMap.get(isMember ? expression.expression : expression);
  if (
    !isIdentifier(receiver) ||
    !(isMember ? canTrustMemberReceiver(receiver, context) : canTrustConsumer(receiver, wrapper, context))
  ) {
    return undefined;
  }

  const checker = program.getTypeChecker();
  const consumerDeclaration = checker.getResolvedSignature(call)?.getDeclaration();
  if (
    signatures.length === 0 ||
    !signatures.every((signature) => {
      const parameter = signature.getParameters()[argumentIndex];
      return (
        parameter !== undefined &&
        getFixedCallbackSignature(checker.getTypeOfSymbolAtLocation(parameter, expression), wrapper.params.length) !==
          undefined
      );
    }) ||
    consumerDeclaration === undefined ||
    !(consumerDeclaration.getSourceFile().isDeclarationFile || isAmbientDeclaration(consumerDeclaration))
  ) {
    return undefined;
  }

  const type = checker.getContextualType(node);
  const declaration =
    type === undefined ? undefined : getFixedCallbackSignature(type, wrapper.params.length)?.getDeclaration();
  if (
    type === undefined ||
    declaration === undefined ||
    !(declaration.getSourceFile().isDeclarationFile || isAmbientDeclaration(declaration))
  ) {
    return undefined;
  }

  return checker.isTypeAssignableTo(getTypeOfNode(callee, context), type);
};

const isNonCallable = (type: Type): boolean =>
  typescript !== undefined &&
  ((type.flags & (typescript.TypeFlags.Undefined | typescript.TypeFlags.Null)) !== 0 ||
    ((type.flags & typescript.TypeFlags.Object) !== 0 &&
      type.getProperties().length > 0 &&
      type.getCallSignatures().length === 0 &&
      type.getConstructSignatures().length === 0));

const isPlainCallbackType = (type: Type): boolean => {
  if (typescript === undefined) {
    return false;
  }

  const callbacks = (type.isUnion() ? type.types : [type]).filter((part) => !isNonCallable(part));
  const [callback] = callbacks;
  const signatures = callback?.getCallSignatures() ?? [];
  return (
    callback !== undefined &&
    callbacks.length === 1 &&
    (callback.flags & typescript.TypeFlags.Object) !== 0 &&
    signatures.length === 1 &&
    signatures.every((signature) => signature.getTypeParameters() === undefined) &&
    callback.getConstructSignatures().length === 0 &&
    callback.getProperties().length === 0
  );
};

const isPlainCallbackArgument = (wrapper: ESFunction, context: Context): boolean => {
  const site = getCallbackSite(wrapper, context);
  if (site === undefined) {
    return false;
  }

  const { call, argumentIndex, signatures } = site;
  const checker = getParserServices(context).program.getTypeChecker();
  return (
    signatures.length > 0 &&
    signatures.every((signature) => {
      const parameter = signature.getParameters()[argumentIndex];
      return parameter !== undefined && isPlainCallbackType(checker.getTypeOfSymbolAtLocation(parameter, call));
    })
  );
};

const preservesInferredTypeArguments = (
  node: ESFunction,
  caller: TSESTree.CallExpression,
  context: Context,
): boolean => {
  const site = getCallbackSite(node, context);
  if (typescript === undefined || site === undefined || !isIdentifier(caller.callee)) {
    return false;
  }

  const { esTreeNodeToTSNodeMap, program } = getParserServices(context);
  const checker = program.getTypeChecker();
  const { node: wrapper, call: consumerCall, signatures } = site;
  const call = esTreeNodeToTSNodeMap.get(caller);
  const consumerResult = checker.getResolvedSignature(consumerCall)?.getReturnType();
  if (
    !typescript.isCallExpression(call) ||
    (wrapper.flags & typescript.NodeFlags.JavaScriptFile) !== 0 ||
    wrapper.parameters.some(({ type }) => type !== undefined) ||
    signatures.length !== 1 ||
    !isPlainCallbackArgument(node, context) ||
    consumerResult === undefined ||
    consumerResult.getCallSignatures().length > 0 ||
    consumerResult.getConstructSignatures().length > 0
  ) {
    return false;
  }

  const getParameterTypes = (signature: Signature | undefined) =>
    signature?.getParameters().map((parameter) => checker.getTypeOfSymbolAtLocation(parameter, call.expression)) ?? [];
  const [signature] = getTypeOfNode(caller.callee, context).getCallSignatures();
  const declaredTypes = getParameterTypes(signature);
  const resolvedTypes = getParameterTypes(checker.getResolvedSignature(call));
  return (
    signature
      ?.getTypeParameters()
      ?.every((typeParameter) =>
        wrapper.parameters.some(
          (parameter, index) =>
            declaredTypes[index] === typeParameter && resolvedTypes[index] === checker.getTypeAtLocation(parameter),
        ),
      ) === true
  );
};

const canForwardCall = (
  callee: TSESTree.Identifier | TSESTree.MemberExpression,
  wrapper: ESFunction,
  arity: number | undefined,
  allowsTypeParameters: boolean,
  context: Context,
): boolean => {
  const type = getTypeOfNode(callee, context);
  const signatures = type.getCallSignatures();
  const [signature] = signatures;
  if (
    type.isUnion() ||
    type.getProperties().length > 0 ||
    type.getConstructSignatures().length > 0 ||
    signatures.length !== 1 ||
    signature === undefined ||
    (!allowsTypeParameters && (signature.getTypeParameters()?.length ?? 0) !== 0) ||
    (arity !== undefined &&
      (signature.getParameters().length !== arity ||
        !signature.getDeclaration()?.parameters.every(isRequiredParameter)))
  ) {
    return false;
  }

  if (isMemberExpression(callee)) {
    return (
      arity !== undefined && signature.thisParameter === undefined && canBindMember(callee, wrapper, arity, context)
    );
  }

  const variable = findVariable(callee, context);
  if (
    callee.name === "eval" ||
    variable?.references.some((reference) => reference.isWrite() && reference.init !== true) === true
  ) {
    return false;
  }

  if (canTrustDeclaration(callee, signature.thisParameter, context)) {
    return true;
  }

  if (signature.thisParameter !== undefined) {
    return false;
  }

  const [definition] = variable?.defs ?? [];
  if (definition?.type === "FunctionName") {
    return (
      definition.node.type === TSESTree.AST_NODE_TYPES.FunctionDeclaration &&
      variable?.defs.length === 1 &&
      variable.references.every((reference) => !reference.isWrite()) &&
      canForwardImplementation(definition.node, arity, context)
    );
  }

  const initializer = getConstDefinition(callee, wrapper, context)?.node.init;
  if (initializer !== null && initializer !== undefined && isIdentifier(initializer)) {
    return canForwardCall(initializer, wrapper, arity, allowsTypeParameters, context);
  }

  return (
    (initializer?.type === TSESTree.AST_NODE_TYPES.ArrowFunctionExpression ||
      initializer?.type === TSESTree.AST_NODE_TYPES.FunctionExpression) &&
    canForwardImplementation(initializer, arity, context)
  );
};

const canReplaceDeclaration = (node: TSESTree.FunctionDeclaration, context: Context): boolean => {
  const [variable] = context.sourceCode.getDeclaredVariables(node);
  const sourceFile = getParserServices(context).esTreeNodeToTSNodeMap.get(node).getSourceFile();
  return (
    ((node.parent?.type === TSESTree.AST_NODE_TYPES.Program && typescript?.isExternalModule(sourceFile) === true) ||
      node.parent?.type === TSESTree.AST_NODE_TYPES.BlockStatement) &&
    variable?.defs.length === 1 &&
    variable.references.every(
      (reference) =>
        !reference.isWrite() &&
        reference.identifier.range[0] >= node.range[1] &&
        !context.sourceCode
          .getAncestors(reference.identifier)
          .some(
            (ancestor) =>
              ancestor.type === TSESTree.AST_NODE_TYPES.FunctionDeclaration && ancestor.range[0] > node.range[0],
          ) &&
        reference.identifier.parent?.type !== TSESTree.AST_NODE_TYPES.ExportSpecifier &&
        reference.identifier.parent?.type !== TSESTree.AST_NODE_TYPES.ExportDefaultDeclaration &&
        reference.identifier.parent?.type !== TSESTree.AST_NODE_TYPES.TSExportAssignment,
    )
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
  const restParameter =
    target.getDeclaration()?.parameters.at(-1)?.dotDotDotToken === undefined ? undefined : targetParameters.at(-1);
  const { IndexKind } = typescript;
  return (
    wrapperPredicate?.kind === targetPredicate?.kind &&
    wrapperPredicate?.type === targetPredicate?.type &&
    wrapperPredicate?.parameterIndex === targetPredicate?.parameterIndex &&
    wrapper.getParameters().every((parameter, index) => {
      if (tsWrapper.parameters[index]?.type === undefined && isPlainCallbackArgument(node, context)) {
        return true;
      }

      const targetParameter = targetParameters[index] ?? restParameter;
      if (targetParameter === undefined) {
        return false;
      }

      const targetType = checker.getTypeOfSymbolAtLocation(targetParameter, tsCall.expression);
      const forwardedType =
        targetParameter === restParameter
          ? checker.isArrayType(targetType)
            ? checker.getIndexTypeOfType(targetType, IndexKind.Number)
            : undefined
          : targetType;
      return checker.getTypeOfSymbolAtLocation(parameter, tsWrapper) === forwardedType;
    })
  );
};

const removesSuppression = (node: ESFunction, callee: TSESTree.CallExpression["callee"], context: Context): boolean =>
  context.sourceCode
    .getCommentsInside(node)
    .some(
      ({ range: [start, end], value }) =>
        (start < callee.range[0] || end > callee.range[1]) &&
        /^[\s*/]*(?:@ts-(?:expect-error|ignore|nocheck)|eslint-disable)\b/mu.test(value),
    );

const isMethodOrAccessor = (node: ESFunction): boolean =>
  node.type === TSESTree.AST_NODE_TYPES.FunctionExpression &&
  (node.parent?.type === TSESTree.AST_NODE_TYPES.MethodDefinition ||
    (node.parent?.type === TSESTree.AST_NODE_TYPES.Property && (node.parent.method || node.parent.kind !== "init")));

/**
 * Get the fixes for a call to a reference violation.
 */
function fixFunctionCallToReference(
  context: Readonly<RuleContext<keyof typeof errorMessages, RawOptions>>,
  fixer: RuleFixer,
  node: ESFunction,
  caller: TSESTree.CallExpression,
): RuleFix[] {
  const { callee, typeArguments } = caller;
  const target = context.sourceCode.getText(callee);
  const replacement = isMemberExpression(callee)
    ? `${target}.bind(${context.sourceCode.getText(callee.object)})`
    : target + (typeArguments === undefined ? "" : context.sourceCode.getText(typeArguments));

  return [
    fixer.replaceText(
      node,
      node.type === TSESTree.AST_NODE_TYPES.FunctionDeclaration && node.id !== null
        ? `const ${node.id.name} = ${replacement};`
        : replacement,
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
    !(checkMemberExpressions && caller.typeArguments === undefined && isMemberExpression(caller.callee))
  ) {
    return [];
  }

  if (
    !caller.optional &&
    node.params.length === caller.arguments.length &&
    node.params.every((param, index) => {
      const callArg = caller.arguments[index]!;
      return isIdentifier(callArg) && isIdentifier(param) && !param.optional && callArg.name === param.name;
    })
  ) {
    const declaredCallback = isIdentifier(caller.callee)
      ? isAssignableToDeclaredCallback(node, caller.callee, context)
      : undefined;
    if (
      declaredCallback !== false &&
      canForwardCall(
        caller.callee,
        node,
        declaredCallback === undefined ? caller.arguments.length : undefined,
        caller.typeArguments !== undefined || preservesInferredTypeArguments(node, caller, context),
        context,
      ) &&
      !removesSuppression(node, caller.callee, context) &&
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
  if (
    node.async ||
    node.generator ||
    node.typeParameters !== undefined ||
    isMethodOrAccessor(node) ||
    (node.type === TSESTree.AST_NODE_TYPES.FunctionDeclaration && !canReplaceDeclaration(node, context))
  ) {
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
    FunctionDeclaration: checkFunction,
    FunctionExpression: checkFunction,
    ArrowFunctionExpression: checkFunction,
  },
);
