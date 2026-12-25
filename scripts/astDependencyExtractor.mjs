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
  const rootScope = createScope(null);

  collectModuleImports(sourceFile.statements, rootScope);
  shadowDirectNonVariableDeclarations(sourceFile.statements, rootScope);
  shadowHoistedVarBindings(sourceFile, rootScope);
  shadowStatementLexicalBindings(sourceFile.statements, rootScope);
  classifyDirectStatementVariables(sourceFile.statements, rootScope, rootScope);

  function visit(node, scope, varScope) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
      return;
    }

    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
      return;
    }

    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      specifiers.push(node.moduleReference.expression.text);
      return;
    }

    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      specifiers.push(node.argument.literal.text);
      ts.forEachChild(node, (child) => visit(child, scope, varScope));
      return;
    }

    if (ts.isCallExpression(node)) {
      const firstArg = node.arguments[0];
      if (firstArg && ts.isStringLiteralLike(firstArg) && isModuleLoaderCall(node.expression, scope)) {
        specifiers.push(firstArg.text);
      }
      ts.forEachChild(node, (child) => visit(child, scope, varScope));
      return;
    }

    if (
      ts.isVariableStatement(node) &&
      !hasDeclareModifier(node) &&
      !isBlockScopedDeclarationList(node.declarationList)
    ) {
      classifyVariableDeclarationList(node.declarationList, scope, varScope);
      ts.forEachChild(node, (child) => visit(child, scope, varScope));
      return;
    }

    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      const assignedKind = classifyExpressionKind(node.right, scope);
      if (assignedKind) {
        const ownerScope = findBindingScope(scope, node.left.text);
        if (ownerScope) {
          setBinding(ownerScope, node.left.text, assignedKind);
        }
      }
      ts.forEachChild(node, (child) => visit(child, scope, varScope));
      return;
    }

    if (isFunctionLikeScopeNode(node)) {
      visitFunctionLike(node, scope, varScope);
      return;
    }

    if (ts.isClassExpression(node) && node.name) {
      const classScope = createScope(scope);
      shadowBinding(classScope, node.name.text);
      ts.forEachChild(node, (child) => visit(child, classScope, varScope));
      return;
    }

    if (ts.isBlock(node)) {
      const blockScope = createScope(scope);
      shadowDirectNonVariableDeclarations(node.statements, blockScope);
      shadowStatementLexicalBindings(node.statements, blockScope);
      classifyDirectStatementVariables(node.statements, blockScope, varScope);
      for (const statement of node.statements) {
        visit(statement, blockScope, varScope);
      }
      return;
    }

    if (ts.isModuleBlock(node)) {
      const moduleScope = createScope(scope);
      shadowDirectNonVariableDeclarations(node.statements, moduleScope);
      shadowHoistedVarBindings(node, moduleScope);
      shadowStatementLexicalBindings(node.statements, moduleScope);
      classifyDirectStatementVariables(node.statements, moduleScope, moduleScope);
      for (const statement of node.statements) {
        visit(statement, moduleScope, moduleScope);
      }
      return;
    }

    if (ts.isCaseBlock(node)) {
      const caseScope = createScope(scope);
      for (const clause of node.clauses) {
        shadowDirectNonVariableDeclarations(clause.statements, caseScope);
        shadowStatementLexicalBindings(clause.statements, caseScope);
      }
      for (const clause of node.clauses) {
        classifyDirectStatementVariables(clause.statements, caseScope, varScope);
      }
      for (const clause of node.clauses) {
        visit(clause, caseScope, varScope);
      }
      return;
    }

    if (ts.isCatchClause(node)) {
      const catchScope = createScope(scope);
      if (node.variableDeclaration) {
        addBindingNames(node.variableDeclaration.name, (name) => shadowBinding(catchScope, name));
      }
      ts.forEachChild(node, (child) => visit(child, catchScope, varScope));
      return;
    }

    if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      const loopScope = createScope(scope);
      if (node.initializer && ts.isVariableDeclarationList(node.initializer)) {
        if (isBlockScopedDeclarationList(node.initializer)) {
          shadowVariableDeclarationList(node.initializer, loopScope);
          classifyVariableDeclarationList(node.initializer, loopScope, loopScope);
        } else {
          classifyVariableDeclarationList(node.initializer, loopScope, varScope);
        }
      }
      ts.forEachChild(node, (child) => visit(child, loopScope, varScope));
      return;
    }

    ts.forEachChild(node, (child) => visit(child, scope, varScope));
  }

  function visitFunctionLike(node, outerScope, outerVarScope) {
    if ("modifiers" in node && node.modifiers) {
      for (const modifier of node.modifiers) {
        visit(modifier, outerScope, outerVarScope);
      }
    }
    if ("name" in node && node.name && ts.isComputedPropertyName(node.name)) {
      visit(node.name, outerScope, outerVarScope);
    }

    const paramScope = createScope(outerScope);
    if (ts.isFunctionExpression(node) && node.name) {
      shadowBinding(paramScope, node.name.text);
    }

    const parameters = "parameters" in node && Array.isArray(node.parameters) ? node.parameters : [];
    for (const parameter of parameters) {
      addBindingNames(parameter.name, (name) => shadowBinding(paramScope, name));
    }
    for (const parameter of parameters) {
      if (parameter.initializer) {
        classifyBindingFromInitializer(parameter.name, parameter.initializer, paramScope, paramScope);
      }
    }

    if ("typeParameters" in node && node.typeParameters) {
      for (const typeParam of node.typeParameters) {
        visit(typeParam, paramScope, outerVarScope);
      }
    }
    for (const parameter of parameters) {
      if ("modifiers" in parameter && parameter.modifiers) {
        for (const modifier of parameter.modifiers) {
          visit(modifier, outerScope, outerVarScope);
        }
      }
      visit(parameter.name, paramScope, outerVarScope);
      if (parameter.type) {
        visit(parameter.type, paramScope, outerVarScope);
      }
      if (parameter.initializer) {
        visit(parameter.initializer, paramScope, outerVarScope);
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
        classifyDirectStatementVariables(node.body.statements, bodyScope, bodyScope);
        for (const statement of node.body.statements) {
          visit(statement, bodyScope, bodyScope);
        }
      } else {
        visit(node.body, bodyScope, bodyScope);
      }
    }
  }

  for (const statement of sourceFile.statements) {
    visit(statement, rootScope, rootScope);
  }
  return specifiers;
}

function createScope(parent) {
  return {
    parent,
    bindings: new Map(),
  };
}

function setBinding(scope, name, kind) {
  scope.bindings.set(name, kind);
}

function shadowBinding(scope, name) {
  scope.bindings.set(name, "shadowed");
}

function findBindingScope(scope, name) {
  for (let current = scope; current; current = current.parent) {
    if (current.bindings.has(name)) {
      return current;
    }
  }
  return null;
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

function classifyExpressionKind(rawExpression, scope) {
  const expression = unwrapExpression(rawExpression);

  if (ts.isIdentifier(expression)) {
    const kind = resolveBindingKind(scope, expression.text);
    if (kind === "ambient") {
      if (expression.text === "require") return "requireAlias";
      if (expression.text === "module") return "moduleAlias";
      return null;
    }
    return kind === "shadowed" ? null : kind;
  }

  const propertyAccess = readStaticPropertyAccess(expression);
  if (propertyAccess) {
    const targetKind = classifyExpressionKind(propertyAccess.target, scope);
    return propertyKindFor(targetKind, propertyAccess.propertyName);
  }

  if (ts.isCallExpression(expression)) {
    const calleeKind = classifyExpressionKind(expression.expression, scope);
    if (calleeKind === "createRequire") {
      return "requireAlias";
    }
    if (calleeKind === "requireAlias") {
      const firstArg = expression.arguments[0];
      if (firstArg && ts.isStringLiteralLike(firstArg) && isNodeModuleSpecifier(firstArg.text)) {
        return "nodeModuleNamespace";
      }
    }
    return null;
  }

  return null;
}

function isModuleLoaderCall(rawExpression, scope) {
  const expression = unwrapExpression(rawExpression);
  if (expression.kind === ts.SyntaxKind.ImportKeyword) {
    return true;
  }
  const kind = classifyExpressionKind(expression, scope);
  return kind === "requireAlias" || kind === "requireResolveAlias";
}

function readStaticPropertyAccess(rawExpression) {
  const expression = unwrapExpression(rawExpression);
  if (ts.isPropertyAccessExpression(expression)) {
    return {
      propertyName: expression.name.text,
      target: unwrapExpression(expression.expression),
    };
  }
  if (
    ts.isElementAccessExpression(expression) &&
    expression.argumentExpression &&
    ts.isStringLiteralLike(expression.argumentExpression)
  ) {
    return {
      propertyName: expression.argumentExpression.text,
      target: unwrapExpression(expression.expression),
    };
  }
  return null;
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
          setBinding(scope, clause.name.text, "nodeModuleNamespace");
        } else {
          shadowBinding(scope, clause.name.text);
        }
      }

      const bindings = clause.namedBindings;
      if (!bindings) continue;
      if (ts.isNamespaceImport(bindings)) {
        if (isNodeModule) {
          setBinding(scope, bindings.name.text, "nodeModuleNamespace");
        } else {
          shadowBinding(scope, bindings.name.text);
        }
      } else if (ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          const importedName = element.propertyName ? element.propertyName.text : element.name.text;
          if (isNodeModule && importedName === "createRequire") {
            setBinding(scope, element.name.text, "createRequire");
          } else if (isNodeModule && importedName === "default") {
            setBinding(scope, element.name.text, "nodeModuleNamespace");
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
        setBinding(scope, statement.name.text, "nodeModuleNamespace");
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

function classifyDirectStatementVariables(statements, scope, varScope) {
  for (const statement of statements) {
    if (hasDeclareModifier(statement)) continue;
    if (!ts.isVariableStatement(statement)) continue;
    const targetScope = isBlockScopedDeclarationList(statement.declarationList) ? scope : varScope;
    classifyVariableDeclarationList(statement.declarationList, scope, targetScope);
  }
}

function classifyVariableDeclarationList(declarationList, evalScope, targetScope) {
  for (const declaration of declarationList.declarations) {
    if (!declaration.initializer) continue;
    classifyBindingFromInitializer(declaration.name, declaration.initializer, evalScope, targetScope);
  }
}

function classifyBindingFromInitializer(bindingName, initializer, evalScope, targetScope) {
  const initializerKind = classifyExpressionKind(initializer, evalScope);
  bindPatternFromExpressionKind(bindingName, initializerKind, evalScope, targetScope);
}

function bindPatternFromExpressionKind(bindingName, expressionKind, evalScope, targetScope) {
  if (ts.isIdentifier(bindingName)) {
    if (expressionKind) {
      setBinding(targetScope, bindingName.text, expressionKind);
    }
    return;
  }

  if (ts.isObjectBindingPattern(bindingName)) {
    for (const element of bindingName.elements) {
      if (!ts.isBindingElement(element) || element.dotDotDotToken) continue;
      const propertyName = readBindingElementPropertyName(element);
      const memberKind =
        propertyKindFor(expressionKind, propertyName) ??
        (element.initializer ? classifyExpressionKind(element.initializer, evalScope) : null);
      bindPatternFromExpressionKind(element.name, memberKind, evalScope, targetScope);
    }
    return;
  }

  if (ts.isArrayBindingPattern(bindingName)) {
    for (const element of bindingName.elements) {
      if (!ts.isBindingElement(element) || element.dotDotDotToken) continue;
      const fallbackKind = element.initializer ? classifyExpressionKind(element.initializer, evalScope) : null;
      bindPatternFromExpressionKind(element.name, fallbackKind, evalScope, targetScope);
    }
  }
}

function readBindingElementPropertyName(element) {
  const propertyName = element.propertyName;
  if (!propertyName) {
    return ts.isIdentifier(element.name) ? element.name.text : null;
  }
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
