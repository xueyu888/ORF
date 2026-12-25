import path from "node:path";
import ts from "typescript";

/**
 * Pure-static TypeScript/JavaScript AST module-specifier extractor.
 *
 * Used by `check-module-boundaries.mjs` and `check-feedback-module-boundaries.mjs`
 * to extract statically analyzable module specifiers in exact source order.
 *
 * Exported API:
 *   extractModuleSpecifiers(source, filePath = "file.ts") -> string[]
 *
 * Explicitly IN SCOPE:
 * 1. Static ESM & TypeScript module declarations and type imports (always
 *    extracted regardless of shadowing or `declare` modifiers):
 *    - `import ... from "spec"`, `import "spec"`, `import type ... from "spec"`
 *    - `export ... from "spec"`, `export type ... from "spec"`
 *    - `import x = require("spec")`, `import type x = require("spec")`
 *    - `import("spec").Foo` and `typeof import("spec")` (`ImportTypeNode` with
 *      string literal argument, including inside `declare`, type aliases,
 *      interfaces, class fields, `this: import("spec").T`, ambient namespaces,
 *      and nested type arguments such as `import("a").Box<import("b").T>`).
 * 2. Dynamic `import("spec")` calls whose first argument (unwrapping parens and
 *    TS assertions `as`, `satisfies`, `!`, `<T>`) is a static string literal or
 *    no-substitution template literal.
 * 3. Direct CJS & `node:module` loader calls + immutable lexical aliases
 *    (`import`, `import = require`, and `const` ONLY):
 *    - Default root globals `require` (`REQUIRE`) and `module` (`MODULE_OBJ`),
 *      unless shadowed in lexical/function/block/switch/catch/loop/var scope.
 *    - `require("spec")`, `require.resolve("spec")`, `module.require("spec")`,
 *      `module.require.resolve("spec")`, `createRequire(...)("spec")`, and
 *      `createRequire(...).resolve("spec")`, including optional chaining (`?.`),
 *      static bracket access (`["resolve"]` / `` [`resolve`] ``), and unwrapped
 *      parens / TS assertions on both callees and first string arguments.
 *    - `node:module` / `module` namespace, `Module`, ESM `default`, and
 *      `createRequire` imports (`import`, `import = require`), plus immutable
 *      `const` aliases from `require("node:module")`, `module.require("node:module")`,
 *      `createRequire(...)("node:module")`, and awaited `import("node:module")`
 *      (including immutable `const` pending-import promises unwrapped via `await`
 *      and top-level `await` in `.mjs`/`.mts`, while unawaited promises and
 *      CJS `.default` yield no capability).
 *    - Immutable `const` identifier aliases and `const` object destructuring
 *      (including nested object destructuring) from a known capability source;
 *      destructuring defaults never synthesize capabilities from fallback values.
 *    - Exact lexical scoping: type-only/`declare`/non-instantiated namespace
 *      constructs never shadow runtime bindings; dotted namespaces and same-file
 *      merged namespaces share exported runtime declarations without leaking
 *      private block bindings; TS leading `this` pseudo-parameter never binds
 *      a value; parameter defaults respect parameter TDZ and evaluate outside
 *      body `var` hoisting; named function/class expressions shadow only inside
 *      themselves; block/switch/catch/for lexical scopes do not leak; `const`
 *      TDZ prevents premature resolution while closures and hoisted functions
 *      see later `const` aliases in their enclosing scopes.
 *
 * Explicitly OUT OF SCOPE:
 * - Mutable `let`/`var` aliasing or reassignment tracking (`let`/`var` shadows only).
 * - Control-flow, branch, loop, or `try`/`catch`/`finally` symbolic execution.
 * - Mutable objects, arrays, spreads, rest destructuring, prototype chains
 *   (`__proto__`), getters, `Object.assign`, or computed runtime keys.
 * - Cross-function parameter or return-value propagation.
 */

const CAP = Object.freeze({
  NONE: 0,
  REQUIRE: 1,
  REQUIRE_RESOLVE: 2,
  MODULE_OBJ: 3,
  NODE_MODULE_ESM_NS: 4,
  NODE_MODULE_CJS_NS: 5,
  NODE_MODULE_PROMISE: 6,
  CREATE_REQUIRE: 7,
});

const NODE_MODULE_SPECIFIERS = new Set(["module", "node:module"]);

/**
 * Extract statically recognizable module specifiers in exact source order.
 *
 * @param {string} source
 * @param {string} [filePath="file.ts"]
 * @returns {string[]}
 */
export function extractModuleSpecifiers(source, filePath = "file.ts") {
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    createSourceFileOptionsForFilePath(filePath),
    false,
    scriptKindForFilePath(filePath),
  );

  const entries = [];
  const seenSpecifierNodes = new Set();
  const deferred = [];
  let lastPos = -1;
  let needsSort = false;

  function recordSpecifier(literalNode) {
    if (!literalNode || seenSpecifierNodes.has(literalNode)) return;
    seenSpecifierNodes.add(literalNode);
    const pos = literalNode.pos;
    if (pos < lastPos) needsSort = true;
    else lastPos = pos;
    entries.push({ pos, text: literalNode.text });
  }

  function visitAmbientNode(node) {
    if (!node) return;
    const staticLiteral = getStaticModuleDeclarationLiteral(node);
    if (staticLiteral) {
      recordSpecifier(staticLiteral);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      recordSpecifier(node.argument.literal);
    }
    ts.forEachChild(node, visitAmbientNode);
  }

  function visitAmbientList(nodes) {
    if (!nodes) return;
    for (const node of nodes) visitAmbientNode(node);
  }

  function visitStatementList(statements, scope, namespaceExportScope = null) {
    predeclareStatementList(statements, scope, namespaceExportScope);
    for (const statement of statements) {
      if (namespaceExportScope && !hasDeclareModifier(statement) && hasExportModifier(statement)) {
        if (ts.isVariableStatement(statement)) {
          visitVariableDeclarationList(
            statement.declarationList,
            scope,
            isConstDeclarationList(statement.declarationList),
            namespaceExportScope,
          );
          continue;
        }
        if (ts.isModuleDeclaration(statement)) {
          visitModuleDeclaration(statement, scope, namespaceExportScope);
          continue;
        }
      }
      visit(statement, scope);
    }
  }

  function visitVarScope(containerNode, statements, outerScope) {
    const varScope = createScope(outerScope);
    collectHoistedVarBindings(containerNode, varScope);
    visitStatementList(statements, varScope);
  }

  function visitVariableDeclarationList(
    declarationList,
    evalScope,
    allowConstCapabilities,
    bindScope = evalScope,
  ) {
    for (const declaration of declarationList.declarations) {
      if (declaration.type) visitAmbientNode(declaration.type);
      const initCap = declaration.initializer ? visit(declaration.initializer, evalScope) : CAP.NONE;
      visitBindingPattern(
        declaration.name,
        allowConstCapabilities ? initCap : CAP.NONE,
        evalScope,
        allowConstCapabilities,
        bindScope,
      );
    }
  }

  function visitBindingPattern(pattern, sourceCap, evalScope, bindCapabilities, bindScope = evalScope) {
    if (ts.isIdentifier(pattern)) {
      if (bindCapabilities) bindScope.bindings.set(pattern.text, sourceCap);
      return;
    }
    if (ts.isObjectBindingPattern(pattern)) {
      for (const element of pattern.elements) {
        if (element.propertyName && ts.isComputedPropertyName(element.propertyName)) {
          visit(element.propertyName.expression, evalScope);
        }
        let propCap = CAP.NONE;
        if (bindCapabilities && !element.dotDotDotToken) {
          const propName = getBindingElementPropertyName(element);
          if (propName !== null) propCap = getPropertyCapability(sourceCap, propName);
        }
        if (element.initializer) visit(element.initializer, evalScope);
        visitBindingPattern(element.name, propCap, evalScope, bindCapabilities, bindScope);
      }
      return;
    }
    if (ts.isArrayBindingPattern(pattern)) {
      for (const element of pattern.elements) {
        if (ts.isOmittedExpression(element)) continue;
        if (element.initializer) visit(element.initializer, evalScope);
        visitBindingPattern(element.name, CAP.NONE, evalScope, bindCapabilities, bindScope);
      }
    }
  }

  function visitModuleDeclaration(node, lexicalScope, namespaceContainer = lexicalScope) {
    if (!node.body) return;
    if (!ts.isIdentifier(node.name)) {
      if (ts.isModuleDeclaration(node.body)) visitModuleDeclaration(node.body, lexicalScope, namespaceContainer);
      else if (ts.isModuleBlock(node.body)) visitVarScope(node.body, node.body.statements, lexicalScope);
      return;
    }

    const nsTable = getOrCreateNamespaceTable(namespaceContainer, node.name.text);
    const nsExportScope = createScope(lexicalScope, nsTable.bindings, nsTable.namespaces);

    if (ts.isModuleDeclaration(node.body)) {
      visitModuleDeclaration(node.body, nsExportScope, nsTable);
    } else if (ts.isModuleBlock(node.body)) {
      const blockScope = createScope(nsExportScope);
      collectHoistedVarBindings(node.body, blockScope);
      visitStatementList(node.body.statements, blockScope, nsExportScope);
    }
  }

  function visitSwitchStatement(node, scope) {
    visit(node.expression, scope);
    const caseScope = createScope(scope);
    for (const clause of node.caseBlock.clauses) predeclareStatementList(clause.statements, caseScope);
    for (const clause of node.caseBlock.clauses) {
      if (ts.isCaseClause(clause)) visit(clause.expression, caseScope);
      for (const statement of clause.statements) visit(statement, caseScope);
    }
  }

  function visitCatchClause(node, scope) {
    const catchScope = createScope(scope);
    if (node.variableDeclaration) {
      collectBindingNames(node.variableDeclaration.name, (name) => catchScope.bindings.set(name, CAP.NONE));
      if (node.variableDeclaration.type) visitAmbientNode(node.variableDeclaration.type);
      visitBindingPattern(node.variableDeclaration.name, CAP.NONE, catchScope, false);
    }
    visitStatementList(node.block.statements, createScope(catchScope));
  }

  function visitForLoop(node, scope) {
    const isStandardFor = ts.isForStatement(node);
    let loopScope = scope;
    if (node.initializer) {
      if (ts.isVariableDeclarationList(node.initializer)) {
        if (isBlockScopedDeclarationList(node.initializer)) {
          loopScope = createScope(scope);
          shadowDeclarationListNames(node.initializer, loopScope);
        }
        visitVariableDeclarationList(
          node.initializer,
          loopScope,
          isStandardFor && isConstDeclarationList(node.initializer),
        );
      } else {
        visit(node.initializer, scope);
      }
    }
    if (isStandardFor) {
      if (node.condition) visit(node.condition, loopScope);
      if (node.incrementor) visit(node.incrementor, loopScope);
    } else {
      visit(node.expression, loopScope);
    }
    visit(node.statement, loopScope);
  }

  function visitClassLike(node, outerScope) {
    visitDecorators(node.modifiers, outerScope);
    let classScope = outerScope;
    if (ts.isClassExpression(node) && node.name) {
      classScope = createScope(outerScope);
      classScope.bindings.set(node.name.text, CAP.NONE);
    }

    visitAmbientList(node.typeParameters);
    for (const clause of node.heritageClauses ?? []) {
      if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
        for (const heritageType of clause.types) {
          visit(heritageType.expression, classScope);
          visitAmbientList(heritageType.typeArguments);
        }
      } else {
        visitAmbientNode(clause);
      }
    }

    for (const member of node.members) {
      if (hasDeclareModifier(member)) {
        visitAmbientNode(member);
      } else if (ts.isClassStaticBlockDeclaration(member)) {
        visitVarScope(member.body, member.body.statements, classScope);
      } else if (isFunctionLikeScopeNode(member)) {
        visitFunctionLike(member, classScope);
      } else if (ts.isPropertyDeclaration(member)) {
        visitDecorators(member.modifiers, classScope);
        if (ts.isComputedPropertyName(member.name)) visit(member.name.expression, classScope);
        if (member.type) visitAmbientNode(member.type);
        if (member.initializer) {
          if (hasModifier(member, ts.SyntaxKind.StaticKeyword)) visit(member.initializer, classScope);
          else deferred.push({ kind: "expression", node: member.initializer, scope: classScope });
        }
      } else {
        visitAmbientNode(member);
      }
    }
  }

  function visitFunctionLike(node, outerScope) {
    visitDecorators(node.modifiers, outerScope);
    if ("name" in node && node.name && ts.isComputedPropertyName(node.name)) {
      visit(node.name.expression, outerScope);
    }
    if ("typeParameters" in node) visitAmbientList(node.typeParameters);
    if ("parameters" in node && Array.isArray(node.parameters)) {
      for (const param of node.parameters) {
        visitDecorators(param.modifiers, outerScope);
        if (param.type) visitAmbientNode(param.type);
      }
    }
    if ("type" in node && node.type) visitAmbientNode(node.type);
    if ("body" in node && node.body) deferred.push({ kind: "function", node, scope: outerScope });
  }

  function visitDeferredFunctionBody(node, outerScope) {
    let fnScope = outerScope;
    if (
      (ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      (ts.isFunctionExpression(node) || !outerScope.bindings.has(node.name.text))
    ) {
      fnScope = createScope(outerScope);
      fnScope.bindings.set(node.name.text, CAP.NONE);
    }

    const paramScope = createScope(fnScope);
    const parameters = "parameters" in node && Array.isArray(node.parameters) ? node.parameters : [];
    for (let i = 0; i < parameters.length; i += 1) {
      if (isTypeScriptThisParameter(parameters[i], i)) continue;
      collectBindingNames(parameters[i].name, (name) => paramScope.bindings.set(name, CAP.NONE));
    }
    for (let i = 0; i < parameters.length; i += 1) {
      const param = parameters[i];
      if (isTypeScriptThisParameter(param, i)) continue;
      visitBindingPattern(param.name, CAP.NONE, paramScope, false);
      if (param.initializer) visit(param.initializer, paramScope);
    }

    if (!node.body) return;
    if (ts.isBlock(node.body)) visitVarScope(node.body, node.body.statements, paramScope);
    else visit(node.body, paramScope);
  }

  function visitDecorators(modifiers, scope) {
    if (!modifiers) return;
    for (const modifier of modifiers) {
      if (ts.isDecorator(modifier)) visit(modifier.expression, scope);
    }
  }

  function visitCallExpression(node, scope) {
    const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
    const calleeCap = isDynamicImport ? CAP.NONE : visit(node.expression, scope);
    visitAmbientList(node.typeArguments);

    const firstArg = getStaticStringLiteral(node.arguments[0]);
    if (firstArg && (isDynamicImport || calleeCap === CAP.REQUIRE || calleeCap === CAP.REQUIRE_RESOLVE)) {
      recordSpecifier(firstArg);
    }
    for (const arg of node.arguments) visit(arg, scope);

    if (calleeCap === CAP.CREATE_REQUIRE) return CAP.REQUIRE;
    if (firstArg && NODE_MODULE_SPECIFIERS.has(firstArg.text)) {
      if (isDynamicImport) return CAP.NODE_MODULE_PROMISE;
      if (calleeCap === CAP.REQUIRE) return CAP.NODE_MODULE_CJS_NS;
    }
    return CAP.NONE;
  }

  function visit(node, scope) {
    if (!node) return CAP.NONE;
    if (hasDeclareModifier(node)) {
      visitAmbientNode(node);
      return CAP.NONE;
    }

    switch (node.kind) {
      case ts.SyntaxKind.TypeAliasDeclaration:
      case ts.SyntaxKind.InterfaceDeclaration:
      case ts.SyntaxKind.ImportType:
        visitAmbientNode(node);
        return CAP.NONE;
      case ts.SyntaxKind.ImportDeclaration:
      case ts.SyntaxKind.ExportDeclaration:
      case ts.SyntaxKind.ImportEqualsDeclaration:
        recordSpecifier(getStaticModuleDeclarationLiteral(node));
        return CAP.NONE;

      case ts.SyntaxKind.Identifier:
        return lookupCapability(scope, node.text);
      case ts.SyntaxKind.ParenthesizedExpression:
      case ts.SyntaxKind.NonNullExpression:
        return visit(node.expression, scope);
      case ts.SyntaxKind.AsExpression:
      case ts.SyntaxKind.SatisfiesExpression: {
        const cap = visit(node.expression, scope);
        visitAmbientNode(node.type);
        return cap;
      }
      case ts.SyntaxKind.TypeAssertionExpression:
        visitAmbientNode(node.type);
        return visit(node.expression, scope);
      case ts.SyntaxKind.AwaitExpression: {
        const awaitedCap = visit(node.expression, scope);
        return awaitedCap === CAP.NODE_MODULE_PROMISE ? CAP.NODE_MODULE_ESM_NS : CAP.NONE;
      }
      case ts.SyntaxKind.PropertyAccessExpression: {
        const baseCap = visit(node.expression, scope);
        return ts.isIdentifier(node.name) ? getPropertyCapability(baseCap, node.name.text) : CAP.NONE;
      }
      case ts.SyntaxKind.ElementAccessExpression: {
        const baseCap = visit(node.expression, scope);
        visit(node.argumentExpression, scope);
        const keyLiteral = getStaticStringLiteral(node.argumentExpression);
        return keyLiteral ? getPropertyCapability(baseCap, keyLiteral.text) : CAP.NONE;
      }
      case ts.SyntaxKind.CallExpression:
        return visitCallExpression(node, scope);

      case ts.SyntaxKind.VariableStatement:
        visitVariableDeclarationList(node.declarationList, scope, isConstDeclarationList(node.declarationList));
        return CAP.NONE;
      case ts.SyntaxKind.Block:
        visitStatementList(node.statements, createScope(scope));
        return CAP.NONE;
      case ts.SyntaxKind.SwitchStatement:
        visitSwitchStatement(node, scope);
        return CAP.NONE;
      case ts.SyntaxKind.CatchClause:
        visitCatchClause(node, scope);
        return CAP.NONE;
      case ts.SyntaxKind.ForStatement:
      case ts.SyntaxKind.ForInStatement:
      case ts.SyntaxKind.ForOfStatement:
        visitForLoop(node, scope);
        return CAP.NONE;
      case ts.SyntaxKind.ModuleDeclaration:
        visitModuleDeclaration(node, scope);
        return CAP.NONE;
      case ts.SyntaxKind.ClassDeclaration:
      case ts.SyntaxKind.ClassExpression:
        visitClassLike(node, scope);
        return CAP.NONE;
      case ts.SyntaxKind.ClassStaticBlockDeclaration:
        visitVarScope(node.body, node.body.statements, scope);
        return CAP.NONE;
      case ts.SyntaxKind.FunctionDeclaration:
      case ts.SyntaxKind.FunctionExpression:
      case ts.SyntaxKind.ArrowFunction:
      case ts.SyntaxKind.MethodDeclaration:
      case ts.SyntaxKind.Constructor:
      case ts.SyntaxKind.GetAccessor:
      case ts.SyntaxKind.SetAccessor:
        visitFunctionLike(node, scope);
        return CAP.NONE;

      default:
        ts.forEachChild(node, (child) => {
          visit(child, scope);
        });
        return CAP.NONE;
    }
  }

  const globalScope = createScope(null);
  globalScope.bindings.set("require", CAP.REQUIRE);
  globalScope.bindings.set("module", CAP.MODULE_OBJ);
  visitVarScope(sourceFile, sourceFile.statements, globalScope);

  for (let i = 0; i < deferred.length; i += 1) {
    const task = deferred[i];
    if (task.kind === "function") visitDeferredFunctionBody(task.node, task.scope);
    else visit(task.node, task.scope);
  }

  if (needsSort) entries.sort((a, b) => a.pos - b.pos);
  return entries.map((entry) => entry.text);
}

function createScope(parent, bindings = new Map(), namespaces = null) {
  return { parent, bindings, namespaces };
}

function getOrCreateNamespaceTable(container, name) {
  if (!container.namespaces) container.namespaces = new Map();
  let table = container.namespaces.get(name);
  if (!table) {
    table = { bindings: new Map(), namespaces: new Map() };
    container.namespaces.set(name, table);
  }
  return table;
}

function lookupCapability(scope, name) {
  for (let current = scope; current !== null; current = current.parent) {
    if (current.bindings.has(name)) return current.bindings.get(name);
  }
  return CAP.NONE;
}

function getPropertyCapability(baseCap, propName) {
  if (baseCap === CAP.MODULE_OBJ && propName === "require") return CAP.REQUIRE;
  if (baseCap === CAP.REQUIRE && propName === "resolve") return CAP.REQUIRE_RESOLVE;
  if (baseCap === CAP.NODE_MODULE_ESM_NS) {
    if (propName === "createRequire") return CAP.CREATE_REQUIRE;
    if (propName === "Module" || propName === "default") return CAP.NODE_MODULE_CJS_NS;
    return CAP.NONE;
  }
  if (baseCap === CAP.NODE_MODULE_CJS_NS) {
    if (propName === "createRequire") return CAP.CREATE_REQUIRE;
    if (propName === "Module") return CAP.NODE_MODULE_CJS_NS;
    return CAP.NONE;
  }
  return CAP.NONE;
}

function getStaticModuleDeclarationLiteral(node) {
  if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
    return node.moduleSpecifier;
  }
  if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
    return node.moduleSpecifier;
  }
  if (
    ts.isImportEqualsDeclaration(node) &&
    ts.isExternalModuleReference(node.moduleReference) &&
    node.moduleReference.expression &&
    ts.isStringLiteralLike(node.moduleReference.expression)
  ) {
    return node.moduleReference.expression;
  }
  return null;
}

function predeclareStatementList(statements, scope, namespaceExportScope = null) {
  for (const statement of statements) {
    if (hasDeclareModifier(statement)) continue;
    if (namespaceExportScope && hasExportModifier(statement)) continue;
    if (ts.isImportDeclaration(statement)) {
      collectImportDeclarationBindings(statement, scope);
    } else if (ts.isImportEqualsDeclaration(statement) && !statement.isTypeOnly) {
      const literal = getStaticModuleDeclarationLiteral(statement);
      const isNodeMod = Boolean(literal && NODE_MODULE_SPECIFIERS.has(literal.text));
      scope.bindings.set(statement.name.text, isNodeMod ? CAP.NODE_MODULE_CJS_NS : CAP.NONE);
    } else if (
      (ts.isFunctionDeclaration(statement) && statement.name && statement.body) ||
      ((ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name)
    ) {
      scope.bindings.set(statement.name.text, CAP.NONE);
    } else if (ts.isModuleDeclaration(statement)) {
      predeclareModuleDeclaration(statement, scope);
    } else if (ts.isVariableStatement(statement) && isBlockScopedDeclarationList(statement.declarationList)) {
      shadowDeclarationListNames(statement.declarationList, scope);
    }
  }
}

function predeclareModuleDeclaration(moduleDecl, targetContainer) {
  if (hasDeclareModifier(moduleDecl) || !ts.isIdentifier(moduleDecl.name) || !moduleDecl.body) {
    return;
  }

  if (isInstantiatedNamespace(moduleDecl)) {
    targetContainer.bindings.set(moduleDecl.name.text, CAP.NONE);
  }

  if (ts.isModuleDeclaration(moduleDecl.body)) {
    const nsTable = getOrCreateNamespaceTable(targetContainer, moduleDecl.name.text);
    predeclareModuleDeclaration(moduleDecl.body, nsTable);
    return;
  }

  if (ts.isModuleBlock(moduleDecl.body)) {
    let nsTable = null;
    const ensureTable = () => {
      if (!nsTable) nsTable = getOrCreateNamespaceTable(targetContainer, moduleDecl.name.text);
      return nsTable;
    };
    for (const statement of moduleDecl.body.statements) {
      if (hasDeclareModifier(statement) || !hasExportModifier(statement)) continue;
      if (ts.isVariableStatement(statement)) {
        shadowDeclarationListNames(statement.declarationList, ensureTable());
      } else if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
        ensureTable().bindings.set(statement.name.text, CAP.NONE);
      } else if ((ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name) {
        ensureTable().bindings.set(statement.name.text, CAP.NONE);
      } else if (ts.isImportEqualsDeclaration(statement) && !statement.isTypeOnly) {
        const literal = getStaticModuleDeclarationLiteral(statement);
        const isNodeMod = Boolean(literal && NODE_MODULE_SPECIFIERS.has(literal.text));
        ensureTable().bindings.set(statement.name.text, isNodeMod ? CAP.NODE_MODULE_CJS_NS : CAP.NONE);
      } else if (ts.isModuleDeclaration(statement)) {
        predeclareModuleDeclaration(statement, ensureTable());
      }
    }
  }
}

function collectImportDeclarationBindings(statement, scope) {
  const clause = statement.importClause;
  if (!clause || clause.isTypeOnly) return;

  const isNodeMod =
    ts.isStringLiteralLike(statement.moduleSpecifier) &&
    NODE_MODULE_SPECIFIERS.has(statement.moduleSpecifier.text);
  if (clause.name) scope.bindings.set(clause.name.text, isNodeMod ? CAP.NODE_MODULE_CJS_NS : CAP.NONE);

  const bindings = clause.namedBindings;
  if (!bindings) return;
  if (ts.isNamespaceImport(bindings)) {
    scope.bindings.set(bindings.name.text, isNodeMod ? CAP.NODE_MODULE_ESM_NS : CAP.NONE);
  } else if (ts.isNamedImports(bindings)) {
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const importedName = element.propertyName ? element.propertyName.text : element.name.text;
      const cap = isNodeMod ? getPropertyCapability(CAP.NODE_MODULE_ESM_NS, importedName) : CAP.NONE;
      scope.bindings.set(element.name.text, cap);
    }
  }
}

function collectHoistedVarBindings(rootNode, targetScope) {
  function walk(node) {
    if (
      node !== rootNode &&
      (isFunctionLikeScopeNode(node) || ts.isModuleDeclaration(node) || hasDeclareModifier(node))
    ) {
      return;
    }
    if (ts.isVariableStatement(node)) {
      if (!isBlockScopedDeclarationList(node.declarationList)) {
        shadowDeclarationListNames(node.declarationList, targetScope);
      }
      return;
    }
    if (
      (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.initializer) &&
      !isBlockScopedDeclarationList(node.initializer)
    ) {
      shadowDeclarationListNames(node.initializer, targetScope);
    }
    ts.forEachChild(node, walk);
  }
  ts.forEachChild(rootNode, walk);
}

function shadowDeclarationListNames(declarationList, scope) {
  for (const declaration of declarationList.declarations) {
    collectBindingNames(declaration.name, (name) => scope.bindings.set(name, CAP.NONE));
  }
}

function collectBindingNames(bindingName, onName) {
  if (ts.isIdentifier(bindingName)) {
    onName(bindingName.text);
  } else if (ts.isObjectBindingPattern(bindingName) || ts.isArrayBindingPattern(bindingName)) {
    for (const element of bindingName.elements) {
      if (ts.isBindingElement(element)) collectBindingNames(element.name, onName);
    }
  }
}

function isInstantiatedNamespace(moduleDecl) {
  if (hasDeclareModifier(moduleDecl) || !moduleDecl.body) return false;
  if (typeof ts.isInstantiatedModule === "function") {
    return ts.isInstantiatedModule(moduleDecl, false);
  }
  return isInstantiatedNamespaceFallback(moduleDecl);
}

function isInstantiatedNamespaceFallback(moduleDecl) {
  if (hasDeclareModifier(moduleDecl) || !moduleDecl.body) return false;
  if (ts.isModuleDeclaration(moduleDecl.body)) {
    return isInstantiatedNamespaceFallback(moduleDecl.body);
  }
  if (!ts.isModuleBlock(moduleDecl.body)) return false;

  for (const statement of moduleDecl.body.statements) {
    if (
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      (ts.isEnumDeclaration(statement) && hasModifier(statement, ts.SyntaxKind.ConstKeyword)) ||
      ((ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) &&
        (!hasExportModifier(statement) || statement.isTypeOnly || statement.importClause?.isTypeOnly))
    ) {
      continue;
    }
    if (ts.isModuleDeclaration(statement)) {
      if (isInstantiatedNamespaceFallback(statement)) return true;
      continue;
    }
    return true;
  }
  return false;
}

function unwrapExpression(node) {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function getStaticStringLiteral(node) {
  if (!node) return null;
  const unwrapped = unwrapExpression(node);
  return unwrapped && ts.isStringLiteralLike(unwrapped) ? unwrapped : null;
}

function getBindingElementPropertyName(element) {
  const propName = element.propertyName;
  if (!propName) return ts.isIdentifier(element.name) ? element.name.text : null;
  if (ts.isIdentifier(propName) || ts.isStringLiteralLike(propName)) return propName.text;
  if (ts.isComputedPropertyName(propName)) {
    const literal = getStaticStringLiteral(propName.expression);
    return literal ? literal.text : null;
  }
  return null;
}

function isTypeScriptThisParameter(param, index) {
  return (
    index === 0 &&
    !param.dotDotDotToken &&
    ts.isIdentifier(param.name) &&
    param.name.text === "this"
  );
}

function isConstDeclarationList(list) {
  return (list.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const;
}

function isBlockScopedDeclarationList(list) {
  return (list.flags & ts.NodeFlags.BlockScoped) !== 0;
}

function hasModifier(node, kind) {
  return Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === kind));
}

function hasDeclareModifier(node) {
  return hasModifier(node, ts.SyntaxKind.DeclareKeyword);
}

function hasExportModifier(node) {
  return hasModifier(node, ts.SyntaxKind.ExportKeyword);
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

function createSourceFileOptionsForFilePath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".mjs" || ext === ".mts") {
    return {
      languageVersion: ts.ScriptTarget.Latest,
      impliedNodeFormat: ts.ModuleKind.ESNext,
      setExternalModuleIndicator(file) {
        if (!file.isDeclarationFile) file.externalModuleIndicator = true;
      },
    };
  }
  if (ext === ".cjs" || ext === ".cts") {
    return {
      languageVersion: ts.ScriptTarget.Latest,
      impliedNodeFormat: ts.ModuleKind.CommonJS,
    };
  }
  return ts.ScriptTarget.Latest;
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
