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
  collectHoistedVarBindings(sourceFile, rootScope);
  collectStatementLexicalBindings(sourceFile.statements, rootScope);

  function visit(node, scope) {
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
      ts.forEachChild(node, (child) => visit(child, scope));
      return;
    }

    if (ts.isCallExpression(node)) {
      const firstArg = node.arguments[0];
      if (firstArg && ts.isStringLiteralLike(firstArg) && isModuleLoaderCall(node.expression, scope)) {
        specifiers.push(firstArg.text);
      }
      ts.forEachChild(node, (child) => visit(child, scope));
      return;
    }

    if (isFunctionLikeScopeNode(node)) {
      const fnScope = createScope(scope);
      if (ts.isFunctionExpression(node) && node.name) {
        shadowBinding(fnScope, node.name.text);
      }
      if ("parameters" in node && Array.isArray(node.parameters)) {
        for (const parameter of node.parameters) {
          addBindingNames(parameter.name, (name) => shadowBinding(fnScope, name));
        }
      }
      if ("body" in node && node.body) {
        if (ts.isBlock(node.body)) {
          collectDirectNonVariableDeclarations(node.body.statements, fnScope);
        }
        collectHoistedVarBindings(node.body, fnScope);
        if (ts.isBlock(node.body)) {
          collectStatementLexicalBindings(node.body.statements, fnScope);
        }
      }
      ts.forEachChild(node, (child) => {
        if (child === node.name && ts.isFunctionDeclaration(node)) {
          return;
        }
        visit(child, fnScope);
      });
      return;
    }

    if (ts.isClassExpression(node) && node.name) {
      const classScope = createScope(scope);
      shadowBinding(classScope, node.name.text);
      ts.forEachChild(node, (child) => visit(child, classScope));
      return;
    }

    if (ts.isBlock(node)) {
      const blockScope = createScope(scope);
      collectStatementLexicalBindings(node.statements, blockScope);
      ts.forEachChild(node, (child) => visit(child, blockScope));
      return;
    }

    if (ts.isModuleBlock(node)) {
      const moduleScope = createScope(scope);
      collectHoistedVarBindings(node, moduleScope);
      collectStatementLexicalBindings(node.statements, moduleScope);
      ts.forEachChild(node, (child) => visit(child, moduleScope));
      return;
    }

    if (ts.isCaseBlock(node)) {
      const caseScope = createScope(scope);
      for (const clause of node.clauses) {
        collectStatementLexicalBindings(clause.statements, caseScope);
      }
      ts.forEachChild(node, (child) => visit(child, caseScope));
      return;
    }

    if (ts.isCatchClause(node)) {
      const catchScope = createScope(scope);
      if (node.variableDeclaration) {
        addBindingNames(node.variableDeclaration.name, (name) => shadowBinding(catchScope, name));
      }
      ts.forEachChild(node, (child) => visit(child, catchScope));
      return;
    }

    if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      const loopScope = createScope(scope);
      if (
        node.initializer &&
        ts.isVariableDeclarationList(node.initializer) &&
        isBlockScopedDeclarationList(node.initializer)
      ) {
        collectVariableDeclarationListBindings(node.initializer, loopScope);
      }
      ts.forEachChild(node, (child) => visit(child, loopScope));
      return;
    }

    ts.forEachChild(node, (child) => visit(child, scope));
  }

  ts.forEachChild(sourceFile, (child) => visit(child, rootScope));
  return specifiers;
}

function createScope(parent) {
  return {
    parent,
    shadowed: new Set(),
    createRequireFns: new Set(),
    nodeModuleNamespaces: new Set(),
    requireAliases: new Set(),
  };
}

function shadowBinding(scope, name) {
  scope.shadowed.add(name);
  scope.createRequireFns.delete(name);
  scope.nodeModuleNamespaces.delete(name);
  scope.requireAliases.delete(name);
}

function resolveBindingKind(scope, name) {
  for (let current = scope; current; current = current.parent) {
    if (current.requireAliases.has(name)) return "requireAlias";
    if (current.createRequireFns.has(name)) return "createRequire";
    if (current.nodeModuleNamespaces.has(name)) return "nodeModuleNamespace";
    if (current.shadowed.has(name)) return "shadowed";
  }
  return "ambient";
}

function isUnshadowedAmbientOrRequire(scope, name) {
  const kind = resolveBindingKind(scope, name);
  if (name === "require") {
    return kind === "ambient" || kind === "requireAlias";
  }
  return kind === "ambient";
}

function isKnownRequireIdentifier(scope, name) {
  const kind = resolveBindingKind(scope, name);
  if (kind === "requireAlias") return true;
  return name === "require" && kind === "ambient";
}

function isModuleLoaderCall(rawExpression, scope) {
  const expression = unwrapExpression(rawExpression);

  if (expression.kind === ts.SyntaxKind.ImportKeyword) {
    return true;
  }

  if (ts.isIdentifier(expression)) {
    return isKnownRequireIdentifier(scope, expression.text);
  }

  const propertyAccess = readStaticPropertyAccess(expression);
  if (!propertyAccess) {
    return false;
  }

  const { target, propertyName } = propertyAccess;

  // require.resolve("...") or <requireAlias>.resolve("...")
  if (propertyName === "resolve" && ts.isIdentifier(target)) {
    return isKnownRequireIdentifier(scope, target.text);
  }

  // module.require("...")
  if (propertyName === "require" && ts.isIdentifier(target) && target.text === "module") {
    return isUnshadowedAmbientOrRequire(scope, "module");
  }

  // module.require.resolve("...")
  if (propertyName === "resolve") {
    const innerAccess = readStaticPropertyAccess(target);
    if (
      innerAccess &&
      innerAccess.propertyName === "require" &&
      ts.isIdentifier(innerAccess.target) &&
      innerAccess.target.text === "module"
    ) {
      return isUnshadowedAmbientOrRequire(scope, "module");
    }
  }

  return false;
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
          scope.nodeModuleNamespaces.add(clause.name.text);
        } else {
          shadowBinding(scope, clause.name.text);
        }
      }

      const bindings = clause.namedBindings;
      if (!bindings) continue;
      if (ts.isNamespaceImport(bindings)) {
        if (isNodeModule) {
          scope.nodeModuleNamespaces.add(bindings.name.text);
        } else {
          shadowBinding(scope, bindings.name.text);
        }
      } else if (ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          const importedName = element.propertyName ? element.propertyName.text : element.name.text;
          if (isNodeModule && importedName === "createRequire") {
            scope.createRequireFns.add(element.name.text);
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
        scope.nodeModuleNamespaces.add(statement.name.text);
      } else {
        shadowBinding(scope, statement.name.text);
      }
    }
  }
}

function collectHoistedVarBindings(rootNode, functionScope) {
  function walk(node) {
    if (node !== rootNode && isFunctionLikeScopeNode(node)) {
      return;
    }
    if (ts.isVariableStatement(node)) {
      if (hasDeclareModifier(node)) return;
      if (!isBlockScopedDeclarationList(node.declarationList)) {
        collectVariableDeclarationListBindings(node.declarationList, functionScope);
      }
      return;
    }
    if (
      (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.initializer) &&
      !isBlockScopedDeclarationList(node.initializer)
    ) {
      collectVariableDeclarationListBindings(node.initializer, functionScope);
    }
    ts.forEachChild(node, walk);
  }

  ts.forEachChild(rootNode, walk);
}

function collectDirectNonVariableDeclarations(statements, scope) {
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

function collectStatementLexicalBindings(statements, scope) {
  collectDirectNonVariableDeclarations(statements, scope);

  for (const statement of statements) {
    if (hasDeclareModifier(statement)) continue;

    if (ts.isVariableStatement(statement)) {
      if (isBlockScopedDeclarationList(statement.declarationList)) {
        collectVariableDeclarationListBindings(statement.declarationList, scope);
      }
    }
  }
}

function collectVariableDeclarationListBindings(declarationList, scope) {
  for (const declaration of declarationList.declarations) {
    if (
      ts.isIdentifier(declaration.name) &&
      declaration.initializer &&
      isCreateRequireCall(declaration.initializer, scope)
    ) {
      scope.requireAliases.add(declaration.name.text);
      scope.shadowed.delete(declaration.name.text);
      continue;
    }

    addBindingNames(declaration.name, (name) => shadowBinding(scope, name));
  }
}

function isCreateRequireCall(rawInitializer, scope) {
  const initializer = unwrapExpression(rawInitializer);
  if (!ts.isCallExpression(initializer)) return false;

  const callee = unwrapExpression(initializer.expression);
  if (ts.isIdentifier(callee)) {
    return resolveBindingKind(scope, callee.text) === "createRequire";
  }

  const propertyAccess = readStaticPropertyAccess(callee);
  if (propertyAccess && propertyAccess.propertyName === "createRequire" && ts.isIdentifier(propertyAccess.target)) {
    return resolveBindingKind(scope, propertyAccess.target.text) === "nodeModuleNamespace";
  }

  return false;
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
