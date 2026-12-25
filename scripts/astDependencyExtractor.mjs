import path from "node:path";
import ts from "typescript";

export function extractModuleSpecifiers(source, filePath = "file.ts") {
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    false,
    scriptKindForFilePath(filePath),
  );
  const specifiers = [];
  const seenSpecifierNodes = new Set();
  const rootScope = createScope(null);
  const deferredEntries = new Map();
  const activeTryFrames = [];
  let globalLoaderVersion = 0;
  let lastFlushedLoaderVersion = 0;
  let isFlushingDeferred = false;

  function recordSpecifier(literalNode) {
    if (seenSpecifierNodes.has(literalNode)) {
      return;
    }
    seenSpecifierNodes.add(literalNode);
    specifiers.push(literalNode.text);
  }

  function setBinding(scope, name, kind) {
    const prev = scope.bindings.get(name);
    if (prev && prev !== "shadowed" && kind === "shadowed") {
      if (globalLoaderVersion !== lastFlushedLoaderVersion) {
        flushDeferredFunctions();
      }
      for (const frame of activeTryFrames) {
        const scopeIndex = frame.scopes.indexOf(scope);
        if (scopeIndex !== -1 && !frame.everLoaders[scopeIndex].has(name)) {
          frame.everLoaders[scopeIndex].set(name, prev);
        }
      }
    }
    if (setScopeBinding(scope, name, kind)) {
      globalLoaderVersion += 1;
    }
  }

  function mergeTrackedScopes(scopes, before, branchA, branchB) {
    if (mergeScopes(scopes, before, branchA, branchB)) {
      globalLoaderVersion += 1;
    }
  }

  function visitConditionally(scope, evaluate) {
    const trackedScopes = collectCurrentFunctionScopes(scope);
    const before = snapshotScopes(trackedScopes);
    const result = evaluate();
    const after = snapshotScopes(trackedScopes);
    mergeTrackedScopes(trackedScopes, before, before, after);
    return result;
  }

  function registerDeferredEntry(node, kind, outerScope, outerVarScope) {
    const scopeChain = collectScopeChain(outerScope);
    const recordedVersions = scopeChain.map((item) => item.loaderVersion);
    deferredEntries.set(node, {
      kind,
      node,
      outerScope,
      outerVarScope,
      recordedVersions,
      scopeChain,
    });
  }

  function flushDeferredFunctions() {
    if (isFlushingDeferred || globalLoaderVersion === lastFlushedLoaderVersion) {
      return;
    }
    isFlushingDeferred = true;
    try {
      const maxPasses = 16;
      for (let pass = 0; pass < maxPasses; pass += 1) {
        lastFlushedLoaderVersion = globalLoaderVersion;
        let ranAny = false;
        for (const entry of Array.from(deferredEntries.values())) {
          if (deferredEntries.get(entry.node) !== entry) {
            continue;
          }
          if (!hasDeferredEntryChanged(entry)) {
            continue;
          }
          syncDeferredEntryVersions(entry);
          ranAny = true;
          if (entry.kind === "function") {
            visitFunctionLike(entry.node, entry.outerScope, entry.outerVarScope, true);
          } else if (entry.kind === "propertyInitializer" && entry.node.initializer) {
            visit(entry.node.initializer, entry.outerScope, entry.outerVarScope);
          }
        }
        if (!ranAny || globalLoaderVersion === lastFlushedLoaderVersion) {
          break;
        }
      }
    } finally {
      isFlushingDeferred = false;
    }
  }

  function visitPossiblyZeroIterationLoop(loopScope, runBody, runConditionAfterBody = null) {
    const trackedScopes = collectCurrentFunctionScopes(loopScope);
    const beforePass1 = snapshotScopes(trackedScopes);
    const versionBeforePass1 = globalLoaderVersion;
    runBody();
    const afterPass1 = snapshotScopes(trackedScopes);
    mergeTrackedScopes(trackedScopes, beforePass1, beforePass1, afterPass1);

    if (globalLoaderVersion !== versionBeforePass1) {
      const beforePass2 = snapshotScopes(trackedScopes);
      if (runConditionAfterBody) {
        runConditionAfterBody();
      }
      runBody();
      const afterPass2 = snapshotScopes(trackedScopes);
      mergeTrackedScopes(trackedScopes, beforePass2, beforePass2, afterPass2);
    }
  }

  collectModuleImports(sourceFile.statements, rootScope);
  shadowDirectNonVariableDeclarations(sourceFile.statements, rootScope);
  shadowHoistedVarBindings(sourceFile, rootScope);
  shadowStatementLexicalBindings(sourceFile.statements, rootScope);

  function visitStatementList(statements, scope, varScope) {
    for (const statement of statements) {
      visit(statement, scope, varScope);
      if (globalLoaderVersion !== lastFlushedLoaderVersion) {
        flushDeferredFunctions();
      }
    }
  }

  function evaluateVariableDeclarationList(declarationList, evalScope, varScope, targetScope) {
    for (const declaration of declarationList.declarations) {
      if (declaration.type) {
        visit(declaration.type, evalScope, varScope);
      }
      if (declaration.initializer) {
        const initKind = visit(declaration.initializer, evalScope, varScope);
        bindPatternFromExpressionKind(declaration.name, initKind, evalScope, varScope, targetScope);
      } else if (!ts.isIdentifier(declaration.name)) {
        bindPatternFromExpressionKind(declaration.name, null, evalScope, varScope, targetScope);
      }
    }
  }

  function bindPatternFromExpressionKind(bindingName, expressionKind, evalScope, varScope, targetScope) {
    if (ts.isIdentifier(bindingName)) {
      setBinding(targetScope, bindingName.text, expressionKind ?? "shadowed");
      return;
    }

    if (ts.isObjectBindingPattern(bindingName)) {
      for (const element of bindingName.elements) {
        if (!ts.isBindingElement(element)) continue;
        if (element.propertyName && ts.isComputedPropertyName(element.propertyName)) {
          visit(element.propertyName.expression, evalScope, varScope);
        }
        if (element.dotDotDotToken) {
          addBindingNames(element.name, (name) => shadowBinding(targetScope, name));
          continue;
        }
        const propertyName = readBindingElementPropertyName(element);
        const propKind = propertyKindFor(expressionKind, propertyName);
        const defaultKind = element.initializer
          ? visitConditionally(evalScope, () => visit(element.initializer, evalScope, varScope))
          : null;
        const memberKind = propKind ?? defaultKind;
        bindPatternFromExpressionKind(element.name, memberKind, evalScope, varScope, targetScope);
      }
      return;
    }

    if (ts.isArrayBindingPattern(bindingName)) {
      for (const element of bindingName.elements) {
        if (!ts.isBindingElement(element)) continue;
        if (element.dotDotDotToken) {
          addBindingNames(element.name, (name) => shadowBinding(targetScope, name));
          continue;
        }
        const defaultKind = element.initializer
          ? visitConditionally(evalScope, () => visit(element.initializer, evalScope, varScope))
          : null;
        bindPatternFromExpressionKind(element.name, defaultKind, evalScope, varScope, targetScope);
      }
    }
  }

  function assignIdentifier(name, assignedKind, scope) {
    const ownerScope = findBindingScope(scope, name);
    if (!ownerScope) {
      return;
    }
    if (isWithinCurrentFunction(scope, ownerScope)) {
      setBinding(ownerScope, name, assignedKind ?? "shadowed");
      return;
    }
    setBinding(scope, name, assignedKind ?? "shadowed");
    if (assignedKind) {
      setBinding(ownerScope, name, assignedKind);
    }
  }

  function assignDestructuringTarget(rawTarget, expressionKind, scope, varScope) {
    const target = unwrapExpression(rawTarget);

    if (ts.isIdentifier(target)) {
      assignIdentifier(target.text, expressionKind, scope);
      return;
    }

    if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const defaultKind = visitConditionally(scope, () => visit(target.right, scope, varScope));
      assignDestructuringTarget(target.left, expressionKind ?? defaultKind, scope, varScope);
      return;
    }

    if (ts.isObjectLiteralExpression(target)) {
      for (const property of target.properties) {
        if (ts.isShorthandPropertyAssignment(property)) {
          const propKind = propertyKindFor(expressionKind, property.name.text);
          const defaultKind = property.objectAssignmentInitializer
            ? visitConditionally(scope, () => visit(property.objectAssignmentInitializer, scope, varScope))
            : null;
          assignIdentifier(property.name.text, propKind ?? defaultKind, scope);
        } else if (ts.isPropertyAssignment(property)) {
          if (ts.isComputedPropertyName(property.name)) {
            visit(property.name.expression, scope, varScope);
          }
          const propName = readPropertyNameText(property.name);
          const propKind = propertyKindFor(expressionKind, propName);
          assignDestructuringTarget(property.initializer, propKind, scope, varScope);
        } else if (ts.isSpreadAssignment(property)) {
          assignDestructuringTarget(property.expression, null, scope, varScope);
        }
      }
      return;
    }

    if (ts.isArrayLiteralExpression(target)) {
      for (const element of target.elements) {
        if (ts.isOmittedExpression(element)) continue;
        if (ts.isSpreadElement(element)) {
          assignDestructuringTarget(element.expression, null, scope, varScope);
        } else {
          assignDestructuringTarget(element, null, scope, varScope);
        }
      }
      return;
    }

    visit(target, scope, varScope);
  }

  function visit(node, scope, varScope) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      recordSpecifier(node.moduleSpecifier);
      return null;
    }

    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      recordSpecifier(node.moduleSpecifier);
      return null;
    }

    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      recordSpecifier(node.moduleReference.expression);
      return null;
    }

    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      recordSpecifier(node.argument.literal);
      ts.forEachChild(node, (child) => {
        visit(child, scope, varScope);
      });
      return null;
    }

    if (ts.isIdentifier(node)) {
      return resolveIdentifierExpressionKind(node.text, scope);
    }

    if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) {
      return visit(node.expression, scope, varScope);
    }

    if (
      ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isSatisfiesExpression(node)
    ) {
      if (node.type) {
        visit(node.type, scope, varScope);
      }
      return visit(node.expression, scope, varScope);
    }

    if (ts.isPropertyAccessExpression(node)) {
      const targetKind = visit(node.expression, scope, varScope);
      return propertyKindFor(targetKind, node.name.text);
    }

    if (ts.isElementAccessExpression(node)) {
      const targetKind = visit(node.expression, scope, varScope);
      if (node.argumentExpression) {
        if (ts.isOptionalChain(node)) {
          visitConditionally(scope, () => visit(node.argumentExpression, scope, varScope));
        } else {
          visit(node.argumentExpression, scope, varScope);
        }
        const unwrappedArg = unwrapExpression(node.argumentExpression);
        if (ts.isStringLiteralLike(unwrappedArg)) {
          return propertyKindFor(targetKind, unwrappedArg.text);
        }
      }
      return null;
    }

    if (ts.isCallExpression(node)) {
      const unwrappedCallee = unwrapExpression(node.expression);
      const calleeKind =
        unwrappedCallee.kind === ts.SyntaxKind.ImportKeyword
          ? "dynamicImport"
          : visit(node.expression, scope, varScope);

      if (node.typeArguments) {
        for (const typeArg of node.typeArguments) {
          visit(typeArg, scope, varScope);
        }
      }

      const firstArg = node.arguments[0];
      const unwrappedFirstArg = firstArg ? unwrapExpression(firstArg) : null;
      if (
        unwrappedFirstArg &&
        ts.isStringLiteralLike(unwrappedFirstArg) &&
        isLoaderCallKind(calleeKind)
      ) {
        recordSpecifier(unwrappedFirstArg);
      }

      const visitCallArguments = () => {
        for (const arg of node.arguments) {
          visit(arg, scope, varScope);
        }
      };
      if (ts.isOptionalChain(node)) {
        visitConditionally(scope, visitCallArguments);
      } else {
        visitCallArguments();
      }

      if (calleeKind === "createRequire") {
        return "requireAlias";
      }
      if (
        (calleeKind === "requireAlias" || calleeKind === "dynamicImport") &&
        unwrappedFirstArg &&
        ts.isStringLiteralLike(unwrappedFirstArg) &&
        isNodeModuleSpecifier(unwrappedFirstArg.text)
      ) {
        return "nodeModuleNamespace";
      }
      return null;
    }

    if (ts.isVariableStatement(node) && !hasDeclareModifier(node)) {
      const targetScope = isBlockScopedDeclarationList(node.declarationList) ? scope : varScope;
      evaluateVariableDeclarationList(node.declarationList, scope, varScope, targetScope);
      return null;
    }

    if (ts.isBinaryExpression(node)) {
      const operatorKind = node.operatorToken.kind;

      if (operatorKind === ts.SyntaxKind.EqualsToken) {
        const leftTarget = unwrapExpression(node.left);
        if (ts.isIdentifier(leftTarget)) {
          const assignedKind = visit(node.right, scope, varScope);
          assignIdentifier(leftTarget.text, assignedKind, scope);
          return assignedKind;
        }
        if (ts.isObjectLiteralExpression(leftTarget) || ts.isArrayLiteralExpression(leftTarget)) {
          const assignedKind = visit(node.right, scope, varScope);
          assignDestructuringTarget(leftTarget, assignedKind, scope, varScope);
          return assignedKind;
        }
        visit(node.left, scope, varScope);
        return visit(node.right, scope, varScope);
      }

      if (
        operatorKind === ts.SyntaxKind.QuestionQuestionEqualsToken ||
        operatorKind === ts.SyntaxKind.BarBarEqualsToken
      ) {
        const leftTarget = unwrapExpression(node.left);
        if (ts.isIdentifier(leftTarget)) {
          const currentKind = resolveIdentifierExpressionKind(leftTarget.text, scope);
          const rightKind = visitConditionally(scope, () => visit(node.right, scope, varScope));
          const nextKind = currentKind ?? rightKind;
          assignIdentifier(leftTarget.text, nextKind, scope);
          return nextKind;
        }
        visit(node.left, scope, varScope);
        return visitConditionally(scope, () => visit(node.right, scope, varScope));
      }

      if (operatorKind === ts.SyntaxKind.AmpersandAmpersandEqualsToken) {
        const leftTarget = unwrapExpression(node.left);
        if (ts.isIdentifier(leftTarget)) {
          const rightKind = visitConditionally(scope, () => visit(node.right, scope, varScope));
          assignIdentifier(leftTarget.text, rightKind, scope);
          return rightKind;
        }
        visit(node.left, scope, varScope);
        return visitConditionally(scope, () => visit(node.right, scope, varScope));
      }

      if (isNonLogicalCompoundAssignmentToken(operatorKind)) {
        const leftTarget = unwrapExpression(node.left);
        if (ts.isIdentifier(leftTarget)) {
          visit(node.right, scope, varScope);
          assignIdentifier(leftTarget.text, null, scope);
          return null;
        }
        visit(node.left, scope, varScope);
        visit(node.right, scope, varScope);
        return null;
      }

      if (operatorKind === ts.SyntaxKind.CommaToken) {
        visit(node.left, scope, varScope);
        return visit(node.right, scope, varScope);
      }

      if (
        operatorKind === ts.SyntaxKind.BarBarToken ||
        operatorKind === ts.SyntaxKind.QuestionQuestionToken
      ) {
        const leftKind = visit(node.left, scope, varScope);
        const rightKind = visitConditionally(scope, () => visit(node.right, scope, varScope));
        return leftKind ?? rightKind;
      }

      if (operatorKind === ts.SyntaxKind.AmpersandAmpersandToken) {
        visit(node.left, scope, varScope);
        return visitConditionally(scope, () => visit(node.right, scope, varScope));
      }

      visit(node.left, scope, varScope);
      visit(node.right, scope, varScope);
      return null;
    }

    if (ts.isConditionalExpression(node)) {
      visit(node.condition, scope, varScope);
      const trackedScopes = collectCurrentFunctionScopes(scope);
      const before = snapshotScopes(trackedScopes);
      const whenTrueKind = visit(node.whenTrue, scope, varScope);
      const thenAfter = snapshotScopes(trackedScopes);
      restoreScopes(trackedScopes, before);
      const whenFalseKind = visit(node.whenFalse, scope, varScope);
      const elseAfter = snapshotScopes(trackedScopes);
      mergeTrackedScopes(trackedScopes, before, thenAfter, elseAfter);
      return whenTrueKind ?? whenFalseKind;
    }

    if (ts.isIfStatement(node)) {
      visit(node.expression, scope, varScope);
      const trackedScopes = collectCurrentFunctionScopes(scope);
      const before = snapshotScopes(trackedScopes);
      visit(node.thenStatement, scope, varScope);
      const thenAfter = snapshotScopes(trackedScopes);
      restoreScopes(trackedScopes, before);
      if (node.elseStatement) {
        visit(node.elseStatement, scope, varScope);
      }
      const elseAfter = snapshotScopes(trackedScopes);
      mergeTrackedScopes(trackedScopes, before, thenAfter, elseAfter);
      return null;
    }

    if (isFunctionLikeScopeNode(node)) {
      visitFunctionLike(node, scope, varScope, false);
      return null;
    }

    if (
      ts.isPropertyDeclaration(node) &&
      !hasDeclareModifier(node) &&
      !hasStaticModifier(node) &&
      node.initializer
    ) {
      if (node.modifiers) {
        for (const modifier of node.modifiers) {
          visit(modifier, scope, varScope);
        }
      }
      if (ts.isComputedPropertyName(node.name)) {
        visit(node.name, scope, varScope);
      }
      if (node.type) {
        visit(node.type, scope, varScope);
      }
      registerDeferredEntry(node, "propertyInitializer", scope, varScope);
      visit(node.initializer, scope, varScope);
      return null;
    }

    if (ts.isClassExpression(node) && node.name) {
      const classScope = createScope(scope);
      shadowBinding(classScope, node.name.text);
      ts.forEachChild(node, (child) => {
        visit(child, classScope, varScope);
      });
      return null;
    }

    if (ts.isBlock(node)) {
      const blockScope = createScope(scope);
      shadowDirectNonVariableDeclarations(node.statements, blockScope);
      shadowStatementLexicalBindings(node.statements, blockScope);
      visitStatementList(node.statements, blockScope, varScope);
      return null;
    }

    if (ts.isModuleBlock(node)) {
      const moduleScope = createScope(scope);
      shadowDirectNonVariableDeclarations(node.statements, moduleScope);
      shadowHoistedVarBindings(node, moduleScope);
      shadowStatementLexicalBindings(node.statements, moduleScope);
      visitStatementList(node.statements, moduleScope, moduleScope);
      return null;
    }

    if (ts.isCaseBlock(node)) {
      const caseScope = createScope(scope);
      for (const clause of node.clauses) {
        shadowDirectNonVariableDeclarations(clause.statements, caseScope);
        shadowStatementLexicalBindings(clause.statements, caseScope);
      }
      const trackedScopes = collectCurrentFunctionScopes(caseScope);
      for (const clause of node.clauses) {
        if (ts.isCaseClause(clause)) {
          visitConditionally(caseScope, () => visit(clause.expression, caseScope, varScope));
        }
        const beforeClause = snapshotScopes(trackedScopes);
        visitStatementList(clause.statements, caseScope, varScope);
        const afterClause = snapshotScopes(trackedScopes);
        mergeTrackedScopes(trackedScopes, beforeClause, beforeClause, afterClause);
      }
      return null;
    }

    if (ts.isTryStatement(node)) {
      const trackedScopes = collectCurrentFunctionScopes(scope);
      const beforeTry = snapshotScopes(trackedScopes);
      const tryFrame = {
        everLoaders: trackedScopes.map(() => new Map()),
        scopes: trackedScopes,
      };
      activeTryFrames.push(tryFrame);
      try {
        visit(node.tryBlock, scope, varScope);
      } finally {
        activeTryFrames.pop();
      }
      const afterTry = snapshotScopes(trackedScopes);
      for (let index = 0; index < trackedScopes.length; index += 1) {
        for (const [name, kind] of tryFrame.everLoaders[index]) {
          const existing = afterTry[index].get(name);
          if (!existing || existing === "shadowed") {
            afterTry[index].set(name, kind);
          }
        }
      }
      mergeTrackedScopes(trackedScopes, beforeTry, beforeTry, afterTry);
      if (node.catchClause) {
        const beforeCatch = snapshotScopes(trackedScopes);
        visit(node.catchClause, scope, varScope);
        const afterCatch = snapshotScopes(trackedScopes);
        mergeTrackedScopes(trackedScopes, beforeCatch, beforeCatch, afterCatch);
      }
      if (node.finallyBlock) {
        visit(node.finallyBlock, scope, varScope);
      }
      return null;
    }

    if (ts.isCatchClause(node)) {
      const catchScope = createScope(scope);
      if (node.variableDeclaration) {
        addBindingNames(node.variableDeclaration.name, (name) => shadowBinding(catchScope, name));
        if (node.variableDeclaration.type) {
          visit(node.variableDeclaration.type, catchScope, varScope);
        }
        bindPatternFromExpressionKind(node.variableDeclaration.name, null, catchScope, varScope, catchScope);
      }
      visit(node.block, catchScope, varScope);
      return null;
    }

    if (ts.isWhileStatement(node)) {
      visit(node.expression, scope, varScope);
      visitPossiblyZeroIterationLoop(
        scope,
        () => {
          visit(node.statement, scope, varScope);
        },
        () => {
          visit(node.expression, scope, varScope);
        },
      );
      return null;
    }

    if (ts.isDoStatement(node)) {
      visitPossiblyZeroIterationLoop(scope, () => {
        visit(node.statement, scope, varScope);
        visit(node.expression, scope, varScope);
      });
      return null;
    }

    if (ts.isForStatement(node)) {
      const loopScope = createScope(scope);
      if (node.initializer) {
        if (ts.isVariableDeclarationList(node.initializer)) {
          if (isBlockScopedDeclarationList(node.initializer)) {
            shadowVariableDeclarationList(node.initializer, loopScope);
            evaluateVariableDeclarationList(node.initializer, loopScope, varScope, loopScope);
          } else {
            evaluateVariableDeclarationList(node.initializer, loopScope, varScope, varScope);
          }
        } else {
          visit(node.initializer, loopScope, varScope);
        }
      }
      if (node.condition) {
        visit(node.condition, loopScope, varScope);
      }
      visitPossiblyZeroIterationLoop(
        loopScope,
        () => {
          visit(node.statement, loopScope, varScope);
          if (node.incrementor) {
            visit(node.incrementor, loopScope, varScope);
          }
        },
        node.condition
          ? () => {
              visit(node.condition, loopScope, varScope);
            }
          : null,
      );
      return null;
    }

    if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      const loopScope = createScope(scope);
      if (
        ts.isVariableDeclarationList(node.initializer) &&
        isBlockScopedDeclarationList(node.initializer)
      ) {
        shadowVariableDeclarationList(node.initializer, loopScope);
      }
      visit(node.expression, loopScope, varScope);
      visitPossiblyZeroIterationLoop(loopScope, () => {
        if (ts.isVariableDeclarationList(node.initializer)) {
          const targetScope = isBlockScopedDeclarationList(node.initializer) ? loopScope : varScope;
          evaluateVariableDeclarationList(node.initializer, loopScope, varScope, targetScope);
        } else {
          assignDestructuringTarget(node.initializer, null, loopScope, varScope);
        }
        visit(node.statement, loopScope, varScope);
      });
      return null;
    }

    ts.forEachChild(node, (child) => {
      visit(child, scope, varScope);
    });
    return null;
  }

  function visitFunctionLike(node, outerScope, outerVarScope, isRevisit = false) {
    if (!isRevisit) {
      if ("modifiers" in node && node.modifiers) {
        for (const modifier of node.modifiers) {
          visit(modifier, outerScope, outerVarScope);
        }
      }
      if ("name" in node && node.name && ts.isComputedPropertyName(node.name)) {
        visit(node.name, outerScope, outerVarScope);
      }
      if (isDeferredFunctionLikeNode(node)) {
        registerDeferredEntry(node, "function", outerScope, outerVarScope);
      }
    }

    const paramScope = createScope(outerScope, true);
    if (ts.isFunctionExpression(node) && node.name) {
      shadowBinding(paramScope, node.name.text);
    }

    const parameters = "parameters" in node && Array.isArray(node.parameters) ? node.parameters : [];
    for (const parameter of parameters) {
      addBindingNames(parameter.name, (name) => shadowBinding(paramScope, name));
    }

    if ("typeParameters" in node && node.typeParameters) {
      for (const typeParam of node.typeParameters) {
        visit(typeParam, paramScope, outerVarScope);
      }
    }

    for (const parameter of parameters) {
      if (!isRevisit && "modifiers" in parameter && parameter.modifiers) {
        for (const modifier of parameter.modifiers) {
          visit(modifier, outerScope, outerVarScope);
        }
      }
      if (parameter.type) {
        visit(parameter.type, paramScope, outerVarScope);
      }
      const initKind = parameter.initializer
        ? visitConditionally(paramScope, () => visit(parameter.initializer, paramScope, paramScope))
        : null;
      if (parameter.dotDotDotToken) {
        addBindingNames(parameter.name, (name) => shadowBinding(paramScope, name));
      } else {
        bindPatternFromExpressionKind(parameter.name, initKind, paramScope, paramScope, paramScope);
      }
    }

    if ("type" in node && node.type) {
      visit(node.type, paramScope, outerVarScope);
    }

    if ("body" in node && node.body) {
      const bodyScope = createScope(paramScope);
      if (ts.isBlock(node.body)) {
        shadowDirectNonVariableDeclarations(node.body.statements, bodyScope);
        shadowHoistedVarBindings(node.body, bodyScope);
        shadowStatementLexicalBindings(node.body.statements, bodyScope);
        visitStatementList(node.body.statements, bodyScope, bodyScope);
      } else {
        visit(node.body, bodyScope, bodyScope);
      }
    }
  }

  visitStatementList(sourceFile.statements, rootScope, rootScope);
  flushDeferredFunctions();
  return specifiers;
}

function createScope(parent, isFunctionBoundary = false) {
  return {
    bindings: new Map(),
    isFunctionBoundary,
    loaderVersion: 0,
    parent,
  };
}

function setScopeBinding(scope, name, kind) {
  const prev = scope.bindings.get(name);
  scope.bindings.set(name, kind);
  if (kind !== "shadowed" && prev !== kind) {
    scope.loaderVersion += 1;
    return true;
  }
  return false;
}

function shadowBinding(scope, name) {
  scope.bindings.set(name, "shadowed");
}

function collectScopeChain(scope) {
  const chain = [];
  for (let current = scope; current; current = current.parent) {
    chain.push(current);
  }
  return chain;
}

function hasDeferredEntryChanged(entry) {
  for (let index = 0; index < entry.scopeChain.length; index += 1) {
    if (entry.scopeChain[index].loaderVersion !== entry.recordedVersions[index]) {
      return true;
    }
  }
  return false;
}

function syncDeferredEntryVersions(entry) {
  for (let index = 0; index < entry.scopeChain.length; index += 1) {
    entry.recordedVersions[index] = entry.scopeChain[index].loaderVersion;
  }
}

function findBindingScope(scope, name) {
  for (let current = scope; current; current = current.parent) {
    if (current.bindings.has(name)) {
      return current;
    }
  }
  return null;
}

function isWithinCurrentFunction(scope, targetScope) {
  for (let current = scope; current; current = current.parent) {
    if (current === targetScope) {
      return true;
    }
    if (current.isFunctionBoundary) {
      return false;
    }
  }
  return false;
}

function collectCurrentFunctionScopes(scope) {
  const scopes = [];
  for (let current = scope; current; current = current.parent) {
    scopes.push(current);
    if (current.isFunctionBoundary) {
      break;
    }
  }
  return scopes;
}

function snapshotScopes(scopes) {
  return scopes.map((scope) => new Map(scope.bindings));
}

function restoreScopes(scopes, snapshot) {
  for (let index = 0; index < scopes.length; index += 1) {
    scopes[index].bindings = new Map(snapshot[index]);
  }
}

function mergeScopes(scopes, before, branchA, branchB) {
  let changedLoaderVersion = false;
  for (let index = 0; index < scopes.length; index += 1) {
    const scope = scopes[index];
    const beforeMap = before[index];
    const mapA = branchA[index];
    const mapB = branchB[index];
    const merged = new Map();
    const keys = new Set([...mapA.keys(), ...mapB.keys()]);
    for (const key of keys) {
      const valueA = mapA.get(key);
      const valueB = mapB.get(key);
      const kindA = valueA && valueA !== "shadowed" ? valueA : null;
      const kindB = valueB && valueB !== "shadowed" ? valueB : null;
      const loaderKind = kindA ?? kindB;
      if (loaderKind) {
        merged.set(key, loaderKind);
        if (beforeMap.get(key) !== loaderKind) {
          scope.loaderVersion += 1;
          changedLoaderVersion = true;
        }
      } else if (valueA !== undefined && valueB !== undefined) {
        merged.set(key, "shadowed");
      }
    }
    scope.bindings = merged;
  }
  return changedLoaderVersion;
}

function resolveBindingKind(scope, name) {
  for (let current = scope; current; current = current.parent) {
    const kind = current.bindings.get(name);
    if (kind !== undefined) {
      return kind;
    }
  }
  return "ambient";
}

function resolveIdentifierExpressionKind(name, scope) {
  const kind = resolveBindingKind(scope, name);
  if (kind === "ambient") {
    if (name === "require") return "requireAlias";
    if (name === "module") return "moduleAlias";
    return null;
  }
  return kind === "shadowed" ? null : kind;
}

function propertyKindFor(targetKind, propertyName) {
  if (!targetKind || !propertyName) return null;
  if (targetKind === "moduleAlias" && propertyName === "require") {
    return "requireAlias";
  }
  if (targetKind === "requireAlias" && propertyName === "resolve") {
    return "requireResolveAlias";
  }
  if (targetKind === "nodeModuleNamespace" && propertyName === "createRequire") {
    return "createRequire";
  }
  return null;
}

function isLoaderCallKind(kind) {
  return kind === "dynamicImport" || kind === "requireAlias" || kind === "requireResolveAlias";
}

function isNonLogicalCompoundAssignmentToken(kind) {
  return (
    kind === ts.SyntaxKind.PlusEqualsToken ||
    kind === ts.SyntaxKind.MinusEqualsToken ||
    kind === ts.SyntaxKind.AsteriskEqualsToken ||
    kind === ts.SyntaxKind.AsteriskAsteriskEqualsToken ||
    kind === ts.SyntaxKind.SlashEqualsToken ||
    kind === ts.SyntaxKind.PercentEqualsToken ||
    kind === ts.SyntaxKind.LessThanLessThanEqualsToken ||
    kind === ts.SyntaxKind.GreaterThanGreaterThanEqualsToken ||
    kind === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken ||
    kind === ts.SyntaxKind.AmpersandEqualsToken ||
    kind === ts.SyntaxKind.BarEqualsToken ||
    kind === ts.SyntaxKind.CaretEqualsToken
  );
}

function unwrapExpression(expression) {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isNodeModuleSpecifier(specifier) {
  return specifier === "module" || specifier === "node:module";
}

function collectModuleImports(statements, scope) {
  for (const statement of statements) {
    if (hasDeclareModifier(statement)) continue;

    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (!clause || clause.isTypeOnly) continue;

      const isNodeModule =
        ts.isStringLiteralLike(statement.moduleSpecifier) &&
        isNodeModuleSpecifier(statement.moduleSpecifier.text);

      if (clause.name) {
        if (isNodeModule) {
          setScopeBinding(scope, clause.name.text, "nodeModuleNamespace");
        } else {
          shadowBinding(scope, clause.name.text);
        }
      }

      const bindings = clause.namedBindings;
      if (!bindings) continue;
      if (ts.isNamespaceImport(bindings)) {
        if (isNodeModule) {
          setScopeBinding(scope, bindings.name.text, "nodeModuleNamespace");
        } else {
          shadowBinding(scope, bindings.name.text);
        }
      } else if (ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          const importedName = element.propertyName ? element.propertyName.text : element.name.text;
          if (isNodeModule && importedName === "createRequire") {
            setScopeBinding(scope, element.name.text, "createRequire");
          } else if (isNodeModule && importedName === "default") {
            setScopeBinding(scope, element.name.text, "nodeModuleNamespace");
          } else {
            shadowBinding(scope, element.name.text);
          }
        }
      }
    } else if (ts.isImportEqualsDeclaration(statement) && !statement.isTypeOnly) {
      const isNodeModule =
        ts.isExternalModuleReference(statement.moduleReference) &&
        statement.moduleReference.expression &&
        ts.isStringLiteralLike(statement.moduleReference.expression) &&
        isNodeModuleSpecifier(statement.moduleReference.expression.text);
      if (isNodeModule) {
        setScopeBinding(scope, statement.name.text, "nodeModuleNamespace");
      } else {
        shadowBinding(scope, statement.name.text);
      }
    }
  }
}

function shadowHoistedVarBindings(rootNode, functionScope) {
  function walk(node) {
    if (node !== rootNode && isFunctionLikeScopeNode(node)) {
      return;
    }
    if (ts.isVariableStatement(node)) {
      if (hasDeclareModifier(node)) return;
      if (!isBlockScopedDeclarationList(node.declarationList)) {
        shadowVariableDeclarationList(node.declarationList, functionScope);
      }
      return;
    }
    if (
      (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.initializer) &&
      !isBlockScopedDeclarationList(node.initializer)
    ) {
      shadowVariableDeclarationList(node.initializer, functionScope);
    }
    ts.forEachChild(node, walk);
  }

  ts.forEachChild(rootNode, walk);
}

function shadowDirectNonVariableDeclarations(statements, scope) {
  for (const statement of statements) {
    if (hasDeclareModifier(statement)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      shadowBinding(scope, statement.name.text);
    } else if (ts.isClassDeclaration(statement) && statement.name) {
      shadowBinding(scope, statement.name.text);
    } else if (ts.isEnumDeclaration(statement) && statement.name) {
      shadowBinding(scope, statement.name.text);
    }
  }
}

function shadowStatementLexicalBindings(statements, scope) {
  for (const statement of statements) {
    if (hasDeclareModifier(statement)) continue;
    if (ts.isVariableStatement(statement) && isBlockScopedDeclarationList(statement.declarationList)) {
      shadowVariableDeclarationList(statement.declarationList, scope);
    }
  }
}

function shadowVariableDeclarationList(declarationList, scope) {
  for (const declaration of declarationList.declarations) {
    addBindingNames(declaration.name, (name) => shadowBinding(scope, name));
  }
}

function readBindingElementPropertyName(element) {
  const propertyName = element.propertyName;
  if (!propertyName) {
    return ts.isIdentifier(element.name) ? element.name.text : null;
  }
  return readPropertyNameText(propertyName);
}

function readPropertyNameText(propertyName) {
  if (ts.isIdentifier(propertyName) || ts.isStringLiteralLike(propertyName)) {
    return propertyName.text;
  }
  if (ts.isComputedPropertyName(propertyName)) {
    const expr = unwrapExpression(propertyName.expression);
    if (ts.isStringLiteralLike(expr)) {
      return expr.text;
    }
  }
  return null;
}

function addBindingNames(bindingName, onIdentifier) {
  if (ts.isIdentifier(bindingName)) {
    onIdentifier(bindingName.text);
    return;
  }
  if (ts.isObjectBindingPattern(bindingName) || ts.isArrayBindingPattern(bindingName)) {
    for (const element of bindingName.elements) {
      if (ts.isBindingElement(element)) {
        addBindingNames(element.name, onIdentifier);
      }
    }
  }
}

function isBlockScopedDeclarationList(list) {
  return Boolean(list.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using));
}

function hasDeclareModifier(node) {
  return Boolean(
    ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword),
  );
}

function hasStaticModifier(node) {
  return Boolean(
    ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword),
  );
}

function isDeferredFunctionLikeNode(node) {
  return (
    !hasDeclareModifier(node) &&
    "body" in node &&
    Boolean(node.body) &&
    (ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node))
  );
}

function isFunctionLikeScopeNode(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isClassStaticBlockDeclaration(node)
  );
}

function scriptKindForFilePath(filePath) {
  switch (path.extname(filePath).toLowerCase()) {
    case ".tsx":
      return ts.ScriptKind.TSX;
    case ".jsx":
      return ts.ScriptKind.JSX;
    case ".js":
    case ".mjs":
    case ".cjs":
      return ts.ScriptKind.JS;
    default:
      return ts.ScriptKind.TS;
  }
}
