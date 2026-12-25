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
  let activeFinallyFrames = [];
  let controlFrames = [];
  let pendingLabels = [];
  let activeFunctionBoundaryScopes = [];
  let activeEvalStack = [];
  let currentTerminated = false;
  let uncalledFinalizationDepth = 0;
  const currentlyEvaluatingEntries = new Set();
  let globalLoaderVersion = 0;
  let deferredPoolChangeVersion = 0;

  function currentDeferredPool() {
    return activeDeferredPools[activeDeferredPools.length - 1];
  }

  function currentEvalFrame() {
    return activeEvalStack.length > 0 ? activeEvalStack[activeEvalStack.length - 1] : null;
  }

  function markActiveEvalFramesOpaque() {
    for (const frame of activeEvalStack) {
      if (frame.entry) {
        frame.entry.invokesOpaque = true;
      }
    }
  }

  function recordSpecifier(literalNode) {
    if (seenSpecifierNodes.has(literalNode)) {
      return;
    }
    seenSpecifierNodes.add(literalNode);
    specifiers.push(literalNode.text);
  }

  function setExactCallee(scope, name, entry) {
    const prev = scope.exactCallees.get(name) ?? null;
    if (activeTryFrames.length > 0 && prev !== entry) {
      for (const frame of activeTryFrames) {
        const scopeIndex = frame.scopes.indexOf(scope);
        if (scopeIndex !== -1) {
          frame.mutatedCallees[scopeIndex].add(name);
        }
      }
    }
    if (prev !== entry) {
      scope.exactCallees.set(name, entry);
      scope.deferredReassignVersion += 1;
    } else if (!scope.exactCallees.has(name)) {
      scope.exactCallees.set(name, entry);
    }
  }

  function clearExactCallee(scope, name) {
    setExactCallee(scope, name, null);
  }

  function invalidateExternalExactCallee(targetOuter, name) {
    if (!targetOuter.externallyMutatedCallees.has(name)) {
      targetOuter.externallyMutatedCallees.add(name);
      targetOuter.exactCallees.set(name, null);
      targetOuter.deferredReassignVersion += 1;
    }
  }

  function lookupExactCallee(scope, name) {
    const ownerScope = findBindingScope(scope, name);
    if (!ownerScope) {
      return null;
    }
    const liveOwner = ownerScope.liveScope ?? ownerScope;
    if (
      liveOwner.externallyMutatedCallees.has(name) ||
      ownerScope.externallyMutatedCallees.has(name)
    ) {
      return null;
    }
    return ownerScope.exactCallees.get(name) ?? null;
  }

  function resolveAssignedExactCallee(rawRhsNode, scope) {
    const unwrapped = unwrapExpression(rawRhsNode);
    if (isDeferredFunctionLikeNode(unwrapped)) {
      const entry = currentDeferredPool().get(unwrapped) ?? null;
      return isDirectDefiniteEligible(entry) ? entry : null;
    }
    if (ts.isIdentifier(unwrapped)) {
      const callee = lookupExactCallee(scope, unwrapped.text);
      return isDirectDefiniteEligible(callee) ? callee : null;
    }
    return null;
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

  function snapshotState(scopes, { forceNotTerminated = false } = {}) {
    const evalFrame = currentEvalFrame();
    return {
      outerWrites: evalFrame ? cloneOuterWritesMap(evalFrame.outerWrites) : null,
      scopeBindings: scopes.map((scope) => new Map(scope.bindings)),
      scopeCallees: scopes.map((scope) => new Map(scope.exactCallees)),
      terminated: forceNotTerminated ? false : currentTerminated,
    };
  }

  function restoreState(scopes, snapshot) {
    for (let index = 0; index < scopes.length; index += 1) {
      scopes[index].bindings = new Map(snapshot.scopeBindings[index]);
      scopes[index].exactCallees = new Map(snapshot.scopeCallees[index]);
    }
    const evalFrame = currentEvalFrame();
    if (evalFrame && snapshot.outerWrites) {
      evalFrame.outerWrites = cloneOuterWritesMap(snapshot.outerWrites);
    }
    currentTerminated = snapshot.terminated;
  }

  function mergeScopeCallees(scopes, beforeCallees, calleesA, calleesB) {
    for (let index = 0; index < scopes.length; index += 1) {
      const scope = scopes[index];
      const beforeMap = beforeCallees[index];
      const mapA = calleesA[index];
      const mapB = calleesB[index];
      const merged = new Map();
      const keys = new Set([...mapA.keys(), ...mapB.keys()]);
      for (const key of keys) {
        const a = mapA.get(key) ?? null;
        const b = mapB.get(key) ?? null;
        const nextVal = a !== null && a === b ? a : null;
        merged.set(key, nextVal);
        const prevVal = beforeMap.get(key) ?? null;
        if (nextVal !== prevVal) {
          scope.deferredReassignVersion += 1;
        }
      }
      scope.exactCallees = merged;
    }
  }

  function mergeTrackedState(scopes, before, branchA, branchB) {
    if (branchA.terminated && !branchB.terminated) {
      restoreState(scopes, branchB);
      return;
    }
    if (!branchA.terminated && branchB.terminated) {
      restoreState(scopes, branchA);
      return;
    }
    if (mergeScopes(scopes, before.scopeBindings, branchA.scopeBindings, branchB.scopeBindings)) {
      globalLoaderVersion += 1;
    }
    mergeScopeCallees(scopes, before.scopeCallees, branchA.scopeCallees, branchB.scopeCallees);
    const evalFrame = currentEvalFrame();
    if (evalFrame && branchA.outerWrites && branchB.outerWrites) {
      evalFrame.outerWrites = mergeOuterWritesMaps(branchA.outerWrites, branchB.outerWrites);
    }
    currentTerminated = branchA.terminated && branchB.terminated;
  }

  function mergeSnapshotsIntoCurrent(scopes, snapshots) {
    if (snapshots.length === 0) {
      return;
    }
    let startIndex = 0;
    if (currentTerminated) {
      restoreState(scopes, snapshots[0]);
      startIndex = 1;
    }
    for (let index = startIndex; index < snapshots.length; index += 1) {
      const snap = snapshots[index];
      const current = snapshotState(scopes);
      mergeTrackedState(scopes, current, current, snap);
    }
  }

  function visitConditionally(scope, evaluate) {
    const trackedScopes = collectCurrentFunctionScopes(scope);
    const before = snapshotState(trackedScopes);
    const result = evaluate();
    const after = snapshotState(trackedScopes);
    mergeTrackedState(trackedScopes, before, before, after);
    return result;
  }

  function visitInIsolatedScope(scope, varScope, evaluate) {
    const { clonedScope, clonedVarScope } = cloneScopeChain(scope, varScope, false);
    const isolatedPool = new Map();
    const savedPools = activeDeferredPools;
    const savedTryFrames = activeTryFrames;
    const savedFinallyFrames = activeFinallyFrames;
    const savedControlFrames = controlFrames;
    const savedLabels = pendingLabels;
    const savedFunctionBoundaryScopes = activeFunctionBoundaryScopes;
    const savedEvalStack = activeEvalStack;
    const savedTerminated = currentTerminated;
    activeDeferredPools = [isolatedPool];
    activeTryFrames = [];
    activeFinallyFrames = [];
    controlFrames = [];
    pendingLabels = [];
    activeFunctionBoundaryScopes = [];
    activeEvalStack = [];
    currentTerminated = false;
    try {
      const result = evaluate(clonedScope, clonedVarScope);
      flushDeferredPool(isolatedPool, { accessorsOnly: false, includeUnescaped: true });
      return result;
    } finally {
      activeDeferredPools = savedPools;
      activeTryFrames = savedTryFrames;
      activeFinallyFrames = savedFinallyFrames;
      controlFrames = savedControlFrames;
      pendingLabels = savedLabels;
      activeFunctionBoundaryScopes = savedFunctionBoundaryScopes;
      activeEvalStack = savedEvalStack;
      currentTerminated = savedTerminated;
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
      isDirectIife = false,
      ownerBinding = null,
    } = options;
    const pool = currentDeferredPool();
    let entry = pool.get(node);
    if (!entry) {
      entry = {
        escaped,
        evaluatedLoaderVersionBySig: new Map(),
        evaluatedOuterWrites: new Map(),
        evaluatedPoolVersionBySig: new Map(),
        evaluatedSignatures: new Set(),
        hasTransientLoader: false,
        invokesOpaque: false,
        isAccessor,
        isDirectIife,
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

  function getEffectiveOuterBinding(targetLiveScope, name, isDirectCall) {
    let accum = CAP_NONE;
    for (let index = activeEvalStack.length - 1; index >= 0; index -= 1) {
      const frame = activeEvalStack[index];
      const entry = frame.outerWrites.get(targetLiveScope)?.get(name);
      if (entry) {
        if (entry.definite && (isDirectCall || frame.isDirectCall)) {
          return accum | entry.mask;
        }
        accum |= entry.mask;
      }
    }
    if (targetLiveScope.bindings.has(name)) {
      return accum | targetLiveScope.bindings.get(name);
    }
    return accum !== CAP_NONE ? accum : undefined;
  }

  function computeEffectiveDeferredSignature(entry, isDirectCall) {
    let sig = "";
    for (let scope = entry.outerScope, index = 0; scope; scope = scope.parent, index += 1) {
      if (scope.deferredReassignVersion > 0) {
        sig += `${index}#${scope.deferredReassignVersion};`;
      }
      const live = scope.liveScope ?? scope;
      const names = new Set(scope.bindings.keys());
      for (const frame of activeEvalStack) {
        const outerMap = frame.outerWrites.get(live);
        if (!outerMap) continue;
        for (const name of outerMap.keys()) {
          if (scope.declaredNames.has(name)) {
            names.add(name);
          }
        }
      }
      if (names.size === 0) continue;
      const parts = [];
      for (const name of names) {
        let mask;
        if (scope.declaredNames.has(name)) {
          mask =
            getEffectiveOuterBinding(live, name, isDirectCall) ??
            scope.bindings.get(name) ??
            CAP_NONE;
        } else {
          const declOwner = findBindingScope(scope, name);
          const declLive = declOwner ? (declOwner.liveScope ?? declOwner) : null;
          mask = declLive
            ? (getEffectiveOuterBinding(declLive, name, isDirectCall) ??
              scope.bindings.get(name) ??
              CAP_NONE)
            : (scope.bindings.get(name) ?? CAP_NONE);
        }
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

  function syncClonedScopeChainWithActiveWrites(clonedScope, isDirectCall) {
    for (let scope = clonedScope; scope; scope = scope.parent) {
      const live = scope.liveScope;
      if (!live) continue;
      for (const name of scope.declaredNames) {
        const eff = getEffectiveOuterBinding(live, name, isDirectCall);
        if (eff !== undefined) {
          scope.bindings.set(name, eff);
        }
      }
      for (const name of Array.from(scope.bindings.keys())) {
        if (scope.declaredNames.has(name)) continue;
        const declOwner = findBindingScope(scope, name);
        const declLive = declOwner ? (declOwner.liveScope ?? declOwner) : null;
        if (!declLive) continue;
        const eff = getEffectiveOuterBinding(declLive, name, isDirectCall);
        if (eff !== undefined) {
          scope.bindings.set(name, eff);
        }
      }
    }
  }

  function recordCurrentOuterWrite(evalFrame, targetOuter, name, assignedMask, definite) {
    if (activeTryFrames.length > 0) {
      const prevMask = getEffectiveOuterBinding(targetOuter, name, true) ?? CAP_NONE;
      for (const frame of activeTryFrames) {
        widenEverOuterWrites(frame.everOuterWrites, targetOuter, name, assignedMask);
        if (prevMask !== CAP_NONE && (assignedMask & prevMask) !== prevMask) {
          widenEverOuterWrites(frame.everOuterWrites, targetOuter, name, prevMask);
        }
      }
    }
    setOuterWriteEntry(evalFrame.outerWrites, targetOuter, name, assignedMask, definite);
    widenEverOuterWrites(evalFrame.everOuterWrites, targetOuter, name, assignedMask);
  }

  function recordReturnSnapshot() {
    if (activeFinallyFrames.length > 0) {
      const finallyFrame = activeFinallyFrames[activeFinallyFrames.length - 1];
      finallyFrame.returnSnapshots.push(
        snapshotState(finallyFrame.scopes, { forceNotTerminated: true }),
      );
      return;
    }
    const evalFrame = currentEvalFrame();
    if (evalFrame) {
      evalFrame.returnOuterWritesSnapshots.push(cloneOuterWritesMap(evalFrame.outerWrites));
    }
  }

  function recordSuspensionSnapshot() {
    const evalFrame = currentEvalFrame();
    if (evalFrame) {
      evalFrame.returnOuterWritesSnapshots.push(cloneOuterWritesMap(evalFrame.outerWrites));
    }
  }

  function recordJumpOutSnapshot(targetFrame, kind) {
    const targetDepth = controlFrames.indexOf(targetFrame);
    for (let index = activeFinallyFrames.length - 1; index >= 0; index -= 1) {
      const finallyFrame = activeFinallyFrames[index];
      if (targetDepth < finallyFrame.controlFrameDepth) {
        finallyFrame.pendingJumps.push({
          kind,
          snapshot: snapshotState(finallyFrame.scopes, { forceNotTerminated: true }),
          targetFrame,
        });
        return;
      }
    }
    const snap = snapshotState(targetFrame.scopes, { forceNotTerminated: true });
    if (kind === "break") {
      targetFrame.breakSnapshots.push(snap);
    } else {
      targetFrame.continueSnapshots.push(snap);
    }
  }

  function finalizeEvalFrameSummary(evalFrame) {
    const exitMaps = [...evalFrame.returnOuterWritesSnapshots];
    if (!currentTerminated) {
      exitMaps.push(evalFrame.outerWrites);
    }
    const hasNormalExit = exitMaps.length > 0;
    let merged = null;
    if (hasNormalExit) {
      merged = exitMaps[0];
      for (let index = 1; index < exitMaps.length; index += 1) {
        merged = mergeOuterWritesMaps(merged, exitMaps[index]);
      }
    }
    const summary = new Map();
    const targets = new Set([
      ...(merged?.keys() ?? []),
      ...evalFrame.everOuterWrites.keys(),
    ]);
    for (const targetOuter of targets) {
      const mergedInner = merged?.get(targetOuter);
      const everInner = evalFrame.everOuterWrites.get(targetOuter);
      const names = new Set([
        ...(mergedInner?.keys() ?? []),
        ...(everInner?.keys() ?? []),
      ]);
      let summaryInner = null;
      for (const name of names) {
        const mergedEntry = mergedInner?.get(name);
        const everMask = everInner?.get(name) ?? CAP_NONE;
        const mask = hasNormalExit ? (mergedEntry?.mask ?? CAP_NONE) : everMask;
        const definite = hasNormalExit ? (mergedEntry?.definite ?? false) : false;
        if (definite || mask !== CAP_NONE || everMask !== CAP_NONE) {
          if (!summaryInner) {
            summaryInner = new Map();
          }
          summaryInner.set(name, { definite, everMask, mask });
        }
      }
      if (summaryInner && summaryInner.size > 0) {
        summary.set(targetOuter, summaryInner);
      }
    }
    return summary;
  }

  function findScopeMatchingTargetOuterInCurrentFunction(callerScope, targetOuter, name) {
    for (let current = callerScope; current; current = current.parent) {
      if (
        (current === targetOuter || current.liveScope === targetOuter) &&
        current.declaredNames.has(name)
      ) {
        return current;
      }
      if (current.isFunctionBoundary) {
        return null;
      }
    }
    return null;
  }

  function recordTryFrameEverLoaderForTarget(
    targetOuter,
    name,
    ownerInCaller,
    overlayScope,
    everMask,
  ) {
    if (everMask === CAP_NONE || activeTryFrames.length === 0) {
      return;
    }
    for (const frame of activeTryFrames) {
      widenEverOuterWrites(frame.everOuterWrites, targetOuter, name, everMask);
      if (ownerInCaller) {
        const scopeIndex = frame.scopes.indexOf(ownerInCaller);
        if (scopeIndex !== -1) {
          const existing = frame.everLoaders[scopeIndex].get(name) ?? CAP_NONE;
          frame.everLoaders[scopeIndex].set(name, existing | everMask);
        }
      } else if (overlayScope) {
        const scopeIndex = frame.scopes.indexOf(overlayScope);
        if (scopeIndex !== -1) {
          const existing = frame.everLoaders[scopeIndex].get(name) ?? CAP_NONE;
          frame.everLoaders[scopeIndex].set(name, existing | everMask);
        }
      }
    }
  }

  function applyOuterWriteSummary(summary, callerScope, isDirectUnconditional) {
    if (!summary || summary.size === 0) {
      return false;
    }
    if (uncalledFinalizationDepth > 0 && !callerScope) {
      return false;
    }
    const versionBefore = globalLoaderVersion;
    const callerEvalFrame = currentEvalFrame();

    for (const [targetOuter, nameMap] of summary) {
      for (const [name, writeInfo] of nameMap) {
        const { definite, everMask, mask } = writeInfo;
        const applyDefinite = isDirectUnconditional && definite;
        const combinedEver = everMask | mask;

        if (!callerScope) {
          if (mask !== CAP_NONE) {
            const prevOuter = targetOuter.bindings.get(name) ?? CAP_NONE;
            setBinding(targetOuter, name, prevOuter | mask);
          }
          continue;
        }

        const ownerInCaller = findScopeMatchingTargetOuterInCurrentFunction(
          callerScope,
          targetOuter,
          name,
        );
        let overlayScope = null;
        if (!ownerInCaller) {
          const boundaryScope = getCurrentFunctionBoundaryScope(callerScope);
          if (boundaryScope && !boundaryScope.declaredNames.has(name)) {
            const activeOwner = findBindingScope(boundaryScope, name);
            if (activeOwner && (activeOwner.liveScope ?? activeOwner) === targetOuter) {
              overlayScope = boundaryScope;
            }
          }
        }

        if (combinedEver !== CAP_NONE) {
          if (callerEvalFrame && isLiveAncestorOrSelf(callerEvalFrame.outerScope, targetOuter)) {
            widenEverOuterWrites(callerEvalFrame.everOuterWrites, targetOuter, name, combinedEver);
          }
          recordTryFrameEverLoaderForTarget(
            targetOuter,
            name,
            ownerInCaller,
            overlayScope,
            combinedEver,
          );
        }

        if (ownerInCaller) {
          if (applyDefinite) {
            setBinding(ownerInCaller, name, mask);
          } else if (mask !== CAP_NONE) {
            const prev = ownerInCaller.bindings.get(name) ?? CAP_NONE;
            setBinding(ownerInCaller, name, prev | mask);
          }
        } else if (callerEvalFrame && isLiveAncestorOrSelf(callerEvalFrame.outerScope, targetOuter)) {
          if (activeTryFrames.length > 0 && applyDefinite) {
            const prevOuter = getEffectiveOuterBinding(targetOuter, name, true) ?? CAP_NONE;
            if (prevOuter !== CAP_NONE && (mask & prevOuter) !== prevOuter) {
              recordTryFrameEverLoaderForTarget(targetOuter, name, null, overlayScope, prevOuter);
            }
          }
          setOuterWriteEntry(callerEvalFrame.outerWrites, targetOuter, name, mask, applyDefinite);
          if (overlayScope) {
            if (applyDefinite) {
              setBinding(overlayScope, name, mask);
            } else if (mask !== CAP_NONE) {
              const prev = overlayScope.bindings.has(name)
                ? overlayScope.bindings.get(name)
                : resolveIdentifierExpressionMask(name, overlayScope.parent);
              setBinding(overlayScope, name, prev | mask);
            }
          }
        } else if (mask !== CAP_NONE) {
          const prevForeign = targetOuter.bindings.get(name) ?? CAP_NONE;
          setBinding(targetOuter, name, prevForeign | mask);
        }
      }
    }
    return globalLoaderVersion !== versionBefore;
  }

  function handleRecursiveEntryCall(targetEntry, callerScope) {
    const callerEvalFrame = currentEvalFrame();
    if (callerEvalFrame) {
      for (const nameMap of callerEvalFrame.outerWrites.values()) {
        for (const [name, entry] of nameMap) {
          if (entry.definite) {
            nameMap.set(name, { definite: false, mask: entry.mask });
          }
        }
      }
    }
    let targetFrame = null;
    for (let index = activeEvalStack.length - 1; index >= 0; index -= 1) {
      if (activeEvalStack[index].entry === targetEntry) {
        targetFrame = activeEvalStack[index];
        break;
      }
    }
    if (!targetFrame) {
      return;
    }
    const partialSummary = new Map();
    const targets = new Set([
      ...targetFrame.outerWrites.keys(),
      ...targetFrame.everOuterWrites.keys(),
    ]);
    for (const targetOuter of targets) {
      const curInner = targetFrame.outerWrites.get(targetOuter);
      const everInner = targetFrame.everOuterWrites.get(targetOuter);
      const names = new Set([
        ...(curInner?.keys() ?? []),
        ...(everInner?.keys() ?? []),
      ]);
      let inner = null;
      for (const name of names) {
        const mask =
          (curInner?.get(name)?.mask ?? CAP_NONE) | (everInner?.get(name) ?? CAP_NONE);
        if (mask !== CAP_NONE) {
          if (!inner) {
            inner = new Map();
          }
          inner.set(name, { definite: false, everMask: mask, mask });
        }
      }
      if (inner && inner.size > 0) {
        partialSummary.set(targetOuter, inner);
      }
    }
    if (partialSummary.size > 0) {
      applyOuterWriteSummary(partialSummary, callerScope, false);
    }
  }

  function runUncalledFinalization(evaluate) {
    const savedBoundaryScopes = activeFunctionBoundaryScopes;
    const savedEvalStack = activeEvalStack;
    const savedTryFrames = activeTryFrames;
    const savedFinallyFrames = activeFinallyFrames;
    const savedControlFrames = controlFrames;
    const savedLabels = pendingLabels;
    const savedTerminated = currentTerminated;
    activeFunctionBoundaryScopes = [];
    activeEvalStack = [];
    activeTryFrames = [];
    activeFinallyFrames = [];
    controlFrames = [];
    pendingLabels = [];
    currentTerminated = false;
    uncalledFinalizationDepth += 1;
    try {
      return evaluate();
    } finally {
      uncalledFinalizationDepth -= 1;
      activeFunctionBoundaryScopes = savedBoundaryScopes;
      activeEvalStack = savedEvalStack;
      activeTryFrames = savedTryFrames;
      activeFinallyFrames = savedFinallyFrames;
      controlFrames = savedControlFrames;
      pendingLabels = savedLabels;
      currentTerminated = savedTerminated;
    }
  }

  function evaluateDeferredEntry(entry, options = {}) {
    const { callerScope = null, isDirectCall = false } = options;
    if (currentlyEvaluatingEntries.has(entry)) {
      handleRecursiveEntryCall(entry, callerScope);
      return false;
    }
    const signature = computeEffectiveDeferredSignature(entry, isDirectCall);
    const isDirectUnconditional = isDirectCall && isDirectDefiniteEligible(entry);
    const needsTransientOpaqueRerun =
      isDirectCall &&
      entry.invokesOpaque &&
      entry.hasTransientLoader &&
      (entry.evaluatedPoolVersionBySig.get(signature) !== deferredPoolChangeVersion ||
        entry.evaluatedLoaderVersionBySig.get(signature) !== globalLoaderVersion);
    const canUseCache = entry.evaluatedSignatures.has(signature) && !needsTransientOpaqueRerun;
    if (canUseCache) {
      if (entry.invokesOpaque) {
        markActiveEvalFramesOpaque();
      }
      const cachedSummary = entry.evaluatedOuterWrites.get(signature);
      let changed = false;
      if (cachedSummary && cachedSummary.size > 0) {
        changed = applyOuterWriteSummary(cachedSummary, callerScope, isDirectUnconditional);
      }
      if (isDirectCall && entry.invokesOpaque && !entry.hasTransientLoader) {
        flushInvocationTargets(null, { callerScope });
      }
      return changed;
    }

    entry.evaluatedSignatures.add(signature);
    currentlyEvaluatingEntries.add(entry);

    const { clonedScope, clonedVarScope } = cloneScopeChain(
      entry.outerScope,
      entry.outerVarScope,
      true,
    );
    syncClonedScopeChainWithActiveWrites(clonedScope, isDirectCall);

    const parentDirect =
      activeEvalStack.length === 0 || activeEvalStack[activeEvalStack.length - 1].isDirectCall;
    const evalFrame = {
      entry,
      everOuterWrites: new Map(),
      isDirectCall: isDirectCall && parentDirect,
      outerScope: clonedScope,
      outerWrites: new Map(),
      returnOuterWritesSnapshots: [],
    };
    activeEvalStack.push(evalFrame);
    const localPool = new Map();
    const savedTryFrames = activeTryFrames;
    const savedFinallyFrames = activeFinallyFrames;
    const savedControlFrames = controlFrames;
    const savedLabels = pendingLabels;
    const savedTerminated = currentTerminated;
    activeDeferredPools.push(localPool);
    activeTryFrames = [];
    activeFinallyFrames = [];
    controlFrames = [];
    pendingLabels = [];
    currentTerminated = false;

    let finalSummary = null;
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
      finalSummary = finalizeEvalFrameSummary(evalFrame);
      if (evalFrame.everOuterWrites.size > 0) {
        entry.hasTransientLoader = true;
      }
      entry.evaluatedOuterWrites.set(signature, finalSummary);
      entry.evaluatedPoolVersionBySig.set(signature, deferredPoolChangeVersion);
      entry.evaluatedLoaderVersionBySig.set(signature, globalLoaderVersion);

      promoteEscapedDeferredEntries(localPool, clonedScope);
      runUncalledFinalization(() => {
        flushDeferredPool(localPool, { accessorsOnly: false, includeUnescaped: true });
      });
      promoteEscapedDeferredEntries(localPool, clonedScope);
    } finally {
      activeEvalStack.pop();
      activeDeferredPools.pop();
      activeTryFrames = savedTryFrames;
      activeFinallyFrames = savedFinallyFrames;
      controlFrames = savedControlFrames;
      pendingLabels = savedLabels;
      currentTerminated = savedTerminated;
      currentlyEvaluatingEntries.delete(entry);
    }

    if (finalSummary && finalSummary.size > 0) {
      applyOuterWriteSummary(finalSummary, callerScope, isDirectUnconditional);
    }
    return true;
  }

  function flushDeferredEntriesIterable(
    entries,
    { accessorsOnly = false, callerScope = null, includeUnescaped = false } = {},
  ) {
    let ranAny = false;
    for (const entry of entries) {
      if (entry.isDirectIife && !entry.escaped) {
        continue;
      }
      if (!includeUnescaped && !entry.escaped) {
        continue;
      }
      if (accessorsOnly && !entry.isAccessor) {
        continue;
      }
      if (evaluateDeferredEntry(entry, { callerScope, isDirectCall: false })) {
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

  function flushInvocationTargets(
    directEntries = null,
    { accessorsOnly = false, callerScope = null } = {},
  ) {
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
          if (evaluateDeferredEntry(entry, { callerScope, isDirectCall: false })) {
            ranAny = true;
          }
        }
      }
      for (let index = activeDeferredPools.length - 1; index >= 0; index -= 1) {
        const pool = activeDeferredPools[index];
        if (
          flushDeferredEntriesIterable(Array.from(pool.values()), {
            accessorsOnly,
            callerScope,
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
          if (
            !entry.escaped &&
            evaluateDeferredEntry(entry, { callerScope: null, isDirectCall: false })
          ) {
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
        const entry = registerDeferredEntry(statement, "function", scope, varScope, {
          escaped: false,
          ownerBinding: { name: statement.name.text, scope },
        });
        setExactCallee(scope, statement.name.text, isDirectDefiniteEligible(entry) ? entry : null);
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
        const beforePass = snapshotState(trackedScopes);
        const versionBeforePass = globalLoaderVersion;
        if (pass > 0 && runConditionAfterBody) {
          runConditionAfterBody();
        }
        runBody();
        if (frame.continueSnapshots.length > 0) {
          mergeSnapshotsIntoCurrent(trackedScopes, frame.continueSnapshots);
          frame.continueSnapshots = [];
        }
        const afterPass = snapshotState(trackedScopes);
        mergeTrackedState(trackedScopes, beforePass, beforePass, afterPass);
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
      if (!currentTerminated) {
        visit(node.expression, scope, varScope);
        const condStatic = evaluateStaticLiteral(node.expression, scope);
        if (!(condStatic.known && !condStatic.truthy)) {
          let shouldRunBackEdge = globalLoaderVersion !== versionBeforePass1;
          const maxBackEdgePasses = 4;
          for (let pass = 0; pass < maxBackEdgePasses && shouldRunBackEdge; pass += 1) {
            const beforePass = snapshotState(trackedScopes);
            const versionBeforePass = globalLoaderVersion;
            visit(node.statement, scope, varScope);
            if (frame.continueSnapshots.length > 0) {
              mergeSnapshotsIntoCurrent(trackedScopes, frame.continueSnapshots);
              frame.continueSnapshots = [];
            }
            if (!currentTerminated) {
              visit(node.expression, scope, varScope);
            }
            const afterPass = snapshotState(trackedScopes);
            mergeTrackedState(trackedScopes, beforePass, beforePass, afterPass);
            shouldRunBackEdge = globalLoaderVersion !== versionBeforePass;
          }
        }
      } else {
        visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
          visit(node.expression, clonedScope, clonedVarScope);
        });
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
      if (currentTerminated) {
        visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
          visit(statement, clonedScope, clonedVarScope);
        });
      } else {
        visit(statement, scope, varScope);
      }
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
      recordSuspensionSnapshot();
      markActiveEvalFramesOpaque();
      flushInvocationTargets(null, { callerScope: scope });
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
          const assignedCallee = resolveAssignedExactCallee(current.right, scope);
          assignIdentifier(leftTarget.text, rhsValue.mask, scope, {
            exactCallee: assignedCallee,
          });
          return rhsValue;
        }
        if (ts.isObjectLiteralExpression(leftTarget) || ts.isArrayLiteralExpression(leftTarget)) {
          const rhsValue = evaluateStructuredRhs(current.right, scope, varScope);
          if (ts.isObjectLiteralExpression(leftTarget)) {
            markActiveEvalFramesOpaque();
            flushInvocationTargets(null, { accessorsOnly: true, callerScope: scope });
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
      const before = snapshotState(trackedScopes);
      const whenTrueValue = evaluateStructuredRhs(current.whenTrue, scope, varScope, ownerBinding);
      const thenAfter = snapshotState(trackedScopes);
      restoreState(trackedScopes, before);
      const whenFalseValue = evaluateStructuredRhs(current.whenFalse, scope, varScope, ownerBinding);
      const elseAfter = snapshotState(trackedScopes);
      mergeTrackedState(trackedScopes, before, thenAfter, elseAfter);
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

  function declareBinding(scope, name, mask, exactCallee = null) {
    scope.declaredNames.add(name);
    setBinding(scope, name, mask);
    setExactCallee(scope, name, exactCallee);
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
          const initCallee = resolveAssignedExactCallee(declaration.initializer, evalScope);
          declareBinding(targetScope, declaration.name.text, initMask, initCallee);
        } else {
          const initValue = evaluateStructuredRhs(declaration.initializer, evalScope, varScope);
          if (ts.isObjectBindingPattern(declaration.name)) {
            markActiveEvalFramesOpaque();
            flushInvocationTargets(null, { accessorsOnly: true, callerScope: evalScope });
          }
          bindPatternFromValue(declaration.name, initValue, evalScope, varScope, targetScope);
        }
      } else if (!ts.isIdentifier(declaration.name)) {
        bindPatternFromValue(declaration.name, EMPTY_VALUE, evalScope, varScope, targetScope);
      } else if (isBlockScopedDeclarationList(declarationList)) {
        clearExactCallee(targetScope, declaration.name.text);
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

  function assignIdentifier(
    name,
    assignedMask,
    scope,
    { conditional = false, exactCallee = null } = {},
  ) {
    const ownerScope = findBindingScope(scope, name);
    if (!ownerScope) {
      return;
    }
    if (isWithinCurrentFunction(scope, ownerScope)) {
      if (conditional) {
        clearExactCallee(ownerScope, name);
        const prev = ownerScope.bindings.get(name) ?? CAP_NONE;
        setBinding(ownerScope, name, prev | assignedMask);
      } else {
        setExactCallee(ownerScope, name, exactCallee);
        setBinding(ownerScope, name, assignedMask);
      }
      return;
    }
    const targetOuter = ownerScope.liveScope ?? ownerScope;
    invalidateExternalExactCallee(targetOuter, name);
    const overlayScope = getCurrentFunctionBoundaryScope(scope) ?? scope;
    if (conditional) {
      const prev = overlayScope.bindings.has(name)
        ? overlayScope.bindings.get(name)
        : resolveIdentifierExpressionMask(name, overlayScope.parent);
      setBinding(overlayScope, name, prev | assignedMask);
    } else {
      setBinding(overlayScope, name, assignedMask);
    }
    const evalFrame = currentEvalFrame();
    if (evalFrame && isLiveAncestorOrSelf(evalFrame.outerScope, targetOuter)) {
      recordCurrentOuterWrite(evalFrame, targetOuter, name, assignedMask, !conditional);
    } else if (assignedMask !== CAP_NONE && ownerScope.liveScope) {
      const prev = targetOuter.bindings.get(name) ?? CAP_NONE;
      setBinding(targetOuter, name, prev | assignedMask);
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
    isDirectIife = false,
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
        const parentDirect =
          activeEvalStack.length === 0 || activeEvalStack[activeEvalStack.length - 1].isDirectCall;
        const staticEvalFrame = {
          entry: null,
          everOuterWrites: new Map(),
          isDirectCall: parentDirect,
          outerScope: scope,
          outerWrites: new Map(),
          returnOuterWritesSnapshots: [],
        };
        const savedTryFrames = activeTryFrames;
        const savedFinallyFrames = activeFinallyFrames;
        const savedControlFrames = controlFrames;
        const savedLabels = pendingLabels;
        const savedTerminated = currentTerminated;
        activeEvalStack.push(staticEvalFrame);
        activeTryFrames = [];
        activeFinallyFrames = [];
        controlFrames = [];
        pendingLabels = [];
        currentTerminated = false;
        let staticSummary = null;
        try {
          visitFunctionLikeBody(node, scope, varScope);
          staticSummary = finalizeEvalFrameSummary(staticEvalFrame);
        } finally {
          activeEvalStack.pop();
          activeTryFrames = savedTryFrames;
          activeFinallyFrames = savedFinallyFrames;
          controlFrames = savedControlFrames;
          pendingLabels = savedLabels;
          currentTerminated = savedTerminated;
        }
        if (staticSummary && staticSummary.size > 0) {
          applyOuterWriteSummary(staticSummary, scope, true);
        }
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
      isDirectIife,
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
        if (ts.isObjectBindingPattern(parameter.name)) {
          markActiveEvalFramesOpaque();
          flushInvocationTargets(null, { accessorsOnly: true, callerScope: paramScope });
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
      recordSuspensionSnapshot();
      markActiveEvalFramesOpaque();
      flushInvocationTargets(null, { callerScope: scope });
      return innerMask;
    }

    if (ts.isYieldExpression(node)) {
      if (node.expression) {
        visit(node.expression, scope, varScope);
      }
      recordSuspensionSnapshot();
      markActiveEvalFramesOpaque();
      flushInvocationTargets(null, { callerScope: scope });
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
        markActiveEvalFramesOpaque();
        flushInvocationTargets(null, { accessorsOnly: true, callerScope: scope });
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
        markActiveEvalFramesOpaque();
        flushInvocationTargets(null, { accessorsOnly: true, callerScope: scope });
      }
      return resultMask;
    }

    if (ts.isCallExpression(node)) {
      const unwrappedCallee = unwrapExpression(node.expression);
      let calleeMask = CAP_NONE;
      let directEntries = null;
      let exactEntry = null;

      if (unwrappedCallee.kind === ts.SyntaxKind.ImportKeyword) {
        calleeMask = CAP_DYNAMIC_IMPORT;
      } else if (ts.isIdentifier(unwrappedCallee)) {
        directEntries = lookupDeferredEntries(scope, unwrappedCallee.text);
        exactEntry = lookupExactCallee(scope, unwrappedCallee.text);
        calleeMask = resolveIdentifierExpressionMask(unwrappedCallee.text, scope);
      } else if (isDeferredFunctionLikeNode(unwrappedCallee)) {
        const isSyncDirectIife =
          !ts.isOptionalChain(node) && !isAsyncOrGeneratorFunction(unwrappedCallee);
        visitFunctionDeclarationOrExpression(
          unwrappedCallee,
          scope,
          varScope,
          null,
          true,
          true,
        );
        const iifeEntry = currentDeferredPool().get(unwrappedCallee) ?? null;
        if (iifeEntry) {
          directEntries = new Set([iifeEntry]);
          if (isSyncDirectIife) {
            exactEntry = iifeEntry;
          }
        }
      } else if (
        ts.isPropertyAccessExpression(unwrappedCallee) &&
        ts.isIdentifier(unwrapExpression(unwrappedCallee.expression))
      ) {
        const baseIdent = unwrapExpression(unwrappedCallee.expression);
        directEntries = lookupDeferredEntries(scope, baseIdent.text);
        const baseMask = resolveIdentifierExpressionMask(baseIdent.text, scope);
        calleeMask = propertyMaskFor(baseMask, unwrappedCallee.name.text);
        if (!isUnshadowedAmbientIdentifier(baseIdent, scope)) {
          markActiveEvalFramesOpaque();
          flushInvocationTargets(directEntries, { accessorsOnly: true, callerScope: scope });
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
          markActiveEvalFramesOpaque();
          flushInvocationTargets(directEntries, { accessorsOnly: true, callerScope: scope });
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

      const isDirectUnconditionalCall =
        !ts.isOptionalChain(node) && isDirectDefiniteEligible(exactEntry);
      if (isDirectUnconditionalCall) {
        evaluateDeferredEntry(exactEntry, {
          callerScope: scope,
          isDirectCall: true,
        });
      } else {
        markActiveEvalFramesOpaque();
        flushInvocationTargets(directEntries, { callerScope: scope });
      }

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
      markActiveEvalFramesOpaque();
      flushInvocationTargets(null, { callerScope: scope });
      return CAP_NONE;
    }

    if (ts.isTaggedTemplateExpression(node)) {
      const unwrappedTag = unwrapExpression(node.tag);
      let directEntries = null;
      let exactEntry = null;
      if (ts.isIdentifier(unwrappedTag)) {
        directEntries = lookupDeferredEntries(scope, unwrappedTag.text);
        exactEntry = lookupExactCallee(scope, unwrappedTag.text);
      } else {
        visit(node.tag, scope, varScope);
      }
      if (node.typeArguments) {
        for (const typeArg of node.typeArguments) {
          visitTypeNode(typeArg);
        }
      }
      visit(node.template, scope, varScope);
      if (isDirectDefiniteEligible(exactEntry)) {
        evaluateDeferredEntry(exactEntry, {
          callerScope: scope,
          isDirectCall: true,
        });
      } else {
        markActiveEvalFramesOpaque();
        flushInvocationTargets(directEntries, { callerScope: scope });
      }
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
          const assignedCallee = resolveAssignedExactCallee(node.right, scope);
          assignIdentifier(leftTarget.text, assignedMask, scope, {
            exactCallee: assignedCallee,
          });
          return assignedMask;
        }
        if (ts.isObjectLiteralExpression(leftTarget) || ts.isArrayLiteralExpression(leftTarget)) {
          const assignedValue = evaluateStructuredRhs(node.right, scope, varScope);
          if (ts.isObjectLiteralExpression(leftTarget)) {
            markActiveEvalFramesOpaque();
            flushInvocationTargets(null, { accessorsOnly: true, callerScope: scope });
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
          assignIdentifier(leftTarget.text, rightMask, scope, { conditional: true });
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
      const before = snapshotState(trackedScopes);
      const whenTrueMask = visit(node.whenTrue, scope, varScope);
      const thenAfter = snapshotState(trackedScopes);
      restoreState(trackedScopes, before);
      const whenFalseMask = visit(node.whenFalse, scope, varScope);
      const elseAfter = snapshotState(trackedScopes);
      mergeTrackedState(trackedScopes, before, thenAfter, elseAfter);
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
      const before = snapshotState(trackedScopes);
      visit(node.thenStatement, scope, varScope);
      const thenAfter = snapshotState(trackedScopes);
      restoreState(trackedScopes, before);
      if (node.elseStatement) {
        visit(node.elseStatement, scope, varScope);
      }
      const elseAfter = snapshotState(trackedScopes);
      mergeTrackedState(trackedScopes, before, thenAfter, elseAfter);
      return CAP_NONE;
    }

    if (ts.isReturnStatement(node)) {
      if (node.expression) {
        visit(node.expression, scope, varScope);
      }
      recordReturnSnapshot();
      currentTerminated = true;
      return CAP_NONE;
    }

    if (ts.isThrowStatement(node)) {
      if (node.expression) {
        visit(node.expression, scope, varScope);
      }
      currentTerminated = true;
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
      let targetFrame = null;
      for (let index = controlFrames.length - 1; index >= 0; index -= 1) {
        const frame = controlFrames[index];
        if (targetLabel) {
          if (frame.labels.includes(targetLabel)) {
            targetFrame = frame;
            break;
          }
        } else if (frame.kind === "loop" || frame.kind === "switch") {
          targetFrame = frame;
          break;
        }
      }
      if (targetFrame) {
        recordJumpOutSnapshot(targetFrame, "break");
      }
      currentTerminated = true;
      return CAP_NONE;
    }

    if (ts.isContinueStatement(node)) {
      const targetLabel = node.label ? node.label.text : null;
      let targetFrame = null;
      for (let index = controlFrames.length - 1; index >= 0; index -= 1) {
        const frame = controlFrames[index];
        if (frame.kind !== "loop") continue;
        if (!targetLabel || frame.labels.includes(targetLabel)) {
          targetFrame = frame;
          break;
        }
      }
      if (targetFrame) {
        recordJumpOutSnapshot(targetFrame, "continue");
      }
      currentTerminated = true;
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
      const beforeTry = snapshotState(trackedScopes);
      const tryFrame = {
        everLoaders: trackedScopes.map(() => new Map()),
        everOuterWrites: new Map(),
        mutatedCallees: trackedScopes.map(() => new Set()),
        scopes: trackedScopes,
      };
      const finallyFrame = node.finallyBlock
        ? {
            controlFrameDepth: controlFrames.length,
            pendingJumps: [],
            returnSnapshots: [],
            scopes: trackedScopes,
          }
        : null;
      activeTryFrames.push(tryFrame);
      if (finallyFrame) {
        activeFinallyFrames.push(finallyFrame);
      }
      try {
        visit(node.tryBlock, scope, varScope);
      } finally {
        activeTryFrames.pop();
      }
      const afterTry = snapshotState(trackedScopes);
      const exceptionState = buildTryExceptionState(trackedScopes, beforeTry, afterTry, tryFrame);
      try {
        if (node.catchClause) {
          restoreState(trackedScopes, exceptionState);
          visit(node.catchClause, scope, varScope);
          const afterCatch = snapshotState(trackedScopes);
          mergeTrackedState(trackedScopes, beforeTry, afterTry, afterCatch);
        } else if (node.finallyBlock) {
          restoreState(trackedScopes, afterTry);
        } else {
          mergeTrackedState(trackedScopes, beforeTry, exceptionState, afterTry);
        }
      } finally {
        if (finallyFrame) {
          activeFinallyFrames.pop();
        }
      }
      if (node.finallyBlock) {
        const normalAfterTryCatch = snapshotState(trackedScopes);
        const finallyEntrySnaps = [];
        if (!normalAfterTryCatch.terminated) {
          finallyEntrySnaps.push(normalAfterTryCatch);
        }
        if (finallyFrame) {
          for (const retSnap of finallyFrame.returnSnapshots) {
            finallyEntrySnaps.push(retSnap);
          }
          for (const jump of finallyFrame.pendingJumps) {
            finallyEntrySnaps.push(jump.snapshot);
          }
        }
        finallyEntrySnaps.push(exceptionState);

        restoreState(trackedScopes, finallyEntrySnaps[0]);
        for (let index = 1; index < finallyEntrySnaps.length; index += 1) {
          const current = snapshotState(trackedScopes);
          mergeTrackedState(trackedScopes, current, current, finallyEntrySnaps[index]);
        }

        visit(node.finallyBlock, scope, varScope);

        if (!currentTerminated) {
          if (finallyFrame) {
            for (const jump of finallyFrame.pendingJumps) {
              recordJumpOutSnapshot(jump.targetFrame, jump.kind);
            }
            if (finallyFrame.returnSnapshots.length > 0) {
              recordReturnSnapshot();
            }
          }
          if (normalAfterTryCatch.terminated) {
            currentTerminated = true;
          }
        }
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
        const beforeClause = snapshotState(trackedScopes);
        visitStatementList(clause.statements, caseScope, varScope);
        const afterClause = snapshotState(trackedScopes);
        mergeTrackedState(trackedScopes, beforeClause, beforeClause, afterClause);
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
    exactCallees: new Map(),
    externallyMutatedCallees: new Set(),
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
      exactCallees: propagateLoaderWidening ? new Map(original.exactCallees) : new Map(),
      externallyMutatedCallees: propagateLoaderWidening
        ? new Set(original.externallyMutatedCallees)
        : new Set(),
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
  scope.exactCallees.set(name, null);
  return setScopeBinding(scope, name, mask);
}

function shadowBinding(scope, name) {
  scope.declaredNames.add(name);
  scope.bindings.set(name, CAP_NONE);
  scope.exactCallees.set(name, null);
}

function cloneOuterWritesMap(outerWrites) {
  if (!outerWrites || outerWrites.size === 0) {
    return new Map();
  }
  const cloned = new Map();
  for (const [targetOuter, nameMap] of outerWrites) {
    const inner = new Map();
    for (const [name, entry] of nameMap) {
      inner.set(name, { definite: entry.definite, mask: entry.mask });
    }
    cloned.set(targetOuter, inner);
  }
  return cloned;
}

function mergeOuterWritesMaps(mapA, mapB) {
  const result = new Map();
  const targets = new Set([...(mapA?.keys() ?? []), ...(mapB?.keys() ?? [])]);
  for (const targetOuter of targets) {
    const innerA = mapA?.get(targetOuter);
    const innerB = mapB?.get(targetOuter);
    const names = new Set([...(innerA?.keys() ?? []), ...(innerB?.keys() ?? [])]);
    let mergedInner = null;
    for (const name of names) {
      const a = innerA?.get(name);
      const b = innerB?.get(name);
      let mask = CAP_NONE;
      let definite = false;
      if (a && b) {
        mask = a.mask | b.mask;
        definite = a.definite && b.definite;
      } else if (a) {
        mask = a.mask;
        definite = false;
      } else if (b) {
        mask = b.mask;
        definite = false;
      }
      if (definite || mask !== CAP_NONE) {
        if (!mergedInner) {
          mergedInner = new Map();
        }
        mergedInner.set(name, { definite, mask });
      }
    }
    if (mergedInner && mergedInner.size > 0) {
      result.set(targetOuter, mergedInner);
    }
  }
  return result;
}

function widenEverOuterWrites(everMap, targetOuter, name, mask) {
  if (mask === CAP_NONE) {
    return;
  }
  let inner = everMap.get(targetOuter);
  if (!inner) {
    inner = new Map();
    everMap.set(targetOuter, inner);
  }
  const prev = inner.get(name) ?? CAP_NONE;
  if ((prev & mask) !== mask) {
    inner.set(name, prev | mask);
  }
}

function setOuterWriteEntry(outerWrites, targetOuter, name, mask, definite) {
  let inner = outerWrites.get(targetOuter);
  if (definite) {
    if (!inner) {
      inner = new Map();
      outerWrites.set(targetOuter, inner);
    }
    inner.set(name, { definite: true, mask });
    return;
  }
  const existing = inner?.get(name);
  if (existing) {
    inner.set(name, { definite: existing.definite, mask: existing.mask | mask });
  } else if (mask !== CAP_NONE) {
    if (!inner) {
      inner = new Map();
      outerWrites.set(targetOuter, inner);
    }
    inner.set(name, { definite: false, mask });
  }
}

function buildTryExceptionState(trackedScopes, beforeTry, afterTry, tryFrame) {
  const mergedBindings = [];
  for (let index = 0; index < trackedScopes.length; index += 1) {
    const scope = trackedScopes[index];
    const mapA = beforeTry.scopeBindings[index];
    const mapB = afterTry.scopeBindings[index];
    const everMap = tryFrame.everLoaders[index];
    const merged = new Map();
    const keys = new Set([...mapA.keys(), ...mapB.keys(), ...everMap.keys()]);
    for (const key of keys) {
      const hasA = mapA.has(key);
      const hasB = mapB.has(key);
      const isDeclaredHere = scope.declaredNames.has(key);
      const maskA = hasA
        ? mapA.get(key)
        : isDeclaredHere
          ? CAP_NONE
          : resolveSnapshotMask(trackedScopes, beforeTry.scopeBindings, index + 1, key);
      const maskB = hasB
        ? mapB.get(key)
        : isDeclaredHere
          ? CAP_NONE
          : resolveSnapshotMask(trackedScopes, afterTry.scopeBindings, index + 1, key);
      const everMask = everMap.get(key) ?? CAP_NONE;
      const combined = maskA | maskB | everMask;
      if (combined !== CAP_NONE) {
        merged.set(key, combined);
      } else if (hasA && hasB) {
        merged.set(key, CAP_NONE);
      }
    }
    mergedBindings.push(merged);
  }

  const mergedCallees = [];
  for (let index = 0; index < trackedScopes.length; index += 1) {
    const mapA = beforeTry.scopeCallees[index];
    const mapB = afterTry.scopeCallees[index];
    const mutated = tryFrame.mutatedCallees[index];
    const merged = new Map();
    const keys = new Set([...mapA.keys(), ...mapB.keys(), ...mutated]);
    for (const key of keys) {
      if (mutated.has(key)) {
        merged.set(key, null);
      } else {
        const a = mapA.get(key) ?? null;
        const b = mapB.get(key) ?? null;
        merged.set(key, a !== null && a === b ? a : null);
      }
    }
    mergedCallees.push(merged);
  }

  let mergedOuterWrites = null;
  if (beforeTry.outerWrites) {
    mergedOuterWrites = afterTry.outerWrites
      ? mergeOuterWritesMaps(beforeTry.outerWrites, afterTry.outerWrites)
      : cloneOuterWritesMap(beforeTry.outerWrites);
    for (const [targetOuter, nameMap] of tryFrame.everOuterWrites) {
      for (const [name, everMask] of nameMap) {
        setOuterWriteEntry(mergedOuterWrites, targetOuter, name, everMask, false);
      }
    }
  }

  return {
    outerWrites: mergedOuterWrites,
    scopeBindings: mergedBindings,
    scopeCallees: mergedCallees,
    terminated: false,
  };
}

function isAsyncOrGeneratorFunction(node) {
  if ("asteriskToken" in node && node.asteriskToken) {
    return true;
  }
  if (
    ts.canHaveModifiers(node) &&
    ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)
  ) {
    return true;
  }
  return false;
}

function isDirectDefiniteEligible(entry) {
  return Boolean(
    entry &&
      entry.kind === "function" &&
      !entry.isAccessor &&
      !isAsyncOrGeneratorFunction(entry.node),
  );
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
