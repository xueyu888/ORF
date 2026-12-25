import path from "node:path";
import ts from "typescript";

const CAP_NONE = 0;
const CAP_REQUIRE = 1 << 0;
const CAP_REQUIRE_RESOLVE = 1 << 1;
const CAP_MODULE_OBJ = 1 << 2;
const CAP_NODE_MODULE_NS = 1 << 3;
const CAP_CREATE_REQUIRE = 1 << 4;
const CAP_DYNAMIC_IMPORT = 1 << 5;
const LOADER_CALL_MASK = CAP_DYNAMIC_IMPORT | CAP_REQUIRE | CAP_REQUIRE_RESOLVE;

const EMPTY_VALUE = Object.freeze({ mask: CAP_NONE });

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
  const rootDeferredPool = new Map();
  let activeDeferredPools = [rootDeferredPool];
  let activeTryFrames = [];
  let controlFrames = [];
  let pendingLabels = [];
  let activeFunctionBoundaryScopes = [];
  let activeEvalStack = [];
  const suspendedBoundaryScopes = new Set();
  const currentlyEvaluatingEntries = new Set();
  let globalLoaderVersion = 0;
  let deferredPoolChangeVersion = 0;

  function currentDeferredPool() {
    return activeDeferredPools[activeDeferredPools.length - 1];
  }

  function recordSpecifier(literalNode) {
    if (seenSpecifierNodes.has(literalNode)) {
      return;
    }
    seenSpecifierNodes.add(literalNode);
    specifiers.push(literalNode.text);
  }

  function setBinding(scope, name, mask) {
    if (activeTryFrames.length > 0) {
      const prev = scope.bindings.get(name);
      const prevMask =
        prev !== undefined
          ? prev
          : !scope.declaredNames.has(name)
            ? resolveIdentifierExpressionMask(name, scope.parent)
            : CAP_NONE;
      if (prevMask !== CAP_NONE && (mask & prevMask) !== prevMask) {
        for (const frame of activeTryFrames) {
          const scopeIndex = frame.scopes.indexOf(scope);
          if (scopeIndex !== -1) {
            const existing = frame.everLoaders[scopeIndex].get(name) ?? CAP_NONE;
            frame.everLoaders[scopeIndex].set(name, existing | prevMask);
          }
        }
      }
    }
    if (setScopeBinding(scope, name, mask)) {
      globalLoaderVersion += 1;
    }
  }

  function mergeTrackedScopes(scopes, before, branchA, branchB) {
    if (mergeScopes(scopes, before, branchA, branchB)) {
      globalLoaderVersion += 1;
    }
  }

  function mergeSnapshotsIntoCurrent(scopes, snapshots) {
    if (snapshots.length === 0) {
      return;
    }
    for (const snap of snapshots) {
      const current = snapshotScopes(scopes);
      mergeTrackedScopes(scopes, current, current, snap);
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

  function visitInIsolatedScope(scope, varScope, evaluate) {
    const { clonedScope, clonedVarScope } = cloneScopeChain(scope, varScope, false);
    const isolatedPool = new Map();
    const savedPools = activeDeferredPools;
    const savedTryFrames = activeTryFrames;
    const savedControlFrames = controlFrames;
    const savedLabels = pendingLabels;
    const savedFunctionBoundaryScopes = activeFunctionBoundaryScopes;
    const savedEvalStack = activeEvalStack;
    activeDeferredPools = [isolatedPool];
    activeTryFrames = [];
    controlFrames = [];
    pendingLabels = [];
    activeFunctionBoundaryScopes = [];
    activeEvalStack = [];
    try {
      const result = evaluate(clonedScope, clonedVarScope);
      flushDeferredPool(isolatedPool, { accessorsOnly: false, includeUnescaped: true });
      return result;
    } finally {
      activeDeferredPools = savedPools;
      activeTryFrames = savedTryFrames;
      controlFrames = savedControlFrames;
      pendingLabels = savedLabels;
      activeFunctionBoundaryScopes = savedFunctionBoundaryScopes;
      activeEvalStack = savedEvalStack;
    }
  }

  function attachDeferredToScope(scope, name, entry, dedupeByNode = false) {
    let set = scope.deferredByName.get(name);
    if (!set) {
      set = new Set();
      scope.deferredByName.set(name, set);
      set.add(entry);
      scope.deferredReassignVersion += 1;
      return;
    }
    if (set.has(entry)) {
      return;
    }
    if (dedupeByNode) {
      for (const existing of set) {
        if (existing.node === entry.node) {
          return;
        }
      }
    }
    set.add(entry);
    scope.deferredReassignVersion += 1;
  }

  function attachDeferredToBinding(binding, entry) {
    if (!binding || !binding.scope || !binding.name) {
      return;
    }
    attachDeferredToScope(binding.scope, binding.name, entry);
    if (binding.scope.liveScope && binding.scope.liveScope !== binding.scope) {
      attachDeferredToScope(binding.scope.liveScope, binding.name, entry, true);
    }
  }

  function registerDeferredEntry(node, kind, outerScope, outerVarScope, options = {}) {
    const {
      escaped = false,
      isAccessor = false,
      ownerBinding = null,
    } = options;
    const pool = currentDeferredPool();
    let entry = pool.get(node);
    if (!entry) {
      entry = {
        escaped,
        evaluatedOuterWrites: new Map(),
        evaluatedSignatures: new Set(),
        isAccessor,
        kind,
        node,
        outerScope,
        outerVarScope,
        ownerScope: ownerBinding?.scope ?? null,
      };
      pool.set(node, entry);
      deferredPoolChangeVersion += 1;
    } else {
      if (escaped && !entry.escaped) {
        entry.escaped = true;
        deferredPoolChangeVersion += 1;
      }
      if (ownerBinding && !entry.ownerScope) {
        entry.ownerScope = ownerBinding.scope;
      }
    }
    if (ownerBinding) {
      attachDeferredToBinding(ownerBinding, entry);
    }
    return entry;
  }

  function lookupDeferredEntries(scope, name) {
    const ownerScope = findBindingScope(scope, name);
    if (!ownerScope) {
      return null;
    }
    return ownerScope.deferredByName.get(name) ?? null;
  }

  function markBindingDeferredEscaped(scope, name) {
    const entries = lookupDeferredEntries(scope, name);
    if (!entries) {
      return;
    }
    for (const entry of entries) {
      if (!entry.escaped) {
        entry.escaped = true;
        deferredPoolChangeVersion += 1;
      }
    }
  }

  function promoteEscapedDeferredEntries(localPool, clonedScope) {
    if (activeDeferredPools.length < 2) {
      return;
    }
    const parentPool = activeDeferredPools[activeDeferredPools.length - 2];
    for (const [node, childEntry] of Array.from(localPool.entries())) {
      const isOuterOwned =
        childEntry.ownerScope !== null &&
        !isStrictDescendantScope(childEntry.ownerScope, clonedScope);
      if (!childEntry.escaped && !isOuterOwned) {
        continue;
      }
      localPool.delete(node);
      childEntry.outerScope = relinkScopeToLive(childEntry.outerScope);
      childEntry.outerVarScope = relinkScopeToLive(childEntry.outerVarScope);
      if (childEntry.ownerScope) {
        childEntry.ownerScope = relinkScopeToLive(childEntry.ownerScope);
      }
      const existing = parentPool.get(node);
      if (!existing) {
        parentPool.set(node, childEntry);
        deferredPoolChangeVersion += 1;
      } else {
        if (childEntry.escaped && !existing.escaped) {
          existing.escaped = true;
          deferredPoolChangeVersion += 1;
        }
        if (childEntry.ownerScope && !existing.ownerScope) {
          existing.ownerScope = childEntry.ownerScope;
        }
      }
    }
  }

  function recordOuterWrite(outerWrites, targetOuter, name, mask) {
    let nameMap = outerWrites.get(targetOuter);
    if (!nameMap) {
      nameMap = new Map();
      outerWrites.set(targetOuter, nameMap);
    }
    const prev = nameMap.get(name) ?? CAP_NONE;
    if ((prev & mask) !== mask) {
      nameMap.set(name, prev | mask);
    }
  }

  function widenScopeIfOverlay(scope, name, assignedMask) {
    if (!scope.declaredNames.has(name) && scope.bindings.has(name)) {
      setBinding(scope, name, scope.bindings.get(name) | assignedMask);
    }
    const live = scope.liveScope;
    if (
      live &&
      live !== scope &&
      !suspendedBoundaryScopes.has(live) &&
      !live.declaredNames.has(name) &&
      live.bindings.has(name)
    ) {
      setBinding(live, name, live.bindings.get(name) | assignedMask);
    }
  }

  function runUncalledFinalization(evaluate) {
    const savedBoundaryScopes = activeFunctionBoundaryScopes;
    const savedEvalStack = activeEvalStack;
    const newlySuspended = [];
    for (const boundaryScope of savedBoundaryScopes) {
      if (!suspendedBoundaryScopes.has(boundaryScope)) {
        suspendedBoundaryScopes.add(boundaryScope);
        newlySuspended.push(boundaryScope);
      }
    }
    activeFunctionBoundaryScopes = [];
    activeEvalStack = [];
    try {
      return evaluate();
    } finally {
      for (const boundaryScope of newlySuspended) {
        suspendedBoundaryScopes.delete(boundaryScope);
      }
      activeFunctionBoundaryScopes = savedBoundaryScopes;
      activeEvalStack = savedEvalStack;
    }
  }

  function propagateOuterBindingWidening(
    targetOuter,
    name,
    assignedMask,
    overlayScope = null,
    ownerScope = null,
  ) {
    if (assignedMask === CAP_NONE) {
      return;
    }
    const prevOuterMask = targetOuter.bindings.get(name) ?? CAP_NONE;
    setBinding(targetOuter, name, prevOuterMask | assignedMask);
    if (ownerScope && ownerScope !== targetOuter) {
      const prevOwnerMask = ownerScope.bindings.get(name) ?? CAP_NONE;
      setBinding(ownerScope, name, prevOwnerMask | assignedMask);
    }
    for (let anc = overlayScope?.parent ?? null; anc && anc !== ownerScope; anc = anc.parent) {
      widenScopeIfOverlay(anc, name, assignedMask);
    }
    for (const boundaryScope of activeFunctionBoundaryScopes) {
      if (boundaryScope === overlayScope) {
        continue;
      }
      const activeOwner = findBindingScope(boundaryScope, name);
      if (!activeOwner) {
        continue;
      }
      const activeLiveOwner = activeOwner.liveScope ?? activeOwner;
      if (activeLiveOwner !== targetOuter) {
        continue;
      }
      for (let cur = boundaryScope; cur && cur !== activeOwner; cur = cur.parent) {
        widenScopeIfOverlay(cur, name, assignedMask);
      }
      if (activeOwner !== targetOuter && activeOwner !== ownerScope) {
        const prevActiveOwnerMask = activeOwner.bindings.get(name) ?? CAP_NONE;
        setBinding(activeOwner, name, prevActiveOwnerMask | assignedMask);
      }
    }
    for (const evalFrame of activeEvalStack) {
      if (isLiveAncestorOrSelf(evalFrame.outerScope, targetOuter)) {
        recordOuterWrite(evalFrame.outerWrites, targetOuter, name, assignedMask);
      }
    }
  }

  function replayOuterWrites(outerWrites) {
    const versionBefore = globalLoaderVersion;
    for (const [targetOuter, nameMap] of outerWrites) {
      for (const [name, mask] of nameMap) {
        propagateOuterBindingWidening(targetOuter, name, mask, null, null);
      }
    }
    return globalLoaderVersion !== versionBefore;
  }

  function evaluateDeferredEntry(entry) {
    if (currentlyEvaluatingEntries.has(entry)) {
      return false;
    }
    const signature = computeDeferredSignature(entry);
    if (entry.evaluatedSignatures.has(signature)) {
      const cachedOuterWrites = entry.evaluatedOuterWrites.get(signature);
      if (cachedOuterWrites && cachedOuterWrites.size > 0) {
        return replayOuterWrites(cachedOuterWrites);
      }
      return false;
    }
    entry.evaluatedSignatures.add(signature);
    const recordedOuterWrites = new Map();
    entry.evaluatedOuterWrites.set(signature, recordedOuterWrites);
    currentlyEvaluatingEntries.add(entry);

    const { clonedScope, clonedVarScope } = cloneScopeChain(
      entry.outerScope,
      entry.outerVarScope,
      true,
    );
    activeEvalStack.push({ outerScope: clonedScope, outerWrites: recordedOuterWrites });
    const localPool = new Map();
    const savedTryFrames = activeTryFrames;
    const savedControlFrames = controlFrames;
    const savedLabels = pendingLabels;
    activeDeferredPools.push(localPool);
    activeTryFrames = [];
    controlFrames = [];
    pendingLabels = [];
    try {
      if (entry.kind === "function") {
        visitFunctionLikeBody(entry.node, clonedScope, clonedVarScope);
      } else if (entry.kind === "propertyInitializer" && entry.node.initializer) {
        const initScope = createScope(clonedScope, true);
        activeFunctionBoundaryScopes.push(initScope);
        try {
          visit(entry.node.initializer, initScope, initScope);
        } finally {
          activeFunctionBoundaryScopes.pop();
        }
      }
      promoteEscapedDeferredEntries(localPool, clonedScope);
      runUncalledFinalization(() => {
        flushDeferredPool(localPool, { accessorsOnly: false, includeUnescaped: true });
      });
      promoteEscapedDeferredEntries(localPool, clonedScope);
      return true;
    } finally {
      activeEvalStack.pop();
      activeDeferredPools.pop();
      activeTryFrames = savedTryFrames;
      controlFrames = savedControlFrames;
      pendingLabels = savedLabels;
      currentlyEvaluatingEntries.delete(entry);
    }
  }

  function flushDeferredEntriesIterable(entries, { accessorsOnly = false, includeUnescaped = false } = {}) {
    let ranAny = false;
    for (const entry of entries) {
      if (!includeUnescaped && !entry.escaped) {
        continue;
      }
      if (accessorsOnly && !entry.isAccessor) {
        continue;
      }
      if (evaluateDeferredEntry(entry)) {
        ranAny = true;
      }
    }
    return ranAny;
  }

  function flushDeferredPool(pool, options = {}) {
    const maxPasses = 16;
    for (let pass = 0; pass < maxPasses; pass += 1) {
      const versionBefore = globalLoaderVersion;
      const poolVersionBefore = deferredPoolChangeVersion;
      const ranAny = flushDeferredEntriesIterable(Array.from(pool.values()), options);
      if (
        !ranAny ||
        (globalLoaderVersion === versionBefore && deferredPoolChangeVersion === poolVersionBefore)
      ) {
        break;
      }
    }
  }

  function flushInvocationTargets(directEntries = null, { accessorsOnly = false } = {}) {
    const maxPasses = 16;
    for (let pass = 0; pass < maxPasses; pass += 1) {
      const versionBefore = globalLoaderVersion;
      const poolVersionBefore = deferredPoolChangeVersion;
      let ranAny = false;
      if (directEntries && directEntries.size > 0) {
        for (const entry of Array.from(directEntries)) {
          if (accessorsOnly && !entry.isAccessor) {
            continue;
          }
          if (evaluateDeferredEntry(entry)) {
            ranAny = true;
          }
        }
      }
      for (let index = activeDeferredPools.length - 1; index >= 0; index -= 1) {
        const pool = activeDeferredPools[index];
        if (
          flushDeferredEntriesIterable(Array.from(pool.values()), {
            accessorsOnly,
            includeUnescaped: false,
          })
        ) {
          ranAny = true;
        }
      }
      if (
        !ranAny ||
        (globalLoaderVersion === versionBefore && deferredPoolChangeVersion === poolVersionBefore)
      ) {
        break;
      }
    }
  }

  function finalizeBlockDeferredEntries(blockScope) {
    const pool = currentDeferredPool();
    const blockLocalEntries = [];
    for (const entry of pool.values()) {
      if (entry.ownerScope === blockScope && !entry.escaped) {
        blockLocalEntries.push(entry);
      }
    }
    if (blockLocalEntries.length === 0) {
      return;
    }
    runUncalledFinalization(() => {
      const maxPasses = 16;
      for (let pass = 0; pass < maxPasses; pass += 1) {
        const versionBefore = globalLoaderVersion;
        let ranAny = false;
        for (const entry of blockLocalEntries) {
          if (!entry.escaped && evaluateDeferredEntry(entry)) {
            ranAny = true;
          }
        }
        if (!ranAny || globalLoaderVersion === versionBefore) {
          break;
        }
      }
    });
    for (const entry of blockLocalEntries) {
      if (!entry.escaped && pool.get(entry.node) === entry) {
        pool.delete(entry.node);
      }
    }
  }

  function registerHoistedFunctionDeclarations(statements, scope, varScope) {
    for (const statement of statements) {
      if (hasDeclareModifier(statement)) continue;
      if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
        registerDeferredEntry(statement, "function", scope, varScope, {
          escaped: false,
          ownerBinding: { name: statement.name.text, scope },
        });
      }
    }
  }

  function consumePendingLabels() {
    if (pendingLabels.length === 0) {
      return [];
    }
    const labels = pendingLabels;
    pendingLabels = [];
    return labels;
  }

  function visitPossiblyZeroIterationLoop(loopScope, labels, runBody, runConditionAfterBody = null) {
    const trackedScopes = collectCurrentFunctionScopes(loopScope);
    const frame = {
      breakSnapshots: [],
      continueSnapshots: [],
      kind: "loop",
      labels,
      scopes: trackedScopes,
    };
    controlFrames.push(frame);
    try {
      const maxPasses = 4;
      for (let pass = 0; pass < maxPasses; pass += 1) {
        const beforePass = snapshotScopes(trackedScopes);
        const versionBeforePass = globalLoaderVersion;
        if (pass > 0 && runConditionAfterBody) {
          runConditionAfterBody();
        }
        runBody();
        if (frame.continueSnapshots.length > 0) {
          mergeSnapshotsIntoCurrent(trackedScopes, frame.continueSnapshots);
          frame.continueSnapshots = [];
        }
        const afterPass = snapshotScopes(trackedScopes);
        mergeTrackedScopes(trackedScopes, beforePass, beforePass, afterPass);
        if (globalLoaderVersion === versionBeforePass) {
          break;
        }
      }
      mergeSnapshotsIntoCurrent(trackedScopes, frame.breakSnapshots);
    } finally {
      controlFrames.pop();
    }
  }

  function visitDoWhileLoop(node, scope, varScope, labels) {
    const trackedScopes = collectCurrentFunctionScopes(scope);
    const frame = {
      breakSnapshots: [],
      continueSnapshots: [],
      kind: "loop",
      labels,
      scopes: trackedScopes,
    };
    controlFrames.push(frame);
    try {
      const versionBeforePass1 = globalLoaderVersion;
      visit(node.statement, scope, varScope);
      if (frame.continueSnapshots.length > 0) {
        mergeSnapshotsIntoCurrent(trackedScopes, frame.continueSnapshots);
        frame.continueSnapshots = [];
      }
      visit(node.expression, scope, varScope);
      const condStatic = evaluateStaticLiteral(node.expression, scope);
      if (!(condStatic.known && !condStatic.truthy)) {
        let shouldRunBackEdge = globalLoaderVersion !== versionBeforePass1;
        const maxBackEdgePasses = 4;
        for (let pass = 0; pass < maxBackEdgePasses && shouldRunBackEdge; pass += 1) {
          const beforePass = snapshotScopes(trackedScopes);
          const versionBeforePass = globalLoaderVersion;
          visit(node.statement, scope, varScope);
          if (frame.continueSnapshots.length > 0) {
            mergeSnapshotsIntoCurrent(trackedScopes, frame.continueSnapshots);
            frame.continueSnapshots = [];
          }
          visit(node.expression, scope, varScope);
          const afterPass = snapshotScopes(trackedScopes);
          mergeTrackedScopes(trackedScopes, beforePass, beforePass, afterPass);
          shouldRunBackEdge = globalLoaderVersion !== versionBeforePass;
        }
      }
      mergeSnapshotsIntoCurrent(trackedScopes, frame.breakSnapshots);
    } finally {
      controlFrames.pop();
    }
  }

  collectModuleImports(sourceFile.statements, rootScope);
  shadowDirectNonVariableDeclarations(sourceFile.statements, rootScope);
  shadowHoistedVarBindings(sourceFile, rootScope);
  shadowStatementLexicalBindings(sourceFile.statements, rootScope);
  registerHoistedFunctionDeclarations(sourceFile.statements, rootScope, rootScope);

  function visitStatementList(statements, scope, varScope) {
    for (const statement of statements) {
      visit(statement, scope, varScope);
    }
  }

  function visitTypeNode(node) {
    if (!node) {
      return;
    }
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      recordSpecifier(node.argument.literal);
    }
    ts.forEachChild(node, (child) => {
      visitTypeNode(child);
    });
  }

  function evaluateStructuredRhs(rawNode, scope, varScope, ownerBinding = null) {
    let current = rawNode;
    while (
      ts.isParenthesizedExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isSatisfiesExpression(current)
    ) {
      if (
        (ts.isAsExpression(current) ||
          ts.isTypeAssertionExpression(current) ||
          ts.isSatisfiesExpression(current)) &&
        current.type
      ) {
        visitTypeNode(current.type);
      }
      current = current.expression;
    }

    if (ts.isAwaitExpression(current)) {
      const innerValue = evaluateStructuredRhs(current.expression, scope, varScope, ownerBinding);
      flushInvocationTargets();
      return innerValue;
    }

    if (ts.isBinaryExpression(current)) {
      const op = current.operatorToken.kind;
      if (op === ts.SyntaxKind.EqualsToken) {
        const leftTarget = unwrapExpression(current.left);
        if (ts.isIdentifier(leftTarget)) {
          const bindingScope = findBindingScope(scope, leftTarget.text);
          const nextOwner = bindingScope ? { name: leftTarget.text, scope: bindingScope } : null;
          const rhsValue = evaluateStructuredRhs(current.right, scope, varScope, nextOwner);
          assignIdentifier(leftTarget.text, rhsValue.mask, scope);
          return rhsValue;
        }
        if (ts.isObjectLiteralExpression(leftTarget) || ts.isArrayLiteralExpression(leftTarget)) {
          const rhsValue = evaluateStructuredRhs(current.right, scope, varScope);
          if (ts.isObjectLiteralExpression(leftTarget)) {
            flushInvocationTargets(null, { accessorsOnly: true });
          }
          assignDestructuringTarget(leftTarget, rhsValue, scope, varScope);
          return rhsValue;
        }
      }
      if (op === ts.SyntaxKind.CommaToken) {
        visit(current.left, scope, varScope);
        return evaluateStructuredRhs(current.right, scope, varScope, ownerBinding);
      }
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
        const leftValue = evaluateStructuredRhs(current.left, scope, varScope);
        const leftStatic = evaluateStaticLiteral(current.left, scope);
        if (leftStatic.known) {
          if (leftStatic.truthy) {
            return evaluateStructuredRhs(current.right, scope, varScope, ownerBinding);
          }
          visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
            visit(current.right, clonedScope, clonedVarScope);
          });
          return leftValue;
        }
        return visitConditionally(scope, () =>
          evaluateStructuredRhs(current.right, scope, varScope, ownerBinding),
        );
      }
      if (op === ts.SyntaxKind.BarBarToken) {
        const leftValue = evaluateStructuredRhs(current.left, scope, varScope, ownerBinding);
        const leftStatic = evaluateStaticLiteral(current.left, scope);
        if (leftStatic.known) {
          if (!leftStatic.truthy) {
            return evaluateStructuredRhs(current.right, scope, varScope, ownerBinding);
          }
          visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
            visit(current.right, clonedScope, clonedVarScope);
          });
          return leftValue;
        }
        const rightValue = visitConditionally(scope, () =>
          evaluateStructuredRhs(current.right, scope, varScope, ownerBinding),
        );
        return mergeStructuredValues(leftValue, rightValue);
      }
      if (op === ts.SyntaxKind.QuestionQuestionToken) {
        const leftValue = evaluateStructuredRhs(current.left, scope, varScope, ownerBinding);
        const leftStatic = evaluateStaticLiteral(current.left, scope);
        if (leftStatic.known) {
          if (leftStatic.nullish) {
            return evaluateStructuredRhs(current.right, scope, varScope, ownerBinding);
          }
          visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
            visit(current.right, clonedScope, clonedVarScope);
          });
          return leftValue;
        }
        const rightValue = visitConditionally(scope, () =>
          evaluateStructuredRhs(current.right, scope, varScope, ownerBinding),
        );
        return mergeStructuredValues(leftValue, rightValue);
      }
    }

    if (ts.isConditionalExpression(current)) {
      visit(current.condition, scope, varScope);
      const condStatic = evaluateStaticLiteral(current.condition, scope);
      if (condStatic.known) {
        if (condStatic.truthy) {
          const result = evaluateStructuredRhs(current.whenTrue, scope, varScope, ownerBinding);
          visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
            visit(current.whenFalse, clonedScope, clonedVarScope);
          });
          return result;
        }
        visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
          visit(current.whenTrue, clonedScope, clonedVarScope);
        });
        return evaluateStructuredRhs(current.whenFalse, scope, varScope, ownerBinding);
      }
      const trackedScopes = collectCurrentFunctionScopes(scope);
      const before = snapshotScopes(trackedScopes);
      const whenTrueValue = evaluateStructuredRhs(current.whenTrue, scope, varScope, ownerBinding);
      const thenAfter = snapshotScopes(trackedScopes);
      restoreScopes(trackedScopes, before);
      const whenFalseValue = evaluateStructuredRhs(current.whenFalse, scope, varScope, ownerBinding);
      const elseAfter = snapshotScopes(trackedScopes);
      mergeTrackedScopes(trackedScopes, before, thenAfter, elseAfter);
      return mergeStructuredValues(whenTrueValue, whenFalseValue);
    }

    if (ts.isArrayLiteralExpression(current)) {
      const elements = [];
      let spreadSeen = false;
      for (const element of current.elements) {
        if (ts.isOmittedExpression(element)) {
          if (!spreadSeen) {
            elements.push(EMPTY_VALUE);
          }
          continue;
        }
        if (ts.isSpreadElement(element)) {
          visit(element.expression, scope, varScope);
          spreadSeen = true;
          continue;
        }
        if (!spreadSeen) {
          elements.push(evaluateStructuredRhs(element, scope, varScope, ownerBinding));
        } else {
          visitWithOwner(element, scope, varScope, ownerBinding);
        }
      }
      return { elements, mask: CAP_NONE };
    }

    if (ts.isObjectLiteralExpression(current)) {
      const properties = new Map();
      for (const property of current.properties) {
        if (ts.isPropertyAssignment(property)) {
          if (ts.isComputedPropertyName(property.name)) {
            visit(property.name.expression, scope, varScope);
          }
          const propName = readPropertyNameText(property.name);
          const propValue = evaluateStructuredRhs(property.initializer, scope, varScope, ownerBinding);
          if (propName) {
            properties.set(propName, propValue);
          }
        } else if (ts.isShorthandPropertyAssignment(property)) {
          const propMask = visit(property.name, scope, varScope);
          properties.set(property.name.text, { mask: propMask });
        } else if (ts.isSpreadAssignment(property)) {
          visit(property.expression, scope, varScope);
        } else {
          visitWithOwner(property, scope, varScope, ownerBinding);
        }
      }
      return { mask: CAP_NONE, properties };
    }

    const mask = visitWithOwner(current, scope, varScope, ownerBinding);
    return { mask };
  }

  function declareBinding(scope, name, mask) {
    scope.declaredNames.add(name);
    setBinding(scope, name, mask);
  }

  function evaluateVariableDeclarationList(declarationList, evalScope, varScope, targetScope) {
    for (const declaration of declarationList.declarations) {
      if (declaration.type) {
        visitTypeNode(declaration.type);
      }
      if (declaration.initializer) {
        if (ts.isIdentifier(declaration.name)) {
          const ownerBinding = { name: declaration.name.text, scope: targetScope };
          const initMask = visitWithOwner(declaration.initializer, evalScope, varScope, ownerBinding);
          declareBinding(targetScope, declaration.name.text, initMask);
        } else {
          const initValue = evaluateStructuredRhs(declaration.initializer, evalScope, varScope);
          if (ts.isObjectBindingPattern(declaration.name)) {
            flushInvocationTargets(null, { accessorsOnly: true });
          }
          bindPatternFromValue(declaration.name, initValue, evalScope, varScope, targetScope);
        }
      } else if (!ts.isIdentifier(declaration.name)) {
        bindPatternFromValue(declaration.name, EMPTY_VALUE, evalScope, varScope, targetScope);
      }
    }
  }

  function bindPatternFromValue(bindingName, value, evalScope, varScope, targetScope) {
    if (ts.isIdentifier(bindingName)) {
      declareBinding(targetScope, bindingName.text, value.mask);
      return;
    }

    if (ts.isObjectBindingPattern(bindingName)) {
      for (const element of bindingName.elements) {
        if (!ts.isBindingElement(element)) continue;
        if (element.propertyName && ts.isComputedPropertyName(element.propertyName)) {
          visit(element.propertyName.expression, evalScope, varScope);
        }
        if (element.dotDotDotToken) {
          addBindingNames(element.name, (name) => declareBinding(targetScope, name, CAP_NONE));
          continue;
        }
        const propertyName = readBindingElementPropertyName(element);
        const propValue = propertyValueFor(value, propertyName);
        const defaultValue = element.initializer
          ? visitConditionally(evalScope, () => evaluateStructuredRhs(element.initializer, evalScope, varScope))
          : EMPTY_VALUE;
        const memberValue = mergeStructuredValues(propValue, defaultValue);
        bindPatternFromValue(element.name, memberValue, evalScope, varScope, targetScope);
      }
      return;
    }

    if (ts.isArrayBindingPattern(bindingName)) {
      for (let index = 0; index < bindingName.elements.length; index += 1) {
        const element = bindingName.elements[index];
        if (!ts.isBindingElement(element)) continue;
        if (element.dotDotDotToken) {
          addBindingNames(element.name, (name) => declareBinding(targetScope, name, CAP_NONE));
          continue;
        }
        const elemValue = elementValueFor(value, index);
        const defaultValue = element.initializer
          ? visitConditionally(evalScope, () => evaluateStructuredRhs(element.initializer, evalScope, varScope))
          : EMPTY_VALUE;
        const memberValue = mergeStructuredValues(elemValue, defaultValue);
        bindPatternFromValue(element.name, memberValue, evalScope, varScope, targetScope);
      }
    }
  }

  function assignIdentifier(name, assignedMask, scope) {
    const ownerScope = findBindingScope(scope, name);
    if (!ownerScope) {
      return;
    }
    if (isWithinCurrentFunction(scope, ownerScope)) {
      setBinding(ownerScope, name, assignedMask);
      return;
    }
    const overlayScope = getCurrentFunctionBoundaryScope(scope) ?? scope;
    setBinding(overlayScope, name, assignedMask);
    if (assignedMask !== CAP_NONE) {
      const targetOuter = ownerScope.liveScope ?? ownerScope;
      propagateOuterBindingWidening(targetOuter, name, assignedMask, overlayScope, ownerScope);
    }
  }

  function assignDestructuringTarget(rawTarget, value, scope, varScope) {
    const target = unwrapExpression(rawTarget);

    if (ts.isIdentifier(target)) {
      assignIdentifier(target.text, value.mask, scope);
      return;
    }

    if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const defaultValue = visitConditionally(scope, () => evaluateStructuredRhs(target.right, scope, varScope));
      assignDestructuringTarget(target.left, mergeStructuredValues(value, defaultValue), scope, varScope);
      return;
    }

    if (ts.isObjectLiteralExpression(target)) {
      for (const property of target.properties) {
        if (ts.isShorthandPropertyAssignment(property)) {
          const propValue = propertyValueFor(value, property.name.text);
          const defaultValue = property.objectAssignmentInitializer
            ? visitConditionally(scope, () =>
                evaluateStructuredRhs(property.objectAssignmentInitializer, scope, varScope),
              )
            : EMPTY_VALUE;
          assignIdentifier(property.name.text, propValue.mask | defaultValue.mask, scope);
        } else if (ts.isPropertyAssignment(property)) {
          if (ts.isComputedPropertyName(property.name)) {
            visit(property.name.expression, scope, varScope);
          }
          const propName = readPropertyNameText(property.name);
          const propValue = propertyValueFor(value, propName);
          assignDestructuringTarget(property.initializer, propValue, scope, varScope);
        } else if (ts.isSpreadAssignment(property)) {
          assignDestructuringTarget(property.expression, EMPTY_VALUE, scope, varScope);
        }
      }
      return;
    }

    if (ts.isArrayLiteralExpression(target)) {
      for (let index = 0; index < target.elements.length; index += 1) {
        const element = target.elements[index];
        if (ts.isOmittedExpression(element)) continue;
        if (ts.isSpreadElement(element)) {
          assignDestructuringTarget(element.expression, EMPTY_VALUE, scope, varScope);
        } else {
          assignDestructuringTarget(element, elementValueFor(value, index), scope, varScope);
        }
      }
      return;
    }

    visit(target, scope, varScope);
  }

  function visitWithOwner(node, scope, varScope, ownerBinding = null) {
    if (!ownerBinding) {
      return visit(node, scope, varScope);
    }

    if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) {
      return visitWithOwner(node.expression, scope, varScope, ownerBinding);
    }

    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) {
      if (node.type) {
        visitTypeNode(node.type);
      }
      return visitWithOwner(node.expression, scope, varScope, ownerBinding);
    }

    if (isDeferredFunctionLikeNode(node)) {
      visitFunctionDeclarationOrExpression(node, scope, varScope, ownerBinding);
      return CAP_NONE;
    }

    if (ts.isClassExpression(node)) {
      visitClassLike(node, scope, varScope, ownerBinding);
      return CAP_NONE;
    }

    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isPropertyAssignment(property)) {
          if (ts.isComputedPropertyName(property.name)) {
            visit(property.name.expression, scope, varScope);
          }
          visitWithOwner(property.initializer, scope, varScope, ownerBinding);
        } else if (ts.isShorthandPropertyAssignment(property)) {
          visit(property.name, scope, varScope);
        } else if (ts.isSpreadAssignment(property)) {
          visit(property.expression, scope, varScope);
        } else {
          visitWithOwner(property, scope, varScope, ownerBinding);
        }
      }
      return CAP_NONE;
    }

    if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) {
        if (ts.isOmittedExpression(element)) continue;
        if (ts.isSpreadElement(element)) {
          visit(element.expression, scope, varScope);
        } else {
          visitWithOwner(element, scope, varScope, ownerBinding);
        }
      }
      return CAP_NONE;
    }

    if (ts.isPropertyDeclaration(node) && !hasDeclareModifier(node) && !hasStaticModifier(node) && node.initializer) {
      visitInstancePropertyDeclaration(node, scope, varScope, ownerBinding);
      return CAP_NONE;
    }

    return visit(node, scope, varScope);
  }

  function visitInstancePropertyDeclaration(
    node,
    scope,
    varScope,
    ownerBinding = null,
    keepUnescaped = false,
  ) {
    if (node.modifiers) {
      for (const modifier of node.modifiers) {
        visit(modifier, scope, varScope);
      }
    }
    if (ts.isComputedPropertyName(node.name)) {
      visit(node.name.expression, scope, varScope);
    }
    if (node.type) {
      visitTypeNode(node.type);
    }
    registerDeferredEntry(node, "propertyInitializer", scope, varScope, {
      escaped: !ownerBinding && !keepUnescaped,
      ownerBinding,
    });
  }

  function visitClassLike(node, scope, varScope, ownerBinding = null, keepUnescaped = false) {
    const classOwner =
      ts.isClassDeclaration(node) && node.name
        ? { name: node.name.text, scope }
        : ownerBinding;
    const isDefaultExportClass =
      keepUnescaped || (ts.isClassDeclaration(node) && !node.name);

    if (node.modifiers) {
      for (const modifier of node.modifiers) {
        visit(modifier, scope, varScope);
      }
    }
    if (node.typeParameters) {
      for (const typeParam of node.typeParameters) {
        visitTypeNode(typeParam);
      }
    }
    if (node.heritageClauses) {
      for (const clause of node.heritageClauses) {
        for (const exprWithTypeArgs of clause.types) {
          visit(exprWithTypeArgs.expression, scope, varScope);
          if (exprWithTypeArgs.typeArguments) {
            for (const typeArg of exprWithTypeArgs.typeArguments) {
              visitTypeNode(typeArg);
            }
          }
        }
      }
    }

    let memberScope = scope;
    if (ts.isClassExpression(node) && node.name) {
      memberScope = createScope(scope);
      shadowBinding(memberScope, node.name.text);
    }

    for (const member of node.members) {
      if (hasDeclareModifier(member)) {
        continue;
      }
      if (ts.isPropertyDeclaration(member) && !hasStaticModifier(member) && member.initializer) {
        visitInstancePropertyDeclaration(
          member,
          memberScope,
          varScope,
          classOwner,
          isDefaultExportClass,
        );
        continue;
      }
      if (isDeferredFunctionLikeNode(member)) {
        visitFunctionDeclarationOrExpression(
          member,
          memberScope,
          varScope,
          classOwner,
          isDefaultExportClass,
        );
        continue;
      }
      visit(member, memberScope, varScope);
    }
  }

  function visitFunctionDeclarationOrExpression(
    node,
    scope,
    varScope,
    ownerBinding = null,
    keepUnescaped = false,
  ) {
    if ("modifiers" in node && node.modifiers) {
      for (const modifier of node.modifiers) {
        visit(modifier, scope, varScope);
      }
    }
    if ("name" in node && node.name && ts.isComputedPropertyName(node.name)) {
      visit(node.name.expression, scope, varScope);
    }
    if ("typeParameters" in node && node.typeParameters) {
      for (const typeParam of node.typeParameters) {
        visitTypeNode(typeParam);
      }
    }
    if ("parameters" in node && Array.isArray(node.parameters)) {
      for (const parameter of node.parameters) {
        if ("modifiers" in parameter && parameter.modifiers) {
          for (const modifier of parameter.modifiers) {
            visit(modifier, scope, varScope);
          }
        }
        if (parameter.type) {
          visitTypeNode(parameter.type);
        }
      }
    }
    if ("type" in node && node.type) {
      visitTypeNode(node.type);
    }

    if (!isDeferredFunctionLikeNode(node)) {
      if (ts.isClassStaticBlockDeclaration(node)) {
        visitFunctionLikeBody(node, scope, varScope);
      }
      return;
    }

    const effectiveOwner =
      ts.isFunctionDeclaration(node) && node.name
        ? { name: node.name.text, scope }
        : ownerBinding;
    const isAccessor =
      ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);
    const isDefaultExportFn =
      keepUnescaped || (ts.isFunctionDeclaration(node) && !node.name);

    registerDeferredEntry(node, "function", scope, varScope, {
      escaped: !effectiveOwner && !isDefaultExportFn,
      isAccessor,
      ownerBinding: effectiveOwner,
    });
  }

  function visitFunctionLikeBody(node, outerScope, outerVarScope) {
    const paramScope = createScope(outerScope, true);
    activeFunctionBoundaryScopes.push(paramScope);
    try {
      if (ts.isFunctionExpression(node) && node.name) {
        shadowBinding(paramScope, node.name.text);
      }

      const parameters = "parameters" in node && Array.isArray(node.parameters) ? node.parameters : [];
      for (const parameter of parameters) {
        addBindingNames(parameter.name, (name) => shadowBinding(paramScope, name));
      }

      for (const parameter of parameters) {
        if (parameter.dotDotDotToken) {
          addBindingNames(parameter.name, (name) => shadowBinding(paramScope, name));
          continue;
        }
        if (parameter.initializer) {
          if (ts.isIdentifier(parameter.name)) {
            const initMask = visitConditionally(paramScope, () =>
              visit(parameter.initializer, paramScope, paramScope),
            );
            setBinding(paramScope, parameter.name.text, initMask);
          } else {
            const initValue = visitConditionally(paramScope, () =>
              evaluateStructuredRhs(parameter.initializer, paramScope, paramScope),
            );
            bindPatternFromValue(parameter.name, initValue, paramScope, paramScope, paramScope);
          }
        } else {
          bindPatternFromValue(parameter.name, EMPTY_VALUE, paramScope, paramScope, paramScope);
        }
      }

      if ("body" in node && node.body) {
        const bodyScope = createScope(paramScope);
        if (ts.isBlock(node.body)) {
          shadowDirectNonVariableDeclarations(node.body.statements, bodyScope);
          shadowHoistedVarBindings(node.body, bodyScope, paramScope);
          shadowStatementLexicalBindings(node.body.statements, bodyScope);
          registerHoistedFunctionDeclarations(node.body.statements, bodyScope, bodyScope);
          visitStatementList(node.body.statements, bodyScope, bodyScope);
          finalizeBlockDeferredEntries(bodyScope);
        } else {
          visit(node.body, bodyScope, bodyScope);
        }
      }
    } finally {
      activeFunctionBoundaryScopes.pop();
    }
  }

  function visit(node, scope, varScope) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      recordSpecifier(node.moduleSpecifier);
      return CAP_NONE;
    }

    if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        recordSpecifier(node.moduleSpecifier);
      }
      return CAP_NONE;
    }

    if (ts.isExportAssignment(node)) {
      let current = node.expression;
      while (
        ts.isParenthesizedExpression(current) ||
        ts.isNonNullExpression(current) ||
        ts.isAsExpression(current) ||
        ts.isTypeAssertionExpression(current) ||
        ts.isSatisfiesExpression(current)
      ) {
        if (
          (ts.isAsExpression(current) ||
            ts.isTypeAssertionExpression(current) ||
            ts.isSatisfiesExpression(current)) &&
          current.type
        ) {
          visitTypeNode(current.type);
        }
        current = current.expression;
      }
      if (isDeferredFunctionLikeNode(current)) {
        visitFunctionDeclarationOrExpression(current, scope, varScope, null, true);
        return CAP_NONE;
      }
      if (ts.isClassExpression(current)) {
        visitClassLike(current, scope, varScope, null, true);
        return CAP_NONE;
      }
      visit(current, scope, varScope);
      return CAP_NONE;
    }

    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      recordSpecifier(node.moduleReference.expression);
      return CAP_NONE;
    }

    if (ts.isImportTypeNode(node)) {
      visitTypeNode(node);
      return CAP_NONE;
    }

    if (ts.isIdentifier(node)) {
      markBindingDeferredEscaped(scope, node.text);
      return resolveIdentifierExpressionMask(node.text, scope);
    }

    if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) {
      return visit(node.expression, scope, varScope);
    }

    if (ts.isAwaitExpression(node)) {
      const innerMask = visit(node.expression, scope, varScope);
      flushInvocationTargets();
      return innerMask;
    }

    if (ts.isYieldExpression(node)) {
      if (node.expression) {
        visit(node.expression, scope, varScope);
      }
      flushInvocationTargets();
      return CAP_NONE;
    }

    if (
      ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isSatisfiesExpression(node)
    ) {
      if (node.type) {
        visitTypeNode(node.type);
      }
      return visit(node.expression, scope, varScope);
    }

    if (ts.isPropertyAccessExpression(node)) {
      const targetMask = visit(node.expression, scope, varScope);
      if (!isUnshadowedAmbientIdentifier(node.expression, scope)) {
        flushInvocationTargets(null, { accessorsOnly: true });
      }
      return propertyMaskFor(targetMask, node.name.text);
    }

    if (ts.isElementAccessExpression(node)) {
      const targetMask = visit(node.expression, scope, varScope);
      let resultMask = CAP_NONE;
      if (node.argumentExpression) {
        if (ts.isOptionalChain(node)) {
          visitConditionally(scope, () => visit(node.argumentExpression, scope, varScope));
        } else {
          visit(node.argumentExpression, scope, varScope);
        }
        const unwrappedArg = unwrapExpression(node.argumentExpression);
        if (ts.isStringLiteralLike(unwrappedArg)) {
          resultMask = propertyMaskFor(targetMask, unwrappedArg.text);
        }
      }
      if (!isUnshadowedAmbientIdentifier(node.expression, scope)) {
        flushInvocationTargets(null, { accessorsOnly: true });
      }
      return resultMask;
    }

    if (ts.isCallExpression(node)) {
      const unwrappedCallee = unwrapExpression(node.expression);
      let calleeMask = CAP_NONE;
      let directEntries = null;

      if (unwrappedCallee.kind === ts.SyntaxKind.ImportKeyword) {
        calleeMask = CAP_DYNAMIC_IMPORT;
      } else if (ts.isIdentifier(unwrappedCallee)) {
        directEntries = lookupDeferredEntries(scope, unwrappedCallee.text);
        calleeMask = resolveIdentifierExpressionMask(unwrappedCallee.text, scope);
      } else if (
        ts.isPropertyAccessExpression(unwrappedCallee) &&
        ts.isIdentifier(unwrapExpression(unwrappedCallee.expression))
      ) {
        const baseIdent = unwrapExpression(unwrappedCallee.expression);
        directEntries = lookupDeferredEntries(scope, baseIdent.text);
        const baseMask = resolveIdentifierExpressionMask(baseIdent.text, scope);
        calleeMask = propertyMaskFor(baseMask, unwrappedCallee.name.text);
        if (!isUnshadowedAmbientIdentifier(baseIdent, scope)) {
          flushInvocationTargets(directEntries, { accessorsOnly: true });
        }
      } else if (
        ts.isElementAccessExpression(unwrappedCallee) &&
        ts.isIdentifier(unwrapExpression(unwrappedCallee.expression))
      ) {
        const baseIdent = unwrapExpression(unwrappedCallee.expression);
        directEntries = lookupDeferredEntries(scope, baseIdent.text);
        const baseMask = resolveIdentifierExpressionMask(baseIdent.text, scope);
        if (unwrappedCallee.argumentExpression) {
          if (ts.isOptionalChain(unwrappedCallee)) {
            visitConditionally(scope, () => visit(unwrappedCallee.argumentExpression, scope, varScope));
          } else {
            visit(unwrappedCallee.argumentExpression, scope, varScope);
          }
          const unwrappedArg = unwrapExpression(unwrappedCallee.argumentExpression);
          if (ts.isStringLiteralLike(unwrappedArg)) {
            calleeMask = propertyMaskFor(baseMask, unwrappedArg.text);
          }
        }
        if (!isUnshadowedAmbientIdentifier(baseIdent, scope)) {
          flushInvocationTargets(directEntries, { accessorsOnly: true });
        }
      } else {
        calleeMask = visit(node.expression, scope, varScope);
      }

      if (node.typeArguments) {
        for (const typeArg of node.typeArguments) {
          visitTypeNode(typeArg);
        }
      }

      const firstArg = node.arguments[0];
      const unwrappedFirstArg = firstArg ? unwrapExpression(firstArg) : null;
      if (
        unwrappedFirstArg &&
        ts.isStringLiteralLike(unwrappedFirstArg) &&
        isLoaderCallMask(calleeMask)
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

      flushInvocationTargets(directEntries);

      let returnMask = CAP_NONE;
      if (calleeMask & CAP_CREATE_REQUIRE) {
        returnMask |= CAP_REQUIRE;
      }
      if (
        (calleeMask & (CAP_REQUIRE | CAP_DYNAMIC_IMPORT)) &&
        unwrappedFirstArg &&
        ts.isStringLiteralLike(unwrappedFirstArg) &&
        isNodeModuleSpecifier(unwrappedFirstArg.text)
      ) {
        returnMask |= CAP_NODE_MODULE_NS;
      }
      return returnMask;
    }

    if (ts.isNewExpression(node)) {
      visit(node.expression, scope, varScope);
      if (node.typeArguments) {
        for (const typeArg of node.typeArguments) {
          visitTypeNode(typeArg);
        }
      }
      if (node.arguments) {
        for (const arg of node.arguments) {
          visit(arg, scope, varScope);
        }
      }
      flushInvocationTargets();
      return CAP_NONE;
    }

    if (ts.isTaggedTemplateExpression(node)) {
      const unwrappedTag = unwrapExpression(node.tag);
      let directEntries = null;
      if (ts.isIdentifier(unwrappedTag)) {
        directEntries = lookupDeferredEntries(scope, unwrappedTag.text);
      } else {
        visit(node.tag, scope, varScope);
      }
      if (node.typeArguments) {
        for (const typeArg of node.typeArguments) {
          visitTypeNode(typeArg);
        }
      }
      visit(node.template, scope, varScope);
      flushInvocationTargets(directEntries);
      return CAP_NONE;
    }

    if (ts.isVariableStatement(node) && !hasDeclareModifier(node)) {
      const targetScope = isBlockScopedDeclarationList(node.declarationList) ? scope : varScope;
      evaluateVariableDeclarationList(node.declarationList, scope, varScope, targetScope);
      return CAP_NONE;
    }

    if (ts.isBinaryExpression(node)) {
      const operatorKind = node.operatorToken.kind;

      if (operatorKind === ts.SyntaxKind.EqualsToken) {
        const leftTarget = unwrapExpression(node.left);
        if (ts.isIdentifier(leftTarget)) {
          const bindingScope = findBindingScope(scope, leftTarget.text);
          const ownerBinding = bindingScope ? { name: leftTarget.text, scope: bindingScope } : null;
          const assignedMask = visitWithOwner(node.right, scope, varScope, ownerBinding);
          assignIdentifier(leftTarget.text, assignedMask, scope);
          return assignedMask;
        }
        if (ts.isObjectLiteralExpression(leftTarget) || ts.isArrayLiteralExpression(leftTarget)) {
          const assignedValue = evaluateStructuredRhs(node.right, scope, varScope);
          if (ts.isObjectLiteralExpression(leftTarget)) {
            flushInvocationTargets(null, { accessorsOnly: true });
          }
          assignDestructuringTarget(leftTarget, assignedValue, scope, varScope);
          return assignedValue.mask;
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
          const currentMask = resolveIdentifierExpressionMask(leftTarget.text, scope);
          const rightMask = visitConditionally(scope, () => visit(node.right, scope, varScope));
          const nextMask = currentMask | rightMask;
          assignIdentifier(leftTarget.text, nextMask, scope);
          return nextMask;
        }
        visit(node.left, scope, varScope);
        return visitConditionally(scope, () => visit(node.right, scope, varScope));
      }

      if (operatorKind === ts.SyntaxKind.AmpersandAmpersandEqualsToken) {
        const leftTarget = unwrapExpression(node.left);
        if (ts.isIdentifier(leftTarget)) {
          const rightMask = visitConditionally(scope, () => visit(node.right, scope, varScope));
          assignIdentifier(leftTarget.text, rightMask, scope);
          return rightMask;
        }
        visit(node.left, scope, varScope);
        return visitConditionally(scope, () => visit(node.right, scope, varScope));
      }

      if (isNonLogicalCompoundAssignmentToken(operatorKind)) {
        const leftTarget = unwrapExpression(node.left);
        if (ts.isIdentifier(leftTarget)) {
          visit(node.right, scope, varScope);
          assignIdentifier(leftTarget.text, CAP_NONE, scope);
          return CAP_NONE;
        }
        visit(node.left, scope, varScope);
        visit(node.right, scope, varScope);
        return CAP_NONE;
      }

      if (operatorKind === ts.SyntaxKind.CommaToken) {
        visit(node.left, scope, varScope);
        return visit(node.right, scope, varScope);
      }

      if (operatorKind === ts.SyntaxKind.AmpersandAmpersandToken) {
        const leftMask = visit(node.left, scope, varScope);
        const leftStatic = evaluateStaticLiteral(node.left, scope);
        if (leftStatic.known) {
          if (leftStatic.truthy) {
            return visit(node.right, scope, varScope);
          }
          visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
            visit(node.right, clonedScope, clonedVarScope);
          });
          return leftMask;
        }
        return visitConditionally(scope, () => visit(node.right, scope, varScope));
      }

      if (operatorKind === ts.SyntaxKind.BarBarToken) {
        const leftMask = visit(node.left, scope, varScope);
        const leftStatic = evaluateStaticLiteral(node.left, scope);
        if (leftStatic.known) {
          if (!leftStatic.truthy) {
            return visit(node.right, scope, varScope);
          }
          visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
            visit(node.right, clonedScope, clonedVarScope);
          });
          return leftMask;
        }
        const rightMask = visitConditionally(scope, () => visit(node.right, scope, varScope));
        return leftMask | rightMask;
      }

      if (operatorKind === ts.SyntaxKind.QuestionQuestionToken) {
        const leftMask = visit(node.left, scope, varScope);
        const leftStatic = evaluateStaticLiteral(node.left, scope);
        if (leftStatic.known) {
          if (leftStatic.nullish) {
            return visit(node.right, scope, varScope);
          }
          visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
            visit(node.right, clonedScope, clonedVarScope);
          });
          return leftMask;
        }
        const rightMask = visitConditionally(scope, () => visit(node.right, scope, varScope));
        return leftMask | rightMask;
      }

      visit(node.left, scope, varScope);
      visit(node.right, scope, varScope);
      return CAP_NONE;
    }

    if (ts.isConditionalExpression(node)) {
      visit(node.condition, scope, varScope);
      const condStatic = evaluateStaticLiteral(node.condition, scope);
      if (condStatic.known) {
        if (condStatic.truthy) {
          const result = visit(node.whenTrue, scope, varScope);
          visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
            visit(node.whenFalse, clonedScope, clonedVarScope);
          });
          return result;
        }
        visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
          visit(node.whenTrue, clonedScope, clonedVarScope);
        });
        return visit(node.whenFalse, scope, varScope);
      }
      const trackedScopes = collectCurrentFunctionScopes(scope);
      const before = snapshotScopes(trackedScopes);
      const whenTrueMask = visit(node.whenTrue, scope, varScope);
      const thenAfter = snapshotScopes(trackedScopes);
      restoreScopes(trackedScopes, before);
      const whenFalseMask = visit(node.whenFalse, scope, varScope);
      const elseAfter = snapshotScopes(trackedScopes);
      mergeTrackedScopes(trackedScopes, before, thenAfter, elseAfter);
      return whenTrueMask | whenFalseMask;
    }

    if (ts.isIfStatement(node)) {
      visit(node.expression, scope, varScope);
      const condStatic = evaluateStaticLiteral(node.expression, scope);
      if (condStatic.known) {
        if (condStatic.truthy) {
          visit(node.thenStatement, scope, varScope);
          if (node.elseStatement) {
            visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
              visit(node.elseStatement, clonedScope, clonedVarScope);
            });
          }
          return CAP_NONE;
        }
        visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
          visit(node.thenStatement, clonedScope, clonedVarScope);
        });
        if (node.elseStatement) {
          visit(node.elseStatement, scope, varScope);
        }
        return CAP_NONE;
      }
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
      return CAP_NONE;
    }

    if (ts.isLabeledStatement(node)) {
      const prevLabels = pendingLabels;
      pendingLabels = [...pendingLabels, node.label.text];
      const isControlTarget =
        ts.isDoStatement(node.statement) ||
        ts.isWhileStatement(node.statement) ||
        ts.isForStatement(node.statement) ||
        ts.isForInStatement(node.statement) ||
        ts.isForOfStatement(node.statement) ||
        ts.isSwitchStatement(node.statement) ||
        ts.isLabeledStatement(node.statement);
      if (isControlTarget) {
        try {
          visit(node.statement, scope, varScope);
        } finally {
          pendingLabels = prevLabels;
        }
        return CAP_NONE;
      }
      const labels = consumePendingLabels();
      const trackedScopes = collectCurrentFunctionScopes(scope);
      const frame = {
        breakSnapshots: [],
        continueSnapshots: [],
        kind: "label",
        labels,
        scopes: trackedScopes,
      };
      controlFrames.push(frame);
      try {
        visit(node.statement, scope, varScope);
        mergeSnapshotsIntoCurrent(trackedScopes, frame.breakSnapshots);
      } finally {
        controlFrames.pop();
        pendingLabels = prevLabels;
      }
      return CAP_NONE;
    }

    if (ts.isBreakStatement(node)) {
      const targetLabel = node.label ? node.label.text : null;
      for (let index = controlFrames.length - 1; index >= 0; index -= 1) {
        const frame = controlFrames[index];
        if (targetLabel) {
          if (frame.labels.includes(targetLabel)) {
            frame.breakSnapshots.push(snapshotScopes(frame.scopes));
            break;
          }
        } else if (frame.kind === "loop" || frame.kind === "switch") {
          frame.breakSnapshots.push(snapshotScopes(frame.scopes));
          break;
        }
      }
      return CAP_NONE;
    }

    if (ts.isContinueStatement(node)) {
      const targetLabel = node.label ? node.label.text : null;
      for (let index = controlFrames.length - 1; index >= 0; index -= 1) {
        const frame = controlFrames[index];
        if (frame.kind !== "loop") continue;
        if (!targetLabel || frame.labels.includes(targetLabel)) {
          frame.continueSnapshots.push(snapshotScopes(frame.scopes));
          break;
        }
      }
      return CAP_NONE;
    }

    if (ts.isSwitchStatement(node)) {
      const labels = consumePendingLabels();
      visit(node.expression, scope, varScope);
      visitSwitchCaseBlock(node.caseBlock, scope, varScope, labels);
      return CAP_NONE;
    }

    if (isFunctionLikeScopeNode(node)) {
      visitFunctionDeclarationOrExpression(node, scope, varScope, null);
      return CAP_NONE;
    }

    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      if (!hasDeclareModifier(node)) {
        visitClassLike(node, scope, varScope, null);
      }
      return CAP_NONE;
    }

    if (
      ts.isPropertyDeclaration(node) &&
      !hasDeclareModifier(node) &&
      !hasStaticModifier(node) &&
      node.initializer
    ) {
      visitInstancePropertyDeclaration(node, scope, varScope, null);
      return CAP_NONE;
    }

    if (ts.isBlock(node)) {
      const blockScope = createScope(scope);
      shadowDirectNonVariableDeclarations(node.statements, blockScope);
      shadowStatementLexicalBindings(node.statements, blockScope);
      registerHoistedFunctionDeclarations(node.statements, blockScope, varScope);
      visitStatementList(node.statements, blockScope, varScope);
      finalizeBlockDeferredEntries(blockScope);
      return CAP_NONE;
    }

    if (ts.isModuleBlock(node)) {
      const moduleScope = createScope(scope);
      shadowDirectNonVariableDeclarations(node.statements, moduleScope);
      shadowHoistedVarBindings(node, moduleScope);
      shadowStatementLexicalBindings(node.statements, moduleScope);
      registerHoistedFunctionDeclarations(node.statements, moduleScope, moduleScope);
      visitStatementList(node.statements, moduleScope, moduleScope);
      finalizeBlockDeferredEntries(moduleScope);
      return CAP_NONE;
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
        for (const [name, everMask] of tryFrame.everLoaders[index]) {
          const existing = afterTry[index].has(name)
            ? afterTry[index].get(name)
            : trackedScopes[index].declaredNames.has(name)
              ? CAP_NONE
              : resolveSnapshotMask(trackedScopes, afterTry, index + 1, name);
          afterTry[index].set(name, existing | everMask);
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
      return CAP_NONE;
    }

    if (ts.isCatchClause(node)) {
      const catchScope = createScope(scope);
      if (node.variableDeclaration) {
        addBindingNames(node.variableDeclaration.name, (name) => shadowBinding(catchScope, name));
        if (node.variableDeclaration.type) {
          visitTypeNode(node.variableDeclaration.type);
        }
        bindPatternFromValue(node.variableDeclaration.name, EMPTY_VALUE, catchScope, varScope, catchScope);
      }
      visit(node.block, catchScope, varScope);
      return CAP_NONE;
    }

    if (ts.isWhileStatement(node)) {
      const labels = consumePendingLabels();
      visit(node.expression, scope, varScope);
      const condStatic = evaluateStaticLiteral(node.expression, scope);
      if (condStatic.known && !condStatic.truthy) {
        visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
          visit(node.statement, clonedScope, clonedVarScope);
        });
        return CAP_NONE;
      }
      visitPossiblyZeroIterationLoop(
        scope,
        labels,
        () => {
          visit(node.statement, scope, varScope);
        },
        () => {
          visit(node.expression, scope, varScope);
        },
      );
      return CAP_NONE;
    }

    if (ts.isDoStatement(node)) {
      const labels = consumePendingLabels();
      visitDoWhileLoop(node, scope, varScope, labels);
      return CAP_NONE;
    }

    if (ts.isForStatement(node)) {
      const labels = consumePendingLabels();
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
        const condStatic = evaluateStaticLiteral(node.condition, loopScope);
        if (condStatic.known && !condStatic.truthy) {
          visitInIsolatedScope(loopScope, varScope, (clonedScope, clonedVarScope) => {
            visit(node.statement, clonedScope, clonedVarScope);
            if (node.incrementor) {
              visit(node.incrementor, clonedScope, clonedVarScope);
            }
          });
          return CAP_NONE;
        }
      }
      visitPossiblyZeroIterationLoop(
        loopScope,
        labels,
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
      return CAP_NONE;
    }

    if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      const labels = consumePendingLabels();
      const loopScope = createScope(scope);
      if (
        ts.isVariableDeclarationList(node.initializer) &&
        isBlockScopedDeclarationList(node.initializer)
      ) {
        shadowVariableDeclarationList(node.initializer, loopScope);
      }
      visit(node.expression, loopScope, varScope);
      visitPossiblyZeroIterationLoop(loopScope, labels, () => {
        if (ts.isVariableDeclarationList(node.initializer)) {
          const targetScope = isBlockScopedDeclarationList(node.initializer) ? loopScope : varScope;
          evaluateVariableDeclarationList(node.initializer, loopScope, varScope, targetScope);
        } else {
          assignDestructuringTarget(node.initializer, EMPTY_VALUE, loopScope, varScope);
        }
        visit(node.statement, loopScope, varScope);
      });
      return CAP_NONE;
    }

    ts.forEachChild(node, (child) => {
      visit(child, scope, varScope);
    });
    return CAP_NONE;
  }

  function visitSwitchCaseBlock(node, scope, varScope, labels) {
    const caseScope = createScope(scope);
    for (const clause of node.clauses) {
      shadowDirectNonVariableDeclarations(clause.statements, caseScope);
      shadowStatementLexicalBindings(clause.statements, caseScope);
      registerHoistedFunctionDeclarations(clause.statements, caseScope, varScope);
    }
    const trackedScopes = collectCurrentFunctionScopes(caseScope);
    const frame = {
      breakSnapshots: [],
      continueSnapshots: [],
      kind: "switch",
      labels,
      scopes: trackedScopes,
    };
    controlFrames.push(frame);
    try {
      for (const clause of node.clauses) {
        if (ts.isCaseClause(clause)) {
          visitConditionally(caseScope, () => visit(clause.expression, caseScope, varScope));
        }
        const beforeClause = snapshotScopes(trackedScopes);
        visitStatementList(clause.statements, caseScope, varScope);
        const afterClause = snapshotScopes(trackedScopes);
        mergeTrackedScopes(trackedScopes, beforeClause, beforeClause, afterClause);
      }
      mergeSnapshotsIntoCurrent(trackedScopes, frame.breakSnapshots);
      finalizeBlockDeferredEntries(caseScope);
    } finally {
      controlFrames.pop();
    }
  }

  function collectImportTypeSpecifiers(rootNode) {
    function walk(node) {
      if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteralLike(node.argument.literal)
      ) {
        recordSpecifier(node.argument.literal);
      } else if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
        recordSpecifier(node.moduleSpecifier);
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteralLike(node.moduleSpecifier)
      ) {
        recordSpecifier(node.moduleSpecifier);
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        node.moduleReference.expression &&
        ts.isStringLiteralLike(node.moduleReference.expression)
      ) {
        recordSpecifier(node.moduleReference.expression);
      }
      ts.forEachChild(node, (child) => {
        walk(child);
      });
    }

    walk(rootNode);
  }

  visitStatementList(sourceFile.statements, rootScope, rootScope);
  flushDeferredPool(rootDeferredPool, { accessorsOnly: false, includeUnescaped: true });
  collectImportTypeSpecifiers(sourceFile);
  return specifiers;
}

function createScope(parent, isFunctionBoundary = false, liveScope = null) {
  return {
    bindings: new Map(),
    declaredNames: new Set(),
    deferredByName: new Map(),
    deferredReassignVersion: 0,
    isFunctionBoundary,
    liveScope,
    loaderVersion: 0,
    parent,
  };
}

function cloneScopeChain(scope, varScope, propagateLoaderWidening) {
  const scopeMap = new Map();

  function cloneOne(original) {
    if (!original) return null;
    const cached = scopeMap.get(original);
    if (cached) return cached;
    const clonedDeferredByName = new Map();
    if (propagateLoaderWidening) {
      for (const [name, entries] of original.deferredByName) {
        clonedDeferredByName.set(name, new Set(entries));
      }
    }
    const cloned = {
      bindings: new Map(original.bindings),
      declaredNames: new Set(original.declaredNames),
      deferredByName: clonedDeferredByName,
      deferredReassignVersion: original.deferredReassignVersion,
      isFunctionBoundary: original.isFunctionBoundary,
      liveScope: propagateLoaderWidening ? (original.liveScope ?? original) : null,
      loaderVersion: original.loaderVersion,
      parent: null,
    };
    scopeMap.set(original, cloned);
    cloned.parent = cloneOne(original.parent);
    return cloned;
  }

  const clonedScope = cloneOne(scope);
  const clonedVarScope = varScope ? cloneOne(varScope) : clonedScope;
  return { clonedScope, clonedVarScope };
}

function setScopeBinding(scope, name, mask) {
  const prev = scope.bindings.get(name);
  const prevMask = prev ?? CAP_NONE;
  scope.bindings.set(name, mask);
  if (mask !== CAP_NONE && (prevMask & mask) !== mask) {
    scope.loaderVersion += 1;
    return true;
  }
  return false;
}

function declareScopeBinding(scope, name, mask) {
  scope.declaredNames.add(name);
  return setScopeBinding(scope, name, mask);
}

function shadowBinding(scope, name) {
  scope.declaredNames.add(name);
  scope.bindings.set(name, CAP_NONE);
}

function isLiveAncestorOrSelf(scope, targetLiveScope) {
  for (let current = scope; current; current = current.parent) {
    if (current === targetLiveScope || current.liveScope === targetLiveScope) {
      return true;
    }
  }
  return false;
}

function isStrictDescendantScope(scope, ancestor) {
  for (let current = scope?.parent; current; current = current.parent) {
    if (current === ancestor) {
      return true;
    }
  }
  return false;
}

function relinkScopeToLive(scope) {
  if (!scope) {
    return null;
  }
  if (scope.liveScope) {
    return scope.liveScope;
  }
  let current = scope;
  while (current.parent) {
    if (current.parent.liveScope) {
      current.parent = current.parent.liveScope;
      break;
    }
    current = current.parent;
  }
  return scope;
}

function computeDeferredSignature(entry) {
  let sig = "";
  for (let scope = entry.outerScope, index = 0; scope; scope = scope.parent, index += 1) {
    if (scope.deferredReassignVersion > 0) {
      sig += `${index}#${scope.deferredReassignVersion};`;
    }
    if (scope.bindings.size === 0) continue;
    const parts = [];
    for (const [name, mask] of scope.bindings) {
      if (
        mask !== CAP_NONE ||
        !scope.declaredNames.has(name) ||
        name === "require" ||
        name === "module"
      ) {
        parts.push(`${name}=${mask}`);
      }
    }
    if (parts.length > 0) {
      parts.sort();
      sig += `${index}:${parts.join(",")};`;
    }
  }
  return sig;
}

function findBindingScope(scope, name) {
  for (let current = scope; current; current = current.parent) {
    if (current.declaredNames.has(name)) {
      return current;
    }
  }
  return null;
}

function getCurrentFunctionBoundaryScope(scope) {
  for (let current = scope; current; current = current.parent) {
    if (current.isFunctionBoundary) {
      return current;
    }
  }
  return null;
}

function isUnshadowedAmbientIdentifier(rawNode, scope) {
  const node = unwrapExpression(rawNode);
  return ts.isIdentifier(node) && !findBindingScope(scope, node.text);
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

function resolveSnapshotMask(scopes, snapshots, startIndex, name) {
  for (let index = startIndex; index < scopes.length; index += 1) {
    const map = snapshots[index];
    if (map.has(name)) {
      return map.get(name);
    }
    if (scopes[index].declaredNames.has(name)) {
      return CAP_NONE;
    }
  }
  const outermost = scopes[scopes.length - 1];
  return resolveIdentifierExpressionMask(name, outermost?.parent ?? null);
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
      const hasA = mapA.has(key);
      const hasB = mapB.has(key);
      const isDeclaredHere = scope.declaredNames.has(key);
      const maskA = hasA
        ? mapA.get(key)
        : isDeclaredHere
          ? CAP_NONE
          : resolveSnapshotMask(scopes, branchA, index + 1, key);
      const maskB = hasB
        ? mapB.get(key)
        : isDeclaredHere
          ? CAP_NONE
          : resolveSnapshotMask(scopes, branchB, index + 1, key);
      const mergedMask = maskA | maskB;
      if (mergedMask !== CAP_NONE) {
        merged.set(key, mergedMask);
        const beforeMask = beforeMap.has(key)
          ? beforeMap.get(key)
          : isDeclaredHere
            ? CAP_NONE
            : resolveSnapshotMask(scopes, before, index + 1, key);
        if ((beforeMask & mergedMask) !== mergedMask) {
          scope.loaderVersion += 1;
          changedLoaderVersion = true;
        }
      } else if (hasA && hasB) {
        merged.set(key, CAP_NONE);
      }
    }
    scope.bindings = merged;
  }
  return changedLoaderVersion;
}

function resolveBindingMask(scope, name) {
  for (let current = scope; current; current = current.parent) {
    if (current.bindings.has(name)) {
      return current.bindings.get(name);
    }
  }
  return undefined;
}

function resolveIdentifierExpressionMask(name, scope) {
  const boundMask = resolveBindingMask(scope, name);
  if (boundMask === undefined) {
    if (name === "require") return CAP_REQUIRE;
    if (name === "module") return CAP_MODULE_OBJ;
    return CAP_NONE;
  }
  return boundMask;
}

function propertyMaskFor(targetMask, propertyName) {
  if (!targetMask || !propertyName) return CAP_NONE;
  let result = CAP_NONE;
  if ((targetMask & CAP_MODULE_OBJ) && propertyName === "require") {
    result |= CAP_REQUIRE;
  }
  if ((targetMask & CAP_REQUIRE) && propertyName === "resolve") {
    result |= CAP_REQUIRE_RESOLVE;
  }
  if ((targetMask & CAP_NODE_MODULE_NS) && propertyName === "createRequire") {
    result |= CAP_CREATE_REQUIRE;
  }
  return result;
}

function propertyValueFor(value, propertyName) {
  const fromProp = propertyName ? value.properties?.get(propertyName) : undefined;
  const derivedMask = propertyMaskFor(value.mask, propertyName);
  if (fromProp) {
    if (derivedMask === CAP_NONE || (fromProp.mask & derivedMask) === derivedMask) {
      return fromProp;
    }
    return {
      ...fromProp,
      mask: fromProp.mask | derivedMask,
    };
  }
  return derivedMask === CAP_NONE ? EMPTY_VALUE : { mask: derivedMask };
}

function elementValueFor(value, index) {
  if (value.elements && index < value.elements.length) {
    return value.elements[index];
  }
  return EMPTY_VALUE;
}

function mergeStructuredValues(a, b) {
  if (a === EMPTY_VALUE) return b;
  if (b === EMPTY_VALUE) return a;
  const mask = a.mask | b.mask;
  let elements;
  if (a.elements || b.elements) {
    const len = Math.max(a.elements?.length ?? 0, b.elements?.length ?? 0);
    elements = [];
    for (let index = 0; index < len; index += 1) {
      elements.push(mergeStructuredValues(elementValueFor(a, index), elementValueFor(b, index)));
    }
  }
  let properties;
  if (a.properties || b.properties) {
    properties = new Map();
    const keys = new Set([...(a.properties?.keys() ?? []), ...(b.properties?.keys() ?? [])]);
    for (const key of keys) {
      properties.set(
        key,
        mergeStructuredValues(a.properties?.get(key) ?? EMPTY_VALUE, b.properties?.get(key) ?? EMPTY_VALUE),
      );
    }
  }
  return {
    ...(elements ? { elements } : {}),
    mask,
    ...(properties ? { properties } : {}),
  };
}

function isLoaderCallMask(mask) {
  return Boolean(mask & LOADER_CALL_MASK);
}

function evaluateStaticLiteral(rawNode, scope) {
  const node = unwrapExpression(rawNode);

  if (node.kind === ts.SyntaxKind.TrueKeyword) {
    return { known: true, nullish: false, truthy: true };
  }
  if (node.kind === ts.SyntaxKind.FalseKeyword) {
    return { known: true, nullish: false, truthy: false };
  }
  if (node.kind === ts.SyntaxKind.NullKeyword) {
    return { known: true, nullish: true, truthy: false };
  }
  if (ts.isIdentifier(node) && node.text === "undefined" && !findBindingScope(scope, "undefined")) {
    return { known: true, nullish: true, truthy: false };
  }
  if (ts.isIdentifier(node) && node.text === "NaN" && !findBindingScope(scope, "NaN")) {
    return { known: true, nullish: false, truthy: false };
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return { known: true, nullish: false, truthy: node.text.length > 0 };
  }
  if (ts.isNumericLiteral(node)) {
    const num = Number(node.text);
    return { known: true, nullish: false, truthy: num !== 0 && !Number.isNaN(num) };
  }
  if (ts.isBigIntLiteral(node)) {
    const text = node.text.replace(/_/g, "").replace(/n$/i, "");
    try {
      return { known: true, nullish: false, truthy: BigInt(text) !== 0n };
    } catch {
      return { known: false, nullish: false, truthy: false };
    }
  }
  if (ts.isVoidExpression(node)) {
    return { known: true, nullish: true, truthy: false };
  }
  if (ts.isPrefixUnaryExpression(node)) {
    if (node.operator === ts.SyntaxKind.ExclamationToken) {
      const inner = evaluateStaticLiteral(node.operand, scope);
      if (inner.known) {
        return { known: true, nullish: false, truthy: !inner.truthy };
      }
    }
    if (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken) {
      const inner = unwrapExpression(node.operand);
      if (ts.isNumericLiteral(inner)) {
        const num = Number(inner.text);
        return { known: true, nullish: false, truthy: num !== 0 && !Number.isNaN(num) };
      }
    }
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (
      op === ts.SyntaxKind.AmpersandAmpersandToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.QuestionQuestionToken
    ) {
      const left = evaluateStaticLiteral(node.left, scope);
      if (!left.known) {
        return { known: false, nullish: false, truthy: false };
      }
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
        return left.truthy ? evaluateStaticLiteral(node.right, scope) : left;
      }
      if (op === ts.SyntaxKind.BarBarToken) {
        return left.truthy ? left : evaluateStaticLiteral(node.right, scope);
      }
      return left.nullish ? evaluateStaticLiteral(node.right, scope) : left;
    }
  }
  return { known: false, nullish: false, truthy: false };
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
          declareScopeBinding(scope, clause.name.text, CAP_NODE_MODULE_NS);
        } else {
          shadowBinding(scope, clause.name.text);
        }
      }

      const bindings = clause.namedBindings;
      if (!bindings) continue;
      if (ts.isNamespaceImport(bindings)) {
        if (isNodeModule) {
          declareScopeBinding(scope, bindings.name.text, CAP_NODE_MODULE_NS);
        } else {
          shadowBinding(scope, bindings.name.text);
        }
      } else if (ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          const importedName = element.propertyName ? element.propertyName.text : element.name.text;
          if (isNodeModule && importedName === "createRequire") {
            declareScopeBinding(scope, element.name.text, CAP_CREATE_REQUIRE);
          } else if (isNodeModule && importedName === "default") {
            declareScopeBinding(scope, element.name.text, CAP_NODE_MODULE_NS);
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
        declareScopeBinding(scope, statement.name.text, CAP_NODE_MODULE_NS);
      } else {
        shadowBinding(scope, statement.name.text);
      }
    }
  }
}

function hoistVarBinding(functionScope, paramScope, name) {
  if (functionScope.declaredNames.has(name)) {
    return;
  }
  if (paramScope && paramScope.declaredNames.has(name) && paramScope.bindings.has(name)) {
    const paramMask = paramScope.bindings.get(name);
    functionScope.declaredNames.add(name);
    functionScope.bindings.set(name, paramMask);
    if (paramMask !== CAP_NONE) {
      functionScope.loaderVersion += 1;
    }
    return;
  }
  shadowBinding(functionScope, name);
}

function shadowHoistedVarBindings(rootNode, functionScope, paramScope = null) {
  function walk(node) {
    if (node !== rootNode && isFunctionLikeScopeNode(node)) {
      return;
    }
    if (ts.isVariableStatement(node)) {
      if (hasDeclareModifier(node)) return;
      if (!isBlockScopedDeclarationList(node.declarationList)) {
        for (const declaration of node.declarationList.declarations) {
          addBindingNames(declaration.name, (name) => hoistVarBinding(functionScope, paramScope, name));
        }
      }
      return;
    }
    if (
      (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.initializer) &&
      !isBlockScopedDeclarationList(node.initializer)
    ) {
      for (const declaration of node.initializer.declarations) {
        addBindingNames(declaration.name, (name) => hoistVarBinding(functionScope, paramScope, name));
      }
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
