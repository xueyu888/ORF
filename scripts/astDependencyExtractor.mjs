import path from "node:path";
import ts from "typescript";

const CAP_NONE = 0;
const CAP_REQUIRE = 1 << 0;
const CAP_REQUIRE_RESOLVE = 1 << 1;
const CAP_MODULE_OBJ = 1 << 2;
const CAP_NODE_MODULE_NS = 1 << 3;
const CAP_CREATE_REQUIRE = 1 << 4;
const CAP_DYNAMIC_IMPORT = 1 << 5;
const CAP_UNKNOWN = 1 << 6;
const VAL_MAY_BE_DEFINED = 1 << 7;
const VAL_MAY_BE_UNDEFINED = 1 << 8;

const LOADER_CALL_MASK = CAP_DYNAMIC_IMPORT | CAP_REQUIRE | CAP_REQUIRE_RESOLVE;
const KNOWN_CAP_MASK =
  CAP_REQUIRE |
  CAP_REQUIRE_RESOLVE |
  CAP_MODULE_OBJ |
  CAP_NODE_MODULE_NS |
  CAP_CREATE_REQUIRE |
  CAP_DYNAMIC_IMPORT;
const CAP_OR_UNKNOWN_MASK = KNOWN_CAP_MASK | CAP_UNKNOWN;
const DEFINED_ORDINARY_MASK = VAL_MAY_BE_DEFINED;
const UNDEFINED_MASK = VAL_MAY_BE_UNDEFINED;
const UNKNOWN_MASK = CAP_UNKNOWN | VAL_MAY_BE_DEFINED | VAL_MAY_BE_UNDEFINED;

const DEFINED_ORDINARY_VALUE = Object.freeze({ mask: DEFINED_ORDINARY_MASK });
const UNDEFINED_VALUE = Object.freeze({ mask: UNDEFINED_MASK });
const UNKNOWN_VALUE = Object.freeze({ mask: UNKNOWN_MASK });
const EMPTY_VALUE = DEFINED_ORDINARY_VALUE;
const EMPTY_STRING_SET = new Set();
const MAX_ORIGIN_REFS = 16;
let originCapEpoch = 1;

const KNOWN_SAFE_BUILTIN_OBJECTS = new Set([
  "Array",
  "BigInt",
  "Boolean",
  "Buffer",
  "console",
  "crypto",
  "Date",
  "Error",
  "Intl",
  "JSON",
  "Map",
  "Math",
  "Number",
  "Object",
  "performance",
  "Promise",
  "RegExp",
  "Set",
  "String",
  "Symbol",
  "URL",
  "URLSearchParams",
  "WeakMap",
  "WeakSet",
]);

const KNOWN_SAFE_AMBIENT_IDENTIFIERS = new Set([
  ...KNOWN_SAFE_BUILTIN_OBJECTS,
  "AbortController",
  "AbortSignal",
  "AggregateError",
  "ArrayBuffer",
  "atob",
  "BigInt64Array",
  "BigUint64Array",
  "btoa",
  "clearImmediate",
  "clearInterval",
  "clearTimeout",
  "CustomEvent",
  "DataView",
  "decodeURI",
  "decodeURIComponent",
  "document",
  "encodeURI",
  "encodeURIComponent",
  "EvalError",
  "Event",
  "EventTarget",
  "fetch",
  "Float32Array",
  "Float64Array",
  "Headers",
  "history",
  "Infinity",
  "Int16Array",
  "Int32Array",
  "Int8Array",
  "isFinite",
  "isNaN",
  "localStorage",
  "location",
  "NaN",
  "navigator",
  "parseFloat",
  "parseInt",
  "queueMicrotask",
  "RangeError",
  "ReferenceError",
  "Reflect",
  "Request",
  "Response",
  "sessionStorage",
  "setImmediate",
  "setInterval",
  "setTimeout",
  "SharedArrayBuffer",
  "structuredClone",
  "SyntaxError",
  "TextDecoder",
  "TextEncoder",
  "TypeError",
  "Uint16Array",
  "Uint32Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "undefined",
  "URIError",
]);

const KNOWN_SAFE_BUILTIN_CALL_ALL_METHODS = new Set([
  "console",
  "Date",
  "Math",
  "Number",
  "performance",
  "String",
]);

const KNOWN_SAFE_BUILTIN_CALL_METHODS = new Map([
  ["Array", new Set(["isArray"])],
  ["JSON", new Set(["parse", "stringify"])],
  ["Object", new Set(["hasOwn", "is", "keys"])],
]);

const KNOWN_SAFE_AMBIENT_FUNCTIONS = new Set([
  "atob",
  "BigInt",
  "Boolean",
  "btoa",
  "clearImmediate",
  "clearInterval",
  "clearTimeout",
  "decodeURI",
  "decodeURIComponent",
  "encodeURI",
  "encodeURIComponent",
  "isFinite",
  "isNaN",
  "Number",
  "parseFloat",
  "parseInt",
  "queueMicrotask",
  "setImmediate",
  "setInterval",
  "setTimeout",
  "String",
  "Symbol",
]);

const KNOWN_SAFE_BUILTIN_CONSTRUCTORS = new Set([
  "AbortController",
  "AggregateError",
  "Array",
  "ArrayBuffer",
  "BigInt64Array",
  "BigUint64Array",
  "Boolean",
  "CustomEvent",
  "DataView",
  "Date",
  "Error",
  "EvalError",
  "Event",
  "EventTarget",
  "Float32Array",
  "Float64Array",
  "Headers",
  "Int16Array",
  "Int32Array",
  "Int8Array",
  "Map",
  "Number",
  "Object",
  "Promise",
  "RangeError",
  "ReferenceError",
  "RegExp",
  "Request",
  "Response",
  "Set",
  "SharedArrayBuffer",
  "String",
  "SyntaxError",
  "TextDecoder",
  "TextEncoder",
  "TypeError",
  "Uint16Array",
  "Uint32Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "URIError",
  "URL",
  "URLSearchParams",
  "WeakMap",
  "WeakSet",
]);

export function extractModuleSpecifiers(source, filePath = "file.ts") {
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    false,
    scriptKindForFilePath(filePath),
  );
  const fileMayContainLoader =
    source.includes("require") ||
    source.includes("module") ||
    source.includes("\\u") ||
    /\bimport\s*(?:\/\/[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*\(/.test(source);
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
  let finallySplitDepth = 0;
  let sawAnyLoaderCapability = false;
  const currentlyEvaluatingEntries = new Set();
  let globalLoaderVersion = 0;
  let deferredPoolChangeVersion = 0;

  function noteLoaderCapability(mask) {
    if (!sawAnyLoaderCapability && (mask & KNOWN_CAP_MASK) !== CAP_NONE) {
      sawAnyLoaderCapability = true;
    }
  }

  function recordOuterDep(ownerScope, name) {
    if (activeEvalStack.length === 0 || !ownerScope) {
      return;
    }
    const ownerLive = ownerScope.liveScope ?? ownerScope;
    for (let index = activeEvalStack.length - 1; index >= 0; index -= 1) {
      const frame = activeEvalStack[index];
      if (!frame.entry) {
        continue;
      }
      if (!isLiveAncestorOrSelf(frame.outerScope, ownerLive)) {
        break;
      }
      let depSet = frame.entry.outerDeps.get(ownerLive);
      if (!depSet) {
        depSet = new Set();
        frame.entry.outerDeps.set(ownerLive, depSet);
      }
      if (!depSet.has(name)) {
        depSet.add(name);
        frame.entry.outerDepsVersion += 1;
      }
    }
  }

  function resolveIdentifierMaskTracked(name, scope) {
    const ownerScope = findBindingScope(scope, name);
    if (ownerScope) {
      recordOuterDep(ownerScope, name);
    }
    const mask = resolveIdentifierExpressionMask(name, scope);
    noteLoaderCapability(mask);
    return mask;
  }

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
    noteLoaderCapability(mask);
    if (activeTryFrames.length > 0) {
      const prev = scope.bindings.get(name);
      const prevMask =
        prev !== undefined
          ? prev
          : !scope.declaredNames.has(name)
            ? resolveIdentifierExpressionMask(name, scope.parent)
            : CAP_NONE;
      const prevKnown = prevMask & KNOWN_CAP_MASK;
      const nextKnown = mask & KNOWN_CAP_MASK;
      if (prevKnown !== CAP_NONE && (nextKnown & prevKnown) !== prevKnown) {
        for (const frame of activeTryFrames) {
          const scopeIndex = frame.scopes.indexOf(scope);
          if (scopeIndex !== -1) {
            const existing = frame.everLoaders[scopeIndex].get(name) ?? CAP_NONE;
            frame.everLoaders[scopeIndex].set(name, existing | prevKnown);
          }
        }
      }
    }
    if (setScopeBinding(scope, name, mask)) {
      globalLoaderVersion += 1;
    }
  }

  function setStructuredBinding(scope, name, value) {
    if (fileMayContainLoader && hasTrackableStructuredInfo(value)) {
      scope.structuredBindings.set(name, value);
    } else {
      scope.structuredBindings.delete(name);
    }
  }

  function lookupStructuredBinding(scope, name) {
    for (let current = scope; current; current = current.parent) {
      if (current.structuredBindings.has(name)) {
        return current.structuredBindings.get(name);
      }
      if (current.declaredNames.has(name)) {
        return null;
      }
    }
    return null;
  }

  function hasStructuredBaseExpression(rawNode, scope) {
    let current = unwrapExpression(rawNode);
    while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
      current = unwrapExpression(current.expression);
    }
    return (
      ts.isObjectLiteralExpression(current) ||
      ts.isArrayLiteralExpression(current) ||
      (ts.isIdentifier(current) && Boolean(lookupStructuredBinding(scope, current.text)))
    );
  }

  function noteOriginRefLoaderCap(capMask) {
    const known = capMask & KNOWN_CAP_MASK;
    if (known !== CAP_NONE) {
      noteLoaderCapability(known);
      globalLoaderVersion += 1;
    }
  }

  function markStructuredValueMutated(value, extraCapMask = CAP_NONE) {
    if (!value) return;
    markStructuredValueMutatedDeep(value, extraCapMask);
    noteOriginRefLoaderCap(extraCapMask);
  }

  function markBindingStructuredMutated(scope, name, extraCapMask = CAP_NONE) {
    const existing = lookupStructuredBinding(scope, name);
    if (existing) {
      markStructuredValueMutated(existing, extraCapMask);
    }
  }

  function snapshotState(scopes, { forceNotTerminated = false } = {}) {
    const evalFrame = currentEvalFrame();
    return {
      outerWrites: evalFrame ? cloneOuterWritesMap(evalFrame.outerWrites) : null,
      scopeBindings: scopes.map((scope) => new Map(scope.bindings)),
      scopeCallees: scopes.map((scope) => new Map(scope.exactCallees)),
      scopeStructured: scopes.map((scope) => new Map(scope.structuredBindings)),
      terminated: forceNotTerminated ? false : currentTerminated,
    };
  }

  function restoreState(scopes, snapshot) {
    for (let index = 0; index < scopes.length; index += 1) {
      scopes[index].bindings = new Map(snapshot.scopeBindings[index]);
      scopes[index].exactCallees = new Map(snapshot.scopeCallees[index]);
      scopes[index].structuredBindings = new Map(snapshot.scopeStructured[index]);
    }
    const evalFrame = currentEvalFrame();
    if (evalFrame && snapshot.outerWrites) {
      evalFrame.outerWrites = cloneOuterWritesMap(snapshot.outerWrites);
    }
    currentTerminated = snapshot.terminated;
  }

  function mergeScopeStructured(scopes, structuredA, structuredB) {
    for (let index = 0; index < scopes.length; index += 1) {
      const scope = scopes[index];
      const mapA = structuredA[index];
      const mapB = structuredB[index];
      if (mapA.size === 0 && mapB.size === 0) {
        scope.structuredBindings = new Map();
        continue;
      }
      const merged = new Map();
      const keys = new Set([...mapA.keys(), ...mapB.keys()]);
      for (const key of keys) {
        const a = mapA.get(key);
        const b = mapB.get(key);
        if (a && b) {
          merged.set(key, mergeStructuredValues(a, b));
        } else {
          const only = a ?? b;
          const otherMask = scope.bindings.get(key) ?? DEFINED_ORDINARY_MASK;
          merged.set(key, mergeStructuredValues(only, { mask: otherMask, unknownMembers: true }));
        }
      }
      scope.structuredBindings = merged;
    }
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
    mergeScopeStructured(scopes, branchA.scopeStructured, branchB.scopeStructured);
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
        evaluatedArgMutations: new Map(),
        evaluatedLoaderVersionBySig: new Map(),
        evaluatedOuterWrites: new Map(),
        evaluatedPoolVersionBySig: new Map(),
        evaluatedSignatures: new Set(),
        hasOuterWriteOrArgMutation: false,
        hasTransientLoader: false,
        invokesOpaque: false,
        isAccessor,
        isDirectIife,
        kind,
        node,
        outerDeps: new Map(),
        outerDepsVersion: 0,
        outerScope,
        outerVarScope,
        ownerScope: ownerBinding?.scope ?? null,
        plainSigCount: 0,
        wasDirectlyCalled: false,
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
    if (activeEvalStack.length === 0) {
      return targetLiveScope.bindings.get(name);
    }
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

  function getEffectiveOuterStructured(targetLiveScope, name, isDirectCall) {
    if (activeEvalStack.length === 0) {
      return targetLiveScope.structuredBindings.get(name) ?? null;
    }
    let accum = null;
    for (let index = activeEvalStack.length - 1; index >= 0; index -= 1) {
      const frame = activeEvalStack[index];
      const entry = frame.outerWrites.get(targetLiveScope)?.get(name);
      if (entry) {
        if (entry.definite && (isDirectCall || frame.isDirectCall)) {
          if (accum) {
            return mergeStructuredValues(
              accum,
              entry.value ?? { mask: entry.mask, unknownMembers: true },
            );
          }
          return entry.value ?? null;
        }
        if (entry.value && hasStructuredKnownCap(entry.value)) {
          const nonExact = { ...entry.value, exactShape: false, unknownMembers: true };
          accum = accum ? mergeStructuredValues(accum, nonExact) : nonExact;
        }
      }
    }
    const baseStructured = targetLiveScope.structuredBindings.get(name) ?? null;
    if (accum) {
      return baseStructured
        ? mergeStructuredValues(baseStructured, accum)
        : accum;
    }
    return baseStructured;
  }

  function computeEffectiveDeferredSignature(entry, isDirectCall, callArgs = null) {
    if (!sawAnyLoaderCapability && !callArgsHasKnownCap(callArgs)) {
      if (
        !isDirectCall ||
        !callArgs ||
        !fileMayContainLoader ||
        !entry.hasOuterWriteOrArgMutation
      ) {
        let fastSig = `Z|${isDirectCall ? "D" : "S"}|`;
        for (let scope = entry.outerScope, index = 0; scope; scope = scope.parent, index += 1) {
          if (scope.deferredReassignVersion > 0) {
            fastSig += `${index}#${scope.deferredReassignVersion};`;
          }
        }
        return fastSig;
      }
      let fastSig = `ZW|d${entry.outerDepsVersion}|D|${serializeCallArgsSignature(callArgs, entry)}|`;
      for (let scope = entry.outerScope, index = 0; scope; scope = scope.parent, index += 1) {
        if (scope.deferredReassignVersion > 0) {
          fastSig += `${index}#${scope.deferredReassignVersion};`;
        }
        const live = scope.liveScope ?? scope;
        const depNames = entry.outerDeps.get(live);
        if (!depNames || depNames.size === 0) continue;
        const parts = [];
        for (const name of depNames) {
          if (!scope.declaredNames.has(name)) continue;
          const mask =
            getEffectiveOuterBinding(live, name, isDirectCall) ??
            scope.bindings.get(name) ??
            DEFINED_ORDINARY_MASK;
          const structured =
            getEffectiveOuterStructured(live, name, isDirectCall) ??
            scope.structuredBindings.get(name) ??
            null;
          if (structured || mask !== DEFINED_ORDINARY_MASK) {
            parts.push(
              structured ? `${name}=${mask}:${serializeStructuredValue(structured)}` : `${name}=${mask}`,
            );
          }
        }
        if (parts.length > 0) {
          parts.sort();
          fastSig += `${index}:${parts.join(",")};`;
        }
      }
      return fastSig;
    }
    let sig = `F|d${entry.outerDepsVersion}|${isDirectCall ? "D" : "S"}|${serializeCallArgsSignature(callArgs, entry)}|`;
    for (let scope = entry.outerScope, index = 0; scope; scope = scope.parent, index += 1) {
      if (scope.deferredReassignVersion > 0) {
        sig += `${index}#${scope.deferredReassignVersion};`;
      }
      const live = scope.liveScope ?? scope;
      const depNames = entry.outerDeps.get(live);
      const names = new Set();
      for (const [name, val] of scope.bindings) {
        const structured = scope.structuredBindings.get(name);
        if (
          (val & KNOWN_CAP_MASK) !== CAP_NONE ||
          !scope.declaredNames.has(name) ||
          name === "require" ||
          name === "module" ||
          depNames?.has(name) ||
          (structured && hasStructuredKnownCap(structured))
        ) {
          names.add(name);
        }
      }
      if (depNames) {
        for (const name of depNames) {
          if (scope.declaredNames.has(name)) {
            names.add(name);
          }
        }
      }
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
        let structured;
        if (scope.declaredNames.has(name)) {
          mask =
            getEffectiveOuterBinding(live, name, isDirectCall) ??
            scope.bindings.get(name) ??
            DEFINED_ORDINARY_MASK;
          structured =
            getEffectiveOuterStructured(live, name, isDirectCall) ??
            scope.structuredBindings.get(name) ??
            null;
        } else {
          const declOwner = findBindingScope(scope, name);
          const declLive = declOwner ? (declOwner.liveScope ?? declOwner) : null;
          mask = declLive
            ? (getEffectiveOuterBinding(declLive, name, isDirectCall) ??
              scope.bindings.get(name) ??
              DEFINED_ORDINARY_MASK)
            : (scope.bindings.get(name) ?? DEFINED_ORDINARY_MASK);
          structured = declLive
            ? (getEffectiveOuterStructured(declLive, name, isDirectCall) ??
              scope.structuredBindings.get(name) ??
              null)
            : (scope.structuredBindings.get(name) ?? null);
        }
        const relevantStructured = Boolean(
          structured && (hasStructuredKnownCap(structured) || depNames?.has(name)),
        );
        if (
          (mask & KNOWN_CAP_MASK) !== CAP_NONE ||
          relevantStructured ||
          !scope.declaredNames.has(name) ||
          name === "require" ||
          name === "module" ||
          (depNames?.has(name) && mask !== DEFINED_ORDINARY_MASK)
        ) {
          parts.push(
            structured ? `${name}=${mask}:${serializeStructuredValue(structured)}` : `${name}=${mask}`,
          );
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
    if (activeEvalStack.length === 0) {
      return;
    }
    for (let scope = clonedScope; scope; scope = scope.parent) {
      const live = scope.liveScope;
      if (!live) continue;
      for (const name of scope.declaredNames) {
        const eff = getEffectiveOuterBinding(live, name, isDirectCall);
        if (eff !== undefined) {
          scope.bindings.set(name, eff);
        }
        const effStructured = getEffectiveOuterStructured(live, name, isDirectCall);
        if (effStructured && hasTrackableStructuredInfo(effStructured)) {
          scope.structuredBindings.set(name, effStructured);
        } else if (eff !== undefined && !effStructured) {
          scope.structuredBindings.delete(name);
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
        const effStructured = getEffectiveOuterStructured(declLive, name, isDirectCall);
        if (effStructured && hasTrackableStructuredInfo(effStructured)) {
          scope.structuredBindings.set(name, effStructured);
        } else if (eff !== undefined && !effStructured) {
          scope.structuredBindings.delete(name);
        }
      }
    }
  }

  function recordCurrentOuterWrite(evalFrame, targetOuter, name, assignedValueOrMask, definite) {
    const assignedValue =
      typeof assignedValueOrMask === "number"
        ? { mask: assignedValueOrMask }
        : assignedValueOrMask;
    const assignedMask = assignedValue.mask;
    const structured = hasTrackableStructuredInfo(assignedValue) ? assignedValue : null;
    const assignedKnown = assignedMask & KNOWN_CAP_MASK;
    if (activeTryFrames.length > 0) {
      const prevMask = (getEffectiveOuterBinding(targetOuter, name, true) ?? CAP_NONE) & KNOWN_CAP_MASK;
      for (const frame of activeTryFrames) {
        widenEverOuterWrites(frame.everOuterWrites, targetOuter, name, assignedKnown);
        if (prevMask !== CAP_NONE && (assignedKnown & prevMask) !== prevMask) {
          widenEverOuterWrites(frame.everOuterWrites, targetOuter, name, prevMask);
        }
      }
    }
    setOuterWriteEntry(evalFrame.outerWrites, targetOuter, name, assignedMask, definite, structured);
    widenEverOuterWrites(evalFrame.everOuterWrites, targetOuter, name, assignedKnown);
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
        const everMask = (everInner?.get(name) ?? CAP_NONE) & KNOWN_CAP_MASK;
        const mask = hasNormalExit ? (mergedEntry?.mask ?? CAP_NONE) : everMask;
        const definite = hasNormalExit ? (mergedEntry?.definite ?? false) && !isUnknownMask(mask) : false;
        const value = hasNormalExit ? (mergedEntry?.value ?? null) : null;
        if (
          definite ||
          (mask & CAP_OR_UNKNOWN_MASK) !== CAP_NONE ||
          everMask !== CAP_NONE ||
          Boolean(value && hasStructuredKnownCap(value))
        ) {
          if (!summaryInner) {
            summaryInner = new Map();
          }
          summaryInner.set(name, { definite, everMask, mask, value });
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
        const { definite, everMask, mask, value = null } = writeInfo;
        const maskKnown = mask & KNOWN_CAP_MASK;
        const hasUnknown = isUnknownMask(mask);
        const applyDefinite = isDirectUnconditional && definite && !hasUnknown;
        const valueHasCap = Boolean(value && hasStructuredKnownCap(value));
        const combinedEver = (everMask | maskKnown) & KNOWN_CAP_MASK;

        if (!callerScope) {
          if (maskKnown !== CAP_NONE) {
            const prevOuter = targetOuter.bindings.get(name) ?? UNDEFINED_MASK;
            setBinding(targetOuter, name, prevOuter | maskKnown);
          }
          if (valueHasCap) {
            const prevStruct = targetOuter.structuredBindings.get(name);
            const mergedStruct = prevStruct
              ? mergeStructuredValues(prevStruct, { ...value, exactShape: false, unknownMembers: true })
              : { ...value, exactShape: false, unknownMembers: true };
            setStructuredBinding(targetOuter, name, mergedStruct);
            noteLoaderCapability(collectStructuredLeafMask(value));
            globalLoaderVersion += 1;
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
            setStructuredBinding(ownerInCaller, name, value ?? { mask });
          } else {
            if ((mask & CAP_OR_UNKNOWN_MASK) !== CAP_NONE) {
              const prev = ownerInCaller.bindings.get(name) ?? UNDEFINED_MASK;
              setBinding(ownerInCaller, name, prev | mask);
              markBindingStructuredMutated(ownerInCaller, name);
            }
            if (valueHasCap) {
              const prevStruct = ownerInCaller.structuredBindings.get(name);
              const nextStruct = { ...value, exactShape: false, unknownMembers: true };
              setStructuredBinding(
                ownerInCaller,
                name,
                prevStruct ? mergeStructuredValues(prevStruct, nextStruct) : nextStruct,
              );
              noteLoaderCapability(collectStructuredLeafMask(value));
              globalLoaderVersion += 1;
            }
          }
        } else if (callerEvalFrame && isLiveAncestorOrSelf(callerEvalFrame.outerScope, targetOuter)) {
          if (activeTryFrames.length > 0 && applyDefinite) {
            const prevOuter =
              (getEffectiveOuterBinding(targetOuter, name, true) ?? CAP_NONE) & KNOWN_CAP_MASK;
            if (prevOuter !== CAP_NONE && (maskKnown & prevOuter) !== prevOuter) {
              recordTryFrameEverLoaderForTarget(targetOuter, name, null, overlayScope, prevOuter);
            }
          }
          setOuterWriteEntry(
            callerEvalFrame.outerWrites,
            targetOuter,
            name,
            mask,
            applyDefinite,
            applyDefinite ? value : valueHasCap ? { ...value, exactShape: false, unknownMembers: true } : null,
          );
          if (overlayScope) {
            if (applyDefinite) {
              setBinding(overlayScope, name, mask);
              setStructuredBinding(overlayScope, name, value ?? { mask });
            } else {
              if ((mask & CAP_OR_UNKNOWN_MASK) !== CAP_NONE) {
                const prev = overlayScope.bindings.has(name)
                  ? overlayScope.bindings.get(name)
                  : resolveIdentifierExpressionMask(name, overlayScope.parent);
                setBinding(overlayScope, name, prev | mask);
                markBindingStructuredMutated(overlayScope, name);
              }
              if (valueHasCap) {
                const prevStruct = overlayScope.structuredBindings.get(name);
                const nextStruct = { ...value, exactShape: false, unknownMembers: true };
                setStructuredBinding(
                  overlayScope,
                  name,
                  prevStruct ? mergeStructuredValues(prevStruct, nextStruct) : nextStruct,
                );
              }
            }
          }
        } else {
          if (maskKnown !== CAP_NONE) {
            const prevForeign = targetOuter.bindings.get(name) ?? UNDEFINED_MASK;
            setBinding(targetOuter, name, prevForeign | maskKnown);
          }
          if (valueHasCap) {
            const prevStruct = targetOuter.structuredBindings.get(name);
            const nextStruct = { ...value, exactShape: false, unknownMembers: true };
            setStructuredBinding(
              targetOuter,
              name,
              prevStruct ? mergeStructuredValues(prevStruct, nextStruct) : nextStruct,
            );
            noteLoaderCapability(collectStructuredLeafMask(value));
            globalLoaderVersion += 1;
          }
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
          ((curInner?.get(name)?.mask ?? CAP_NONE) | (everInner?.get(name) ?? CAP_NONE)) &
          CAP_OR_UNKNOWN_MASK;
        const everMask = mask & KNOWN_CAP_MASK;
        if (mask !== CAP_NONE) {
          if (!inner) {
            inner = new Map();
          }
          inner.set(name, { definite: false, everMask, mask });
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
    const { callArgs: rawCallArgs = null, callerScope = null, isDirectCall = false } = options;
    if (isDirectCall) {
      entry.wasDirectlyCalled = true;
    }
    if (currentlyEvaluatingEntries.has(entry)) {
      handleRecursiveEntryCall(entry, callerScope);
      return false;
    }
    let callArgs = rawCallArgs;
    const isPlainCallArgs = Boolean(isDirectCall && callArgs && !callArgsHasKnownCap(callArgs));
    const plainSigLimit = sawAnyLoaderCapability ? 16 : 8;
    let signature = computeEffectiveDeferredSignature(entry, isDirectCall, callArgs);
    if (
      isPlainCallArgs &&
      entry.plainSigCount >= plainSigLimit &&
      !entry.evaluatedSignatures.has(signature)
    ) {
      callArgs = null;
      signature = computeEffectiveDeferredSignature(entry, isDirectCall, null);
    }
    const depsVersionBefore = entry.outerDepsVersion;
    const hasWriteBefore = entry.hasOuterWriteOrArgMutation;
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
      if (activeEvalStack.length > 0 && entry.outerDeps.size > 0) {
        for (const [depLive, depSet] of entry.outerDeps) {
          for (const depName of depSet) {
            recordOuterDep(depLive, depName);
          }
        }
      }
      const cachedSummary = entry.evaluatedOuterWrites.get(signature);
      let changed = false;
      if (cachedSummary && cachedSummary.size > 0) {
        changed = applyOuterWriteSummary(cachedSummary, callerScope, isDirectUnconditional);
      }
      if (isDirectCall && rawCallArgs) {
        if (isPlainCallArgs && callArgs === null) {
          for (const argVal of rawCallArgs.values) {
            markStructuredValueMutated(argVal);
          }
        } else {
          const cachedArgMutations = entry.evaluatedArgMutations.get(signature);
          if (cachedArgMutations && cachedArgMutations.size > 0) {
            const replayedCaps = applyArgMutationSummary(cachedArgMutations, rawCallArgs);
            if (replayedCaps !== CAP_NONE) {
              noteOriginRefLoaderCap(replayedCaps);
              changed = true;
            }
          }
        }
      }
      if (isDirectCall && entry.invokesOpaque && !entry.hasTransientLoader) {
        flushInvocationTargets(null, { callerScope });
      }
      return changed;
    }

    if (isPlainCallArgs && callArgs !== null) {
      entry.plainSigCount += 1;
    }
    entry.evaluatedSignatures.add(signature);
    currentlyEvaluatingEntries.add(entry);

    const argRefSnapshots =
      isDirectCall && callArgs && callArgs.values.length > 0
        ? snapshotCallArgOriginRefs(callArgs)
        : null;

    const { clonedScope, clonedVarScope } = cloneScopeChain(
      entry.outerScope,
      entry.outerVarScope,
      true,
      uncalledFinalizationDepth > 0,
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
        visitFunctionLikeBody(entry.node, clonedScope, clonedVarScope, callArgs);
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

    const argMutations = argRefSnapshots ? diffCallArgOriginRefs(argRefSnapshots, callArgs) : null;
    if (
      (finalSummary && finalSummary.size > 0) ||
      (argMutations && argMutations.size > 0)
    ) {
      entry.hasOuterWriteOrArgMutation = true;
    }
    const storeSignature =
      entry.outerDepsVersion !== depsVersionBefore ||
      entry.hasOuterWriteOrArgMutation !== hasWriteBefore ||
      sawAnyLoaderCapability
        ? computeEffectiveDeferredSignature(entry, isDirectCall, callArgs)
        : signature;
    entry.evaluatedSignatures.add(storeSignature);
    entry.evaluatedOuterWrites.set(storeSignature, finalSummary);
    if (argMutations && argMutations.size > 0) {
      entry.evaluatedArgMutations.set(storeSignature, argMutations);
    } else {
      entry.evaluatedArgMutations.delete(storeSignature);
    }
    entry.evaluatedPoolVersionBySig.set(storeSignature, deferredPoolChangeVersion);
    entry.evaluatedLoaderVersionBySig.set(storeSignature, globalLoaderVersion);
    if (storeSignature !== signature) {
      entry.evaluatedSignatures.delete(signature);
    }
    if (isPlainCallArgs && callArgs === null && rawCallArgs) {
      for (const argVal of rawCallArgs.values) {
        markStructuredValueMutated(argVal);
      }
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
      if (!entry.escaped && entry.wasDirectlyCalled) {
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
          escaped: hasExportModifier(statement),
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

  function visitPossiblyZeroIterationLoop(
    loopScope,
    labels,
    runBody,
    runConditionAfterBody = null,
    runIncrementor = null,
  ) {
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
        if (!currentTerminated && runIncrementor) {
          runIncrementor();
        }
        const afterPass = snapshotState(trackedScopes);
        mergeTrackedState(trackedScopes, beforePass, beforePass, afterPass);
        if (globalLoaderVersion === versionBeforePass) {
          if (!sawAnyLoaderCapability) {
            break;
          }
          const mergedPass = snapshotState(trackedScopes);
          if (statesEqual(beforePass, mergedPass)) {
            break;
          }
        }
      }
      mergeSnapshotsIntoCurrent(trackedScopes, frame.breakSnapshots);
    } finally {
      controlFrames.pop();
    }
  }

  function visitGuaranteedEntryLoop(
    loopScope,
    labels,
    runBody,
    runConditionAfterBody = null,
    runIncrementor = null,
    runUnreachableIncrementor = null,
  ) {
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
      runBody();
      if (frame.continueSnapshots.length > 0) {
        mergeSnapshotsIntoCurrent(trackedScopes, frame.continueSnapshots);
        frame.continueSnapshots = [];
      }
      if (!currentTerminated) {
        if (runIncrementor) {
          runIncrementor();
        }
        if (!currentTerminated && runConditionAfterBody) {
          runConditionAfterBody();
        }
      } else if (runUnreachableIncrementor) {
        runUnreachableIncrementor();
      }

      if (!currentTerminated) {
        let backEdgeState = snapshotState(trackedScopes);
        const maxBackEdgePasses = 4;
        for (let pass = 0; pass < maxBackEdgePasses; pass += 1) {
          restoreState(trackedScopes, backEdgeState);
          const versionBeforePass = globalLoaderVersion;
          runBody();
          if (frame.continueSnapshots.length > 0) {
            mergeSnapshotsIntoCurrent(trackedScopes, frame.continueSnapshots);
            frame.continueSnapshots = [];
          }
          if (!currentTerminated) {
            if (runIncrementor) {
              runIncrementor();
            }
            if (!currentTerminated && runConditionAfterBody) {
              runConditionAfterBody();
            }
          }
          if (currentTerminated) {
            break;
          }
          const nextEnd = snapshotState(trackedScopes);
          restoreState(trackedScopes, backEdgeState);
          mergeTrackedState(trackedScopes, backEdgeState, backEdgeState, nextEnd);
          const mergedBackEdge = snapshotState(trackedScopes);
          if (
            globalLoaderVersion === versionBeforePass &&
            (!sawAnyLoaderCapability || statesEqual(backEdgeState, mergedBackEdge))
          ) {
            break;
          }
          backEdgeState = mergedBackEdge;
        }
      }

      if (frame.breakSnapshots.length === 0) {
        currentTerminated = true;
      } else {
        currentTerminated = true;
        mergeSnapshotsIntoCurrent(trackedScopes, frame.breakSnapshots);
      }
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
      const beforePass1 = snapshotState(trackedScopes);
      const versionBeforePass1 = globalLoaderVersion;
      visit(node.statement, scope, varScope);
      if (frame.continueSnapshots.length > 0) {
        mergeSnapshotsIntoCurrent(trackedScopes, frame.continueSnapshots);
        frame.continueSnapshots = [];
      }
      let condAlwaysTruthy = false;
      if (!currentTerminated) {
        visit(node.expression, scope, varScope);
        const condStatic = evaluateStaticLiteral(node.expression, scope);
        condAlwaysTruthy = condStatic.known && condStatic.truthy;
        if (!(condStatic.known && !condStatic.truthy)) {
          let backEdgeState = snapshotState(trackedScopes);
          let shouldRunBackEdge =
            condAlwaysTruthy ||
            globalLoaderVersion !== versionBeforePass1 ||
            (sawAnyLoaderCapability && !statesEqual(beforePass1, backEdgeState));
          const maxBackEdgePasses = 4;
          for (let pass = 0; pass < maxBackEdgePasses && shouldRunBackEdge; pass += 1) {
            restoreState(trackedScopes, backEdgeState);
            const versionBeforePass = globalLoaderVersion;
            visit(node.statement, scope, varScope);
            if (frame.continueSnapshots.length > 0) {
              mergeSnapshotsIntoCurrent(trackedScopes, frame.continueSnapshots);
              frame.continueSnapshots = [];
            }
            if (!currentTerminated) {
              visit(node.expression, scope, varScope);
            }
            if (currentTerminated) {
              if (!condAlwaysTruthy) {
                restoreState(trackedScopes, backEdgeState);
              }
              break;
            }
            const nextEnd = snapshotState(trackedScopes);
            restoreState(trackedScopes, backEdgeState);
            mergeTrackedState(trackedScopes, backEdgeState, backEdgeState, nextEnd);
            const mergedBackEdge = snapshotState(trackedScopes);
            shouldRunBackEdge =
              globalLoaderVersion !== versionBeforePass ||
              (sawAnyLoaderCapability && !statesEqual(backEdgeState, mergedBackEdge));
            backEdgeState = mergedBackEdge;
          }
        }
      } else {
        visitInIsolatedScope(scope, varScope, (clonedScope, clonedVarScope) => {
          visit(node.expression, clonedScope, clonedVarScope);
        });
      }
      if (condAlwaysTruthy) {
        if (frame.breakSnapshots.length === 0) {
          currentTerminated = true;
        } else {
          currentTerminated = true;
          mergeSnapshotsIntoCurrent(trackedScopes, frame.breakSnapshots);
        }
      } else {
        mergeSnapshotsIntoCurrent(trackedScopes, frame.breakSnapshots);
      }
    } finally {
      controlFrames.pop();
    }
  }

  collectModuleImports(sourceFile.statements, rootScope);
  for (const val of rootScope.bindings.values()) {
    noteLoaderCapability(val);
  }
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
          assignIdentifier(leftTarget.text, rhsValue, scope, {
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
        if (ts.isPropertyAccessExpression(leftTarget) || ts.isElementAccessExpression(leftTarget)) {
          const rhsValue = evaluateStructuredRhs(current.right, scope, varScope);
          assignMemberTarget(leftTarget, rhsValue, scope, varScope);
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
        const rightValue = visitConditionally(scope, () =>
          evaluateStructuredRhs(current.right, scope, varScope, ownerBinding),
        );
        const falsyLeftMask = DEFINED_ORDINARY_MASK | (leftValue.mask & VAL_MAY_BE_UNDEFINED);
        return mergeStructuredValues({ mask: falsyLeftMask }, rightValue);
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
      let overflowMask = CAP_NONE;
      for (const element of current.elements) {
        if (ts.isOmittedExpression(element)) {
          if (!spreadSeen) {
            elements.push(UNDEFINED_VALUE);
          }
          continue;
        }
        if (ts.isSpreadElement(element)) {
          const spreadVal = evaluateStructuredRhs(element.expression, scope, varScope);
          if (!spreadSeen && isExactUnmutatedStructured(spreadVal) && spreadVal.elements) {
            for (const item of spreadVal.elements) {
              elements.push(item);
            }
          } else {
            spreadSeen = true;
            overflowMask |= collectStructuredLeafMask(spreadVal);
          }
          continue;
        }
        if (!spreadSeen) {
          elements.push(evaluateStructuredRhs(element, scope, varScope, ownerBinding));
        } else {
          const tailVal = evaluateStructuredRhs(element, scope, varScope, ownerBinding);
          overflowMask |= collectStructuredLeafMask(tailVal);
        }
      }
      return {
        elements,
        exactShape: !spreadSeen,
        mask: DEFINED_ORDINARY_MASK,
        originRefs: [createOriginRef()],
        ...(spreadSeen ? { overflowMask: overflowMask | UNKNOWN_MASK, unknownMembers: true } : {}),
      };
    }

    if (ts.isObjectLiteralExpression(current)) {
      const properties = new Map();
      let exactShape = true;
      let overflowMask = CAP_NONE;
      for (const property of current.properties) {
        if (ts.isPropertyAssignment(property)) {
          const isComputed = ts.isComputedPropertyName(property.name);
          if (isComputed) {
            visit(property.name.expression, scope, varScope);
          }
          const propName = readPropertyNameText(property.name);
          const propValue = evaluateStructuredRhs(property.initializer, scope, varScope, ownerBinding);
          if (propName === "__proto__" && !isComputed) {
            exactShape = false;
            overflowMask |= collectStructuredLeafMask(propValue) | UNKNOWN_MASK;
            const protoCopy = omitRestObjectValue(propValue, EMPTY_STRING_SET, false);
            if (protoCopy.properties) {
              for (const [protoKey, protoVal] of protoCopy.properties) {
                if (!properties.has(protoKey) && hasStructuredKnownCap(protoVal)) {
                  properties.set(
                    protoKey,
                    mergeStructuredValues(protoVal, UNKNOWN_VALUE),
                  );
                }
              }
            }
          } else if (propName !== null) {
            properties.set(propName, propValue);
          } else {
            exactShape = false;
            const propLeaf = collectStructuredLeafMask(propValue);
            overflowMask |= propLeaf | UNKNOWN_MASK;
            for (const [existingKey, existingVal] of properties) {
              properties.set(existingKey, mergeStructuredValues(existingVal, propValue));
            }
          }
        } else if (ts.isShorthandPropertyAssignment(property)) {
          const propValue = evaluateStructuredRhs(property.name, scope, varScope);
          properties.set(property.name.text, propValue);
        } else if (ts.isSpreadAssignment(property)) {
          const spreadVal = evaluateStructuredRhs(property.expression, scope, varScope);
          const spreadCopy = omitRestObjectValue(spreadVal, EMPTY_STRING_SET, false);
          if (isExactUnmutatedStructured(spreadCopy) && spreadCopy.properties) {
            for (const [key, val] of spreadCopy.properties) {
              properties.set(key, val);
            }
          } else {
            exactShape = false;
            overflowMask |= (spreadCopy.overflowMask ?? CAP_NONE) | UNKNOWN_MASK;
            for (const [existingKey, existingVal] of properties) {
              properties.set(
                existingKey,
                mergeStructuredValues(existingVal, propertyValueFor(spreadCopy, existingKey)),
              );
            }
            if (spreadCopy.properties) {
              for (const [key, val] of spreadCopy.properties) {
                if (!properties.has(key)) {
                  properties.set(key, val);
                }
              }
            }
          }
        } else {
          exactShape = false;
          visitWithOwner(property, scope, varScope, ownerBinding);
          if ("name" in property && property.name) {
            const memberName = readPropertyNameText(property.name);
            if (memberName !== null) {
              if (ts.isMethodDeclaration(property) && memberName !== "__proto__") {
                properties.set(memberName, DEFINED_ORDINARY_VALUE);
              } else {
                properties.delete(memberName);
              }
            } else {
              for (const [existingKey, existingVal] of properties) {
                properties.set(existingKey, mergeStructuredValues(existingVal, UNKNOWN_VALUE));
              }
            }
          }
        }
      }
      return {
        exactShape,
        mask: DEFINED_ORDINARY_MASK,
        originRefs: [createOriginRef()],
        properties,
        ...(!exactShape ? { overflowMask: overflowMask | UNKNOWN_MASK, unknownMembers: true } : {}),
      };
    }

    if (ts.isIdentifier(current)) {
      const mask = visitWithOwner(current, scope, varScope, ownerBinding);
      const structured = lookupStructuredBinding(scope, current.text);
      if (structured) {
        return {
          ...structured,
          mask,
        };
      }
      if (isUnshadowedSafeBuiltinObject(current, scope)) {
        return { mask, safeBuiltinObject: true };
      }
      return { mask };
    }

    if (ts.isPropertyAccessExpression(current)) {
      const baseValue = evaluateStructuredRhs(current.expression, scope, varScope);
      if (!isUnshadowedAmbientIdentifier(current.expression, scope)) {
        markActiveEvalFramesOpaque();
        flushInvocationTargets(null, { accessorsOnly: true, callerScope: scope });
      }
      return propertyValueFor(baseValue, current.name.text);
    }

    if (ts.isElementAccessExpression(current)) {
      const baseValue = evaluateStructuredRhs(current.expression, scope, varScope);
      let resultValue = UNKNOWN_VALUE;
      if (current.argumentExpression) {
        if (ts.isOptionalChain(current)) {
          visitConditionally(scope, () => visit(current.argumentExpression, scope, varScope));
        } else {
          visit(current.argumentExpression, scope, varScope);
        }
        const unwrappedArg = unwrapExpression(current.argumentExpression);
        if (ts.isStringLiteralLike(unwrappedArg)) {
          resultValue = propertyValueFor(baseValue, unwrappedArg.text);
        } else if (ts.isNumericLiteral(unwrappedArg)) {
          const idx = Number(unwrappedArg.text);
          if (Number.isInteger(idx) && idx >= 0) {
            resultValue = elementValueFor(baseValue, idx);
          } else {
            resultValue = propertyValueFor(baseValue, null);
          }
        } else {
          resultValue = propertyValueFor(baseValue, null);
        }
      }
      if (!isUnshadowedAmbientIdentifier(current.expression, scope)) {
        markActiveEvalFramesOpaque();
        flushInvocationTargets(null, { accessorsOnly: true, callerScope: scope });
      }
      return resultValue;
    }

    const mask = visitWithOwner(current, scope, varScope, ownerBinding);
    return { mask };
  }

  function resolveValueWithDefault(rawValue, defaultNode, evalScope, varScope) {
    if (!defaultNode) {
      return rawValue;
    }
    const undefState = undefStateOfMask(rawValue.mask);
    if (undefState === "always") {
      return evaluateStructuredRhs(defaultNode, evalScope, varScope);
    }
    if (undefState === "never") {
      visitInIsolatedScope(evalScope, varScope, (clonedScope, clonedVarScope) => {
        visit(defaultNode, clonedScope, clonedVarScope);
      });
      return rawValue;
    }
    const defaultValue = visitConditionally(evalScope, () =>
      evaluateStructuredRhs(defaultNode, evalScope, varScope),
    );
    return mergeStructuredValues(stripUndefinedFromMask(rawValue), defaultValue);
  }

  function declareBinding(scope, name, valueOrMask, exactCallee = null) {
    const value = typeof valueOrMask === "number" ? { mask: valueOrMask } : valueOrMask;
    scope.declaredNames.add(name);
    setBinding(scope, name, value.mask);
    setStructuredBinding(scope, name, value);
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
          const initValue = evaluateStructuredRhs(
            declaration.initializer,
            evalScope,
            varScope,
            ownerBinding,
          );
          const initCallee = resolveAssignedExactCallee(declaration.initializer, evalScope);
          declareBinding(targetScope, declaration.name.text, initValue, initCallee);
        } else {
          const initValue = evaluateStructuredRhs(declaration.initializer, evalScope, varScope);
          if (ts.isObjectBindingPattern(declaration.name)) {
            markActiveEvalFramesOpaque();
            flushInvocationTargets(null, { accessorsOnly: true, callerScope: evalScope });
          }
          bindPatternFromValue(declaration.name, initValue, evalScope, varScope, targetScope);
        }
      } else if (!ts.isIdentifier(declaration.name)) {
        bindPatternFromValue(declaration.name, UNDEFINED_VALUE, evalScope, varScope, targetScope);
      } else if (isBlockScopedDeclarationList(declarationList)) {
        clearExactCallee(targetScope, declaration.name.text);
        targetScope.structuredBindings.delete(declaration.name.text);
      }
    }
  }

  function bindPatternFromValue(bindingName, value, evalScope, varScope, targetScope) {
    if (ts.isIdentifier(bindingName)) {
      declareBinding(targetScope, bindingName.text, value);
      return;
    }

    if (ts.isObjectBindingPattern(bindingName)) {
      const excludedKeys = new Set();
      let hasDynamicExcludedKey = false;
      for (const element of bindingName.elements) {
        if (!ts.isBindingElement(element)) continue;
        if (element.propertyName && ts.isComputedPropertyName(element.propertyName)) {
          visit(element.propertyName.expression, evalScope, varScope);
        }
        if (element.dotDotDotToken) {
          const restValue = omitRestObjectValue(value, excludedKeys, hasDynamicExcludedKey);
          bindPatternFromValue(element.name, restValue, evalScope, varScope, targetScope);
          continue;
        }
        const propertyName = readBindingElementPropertyName(element);
        if (propertyName !== null) {
          excludedKeys.add(propertyName);
        } else {
          hasDynamicExcludedKey = true;
        }
        const propValue = propertyValueFor(value, propertyName);
        const memberValue = resolveValueWithDefault(propValue, element.initializer, evalScope, varScope);
        bindPatternFromValue(element.name, memberValue, evalScope, varScope, targetScope);
      }
      return;
    }

    if (ts.isArrayBindingPattern(bindingName)) {
      for (let index = 0; index < bindingName.elements.length; index += 1) {
        const element = bindingName.elements[index];
        if (!ts.isBindingElement(element)) continue;
        if (element.dotDotDotToken) {
          const restSlice = sliceRestElementValue(value, index);
          bindPatternFromValue(element.name, restSlice, evalScope, varScope, targetScope);
          continue;
        }
        const elemValue = elementValueFor(value, index);
        const memberValue = resolveValueWithDefault(elemValue, element.initializer, evalScope, varScope);
        bindPatternFromValue(element.name, memberValue, evalScope, varScope, targetScope);
      }
    }
  }

  function assignIdentifier(
    name,
    assignedValueOrMask,
    scope,
    { conditional = false, exactCallee = null } = {},
  ) {
    const assignedValue =
      typeof assignedValueOrMask === "number"
        ? { mask: assignedValueOrMask }
        : assignedValueOrMask;
    const assignedMask = assignedValue.mask;
    const isUnknown = isUnknownMask(assignedMask);
    const ownerScope = findBindingScope(scope, name);
    if (!ownerScope) {
      return;
    }
    if (isWithinCurrentFunction(scope, ownerScope)) {
      if (conditional) {
        clearExactCallee(ownerScope, name);
        const prev = ownerScope.bindings.get(name) ?? UNDEFINED_MASK;
        setBinding(ownerScope, name, prev | assignedMask);
        const prevStructured = ownerScope.structuredBindings.get(name);
        const nextHasRelevant = hasTrackableStructuredInfo(assignedValue);
        if (prevStructured && nextHasRelevant) {
          setStructuredBinding(ownerScope, name, mergeStructuredValues(prevStructured, assignedValue));
        } else if (prevStructured || nextHasRelevant) {
          const mergedShape = mergeStructuredValues(
            prevStructured ?? { mask: prev, unknownMembers: true },
            nextHasRelevant ? assignedValue : { mask: assignedMask, unknownMembers: true },
          );
          setStructuredBinding(ownerScope, name, mergedShape);
        }
      } else if (isUnknown) {
        clearExactCallee(ownerScope, name);
        const prev = ownerScope.bindings.get(name) ?? UNDEFINED_MASK;
        setBinding(ownerScope, name, (prev & KNOWN_CAP_MASK) | assignedMask);
        if (hasTrackableStructuredInfo(assignedValue)) {
          setStructuredBinding(ownerScope, name, {
            ...assignedValue,
            exactShape: false,
            unknownMembers: true,
          });
        } else {
          ownerScope.structuredBindings.delete(name);
        }
      } else {
        setExactCallee(ownerScope, name, exactCallee);
        setBinding(ownerScope, name, assignedMask);
        setStructuredBinding(ownerScope, name, assignedValue);
      }
      return;
    }
    const targetOuter = ownerScope.liveScope ?? ownerScope;
    invalidateExternalExactCallee(targetOuter, name);
    markBindingStructuredMutated(ownerScope, name);
    const overlayScope = getCurrentFunctionBoundaryScope(scope) ?? scope;
    if (conditional) {
      const prev = overlayScope.bindings.has(name)
        ? overlayScope.bindings.get(name)
        : resolveIdentifierExpressionMask(name, overlayScope.parent);
      setBinding(overlayScope, name, prev | assignedMask);
      if (hasStructuredKnownCap(assignedValue)) {
        const prevStruct = overlayScope.structuredBindings.get(name);
        const nextStruct = { ...assignedValue, exactShape: false, unknownMembers: true };
        setStructuredBinding(
          overlayScope,
          name,
          prevStruct ? mergeStructuredValues(prevStruct, nextStruct) : nextStruct,
        );
      } else {
        overlayScope.structuredBindings.delete(name);
      }
    } else if (isUnknown) {
      const prev = overlayScope.bindings.has(name)
        ? overlayScope.bindings.get(name)
        : resolveIdentifierExpressionMask(name, overlayScope.parent);
      setBinding(overlayScope, name, (prev & KNOWN_CAP_MASK) | assignedMask);
      if (hasStructuredKnownCap(assignedValue)) {
        setStructuredBinding(overlayScope, name, {
          ...assignedValue,
          exactShape: false,
          unknownMembers: true,
        });
      } else {
        overlayScope.structuredBindings.delete(name);
      }
    } else {
      setBinding(overlayScope, name, assignedMask);
      setStructuredBinding(overlayScope, name, assignedValue);
    }
    const evalFrame = currentEvalFrame();
    if (evalFrame && isLiveAncestorOrSelf(evalFrame.outerScope, targetOuter)) {
      recordCurrentOuterWrite(evalFrame, targetOuter, name, assignedValue, !conditional && !isUnknown);
    } else if (ownerScope.liveScope) {
      if (hasKnownCapMask(assignedMask)) {
        const prev = targetOuter.bindings.get(name) ?? UNDEFINED_MASK;
        setBinding(targetOuter, name, prev | (assignedMask & KNOWN_CAP_MASK));
      }
      if (hasStructuredKnownCap(assignedValue)) {
        const prevStruct = targetOuter.structuredBindings.get(name);
        const nextStruct = { ...assignedValue, exactShape: false, unknownMembers: true };
        setStructuredBinding(
          targetOuter,
          name,
          prevStruct ? mergeStructuredValues(prevStruct, nextStruct) : nextStruct,
        );
        noteOriginRefLoaderCap(collectStructuredLeafMask(assignedValue));
      }
    }
  }

  function assignMemberTarget(memberNode, rhsValue, scope, varScope) {
    const baseExpr = unwrapExpression(memberNode.expression);
    if (ts.isElementAccessExpression(memberNode) && memberNode.argumentExpression) {
      visit(memberNode.argumentExpression, scope, varScope);
    }
    let existing = null;
    if (ts.isIdentifier(baseExpr)) {
      const ownerScope = findBindingScope(scope, baseExpr.text);
      existing = ownerScope ? ownerScope.structuredBindings.get(baseExpr.text) : null;
      if (
        !existing &&
        ownerScope &&
        isWithinCurrentFunction(scope, ownerScope) &&
        (hasKnownCapMask(rhsValue.mask) || hasStructuredKnownCap(rhsValue))
      ) {
        existing = {
          mask: ownerScope.bindings.get(baseExpr.text) ?? UNKNOWN_MASK,
          originRefs: [createOriginRef()],
          unknownMembers: true,
        };
        ownerScope.structuredBindings.set(baseExpr.text, existing);
      }
      markBindingDeferredEscaped(scope, baseExpr.text);
    } else if (hasStructuredBaseExpression(baseExpr, scope)) {
      existing = evaluateStructuredRhs(baseExpr, scope, varScope);
    } else {
      visit(memberNode.expression, scope, varScope);
      return;
    }

    if (!existing) {
      return;
    }
    const refs = existing.originRefs;
    if (!refs || refs.length === 0) {
      return;
    }
    const rhsCaps = collectStructuredLeafMask(rhsValue) & KNOWN_CAP_MASK;
    if (ts.isPropertyAccessExpression(memberNode)) {
      for (const ref of refs) {
        recordOriginRefPropertyWrite(ref, memberNode.name.text, rhsValue);
      }
      noteOriginRefLoaderCap(rhsCaps);
      return;
    }
    if (ts.isElementAccessExpression(memberNode) && memberNode.argumentExpression) {
      const arg = unwrapExpression(memberNode.argumentExpression);
      if (ts.isStringLiteralLike(arg)) {
        for (const ref of refs) {
          recordOriginRefPropertyWrite(ref, arg.text, rhsValue);
        }
        noteOriginRefLoaderCap(rhsCaps);
        return;
      }
      if (ts.isNumericLiteral(arg)) {
        const idx = Number(arg.text);
        if (Number.isInteger(idx) && idx >= 0) {
          for (const ref of refs) {
            recordOriginRefElementWrite(ref, idx, rhsValue);
          }
          noteOriginRefLoaderCap(rhsCaps);
          return;
        }
      }
      for (const ref of refs) {
        markOriginRefMutated(ref);
        addOriginRefOverflow(ref, rhsCaps);
      }
      noteOriginRefLoaderCap(rhsCaps);
      return;
    }
    for (const ref of refs) {
      markOriginRefMutated(ref);
      addOriginRefOverflow(ref, rhsCaps);
    }
    noteOriginRefLoaderCap(rhsCaps);
  }

  function assignDestructuringTarget(rawTarget, value, scope, varScope) {
    const target = unwrapExpression(rawTarget);

    if (ts.isIdentifier(target)) {
      assignIdentifier(target.text, value, scope);
      return;
    }

    if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const memberValue = resolveValueWithDefault(value, target.right, scope, varScope);
      assignDestructuringTarget(target.left, memberValue, scope, varScope);
      return;
    }

    if (ts.isObjectLiteralExpression(target)) {
      const excludedKeys = new Set();
      let hasDynamicExcludedKey = false;
      for (const property of target.properties) {
        if (ts.isShorthandPropertyAssignment(property)) {
          excludedKeys.add(property.name.text);
          const propValue = propertyValueFor(value, property.name.text);
          const memberValue = resolveValueWithDefault(
            propValue,
            property.objectAssignmentInitializer,
            scope,
            varScope,
          );
          assignIdentifier(property.name.text, memberValue, scope);
        } else if (ts.isPropertyAssignment(property)) {
          if (ts.isComputedPropertyName(property.name)) {
            visit(property.name.expression, scope, varScope);
          }
          const propName = readPropertyNameText(property.name);
          if (propName !== null) {
            excludedKeys.add(propName);
          } else {
            hasDynamicExcludedKey = true;
          }
          const propValue = propertyValueFor(value, propName);
          assignDestructuringTarget(property.initializer, propValue, scope, varScope);
        } else if (ts.isSpreadAssignment(property)) {
          const restValue = omitRestObjectValue(value, excludedKeys, hasDynamicExcludedKey);
          assignDestructuringTarget(property.expression, restValue, scope, varScope);
        }
      }
      return;
    }

    if (ts.isArrayLiteralExpression(target)) {
      for (let index = 0; index < target.elements.length; index += 1) {
        const element = target.elements[index];
        if (ts.isOmittedExpression(element)) continue;
        if (ts.isSpreadElement(element)) {
          assignDestructuringTarget(
            element.expression,
            sliceRestElementValue(value, index),
            scope,
            varScope,
          );
        } else {
          assignDestructuringTarget(element, elementValueFor(value, index), scope, varScope);
        }
      }
      return;
    }

    if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) {
      assignMemberTarget(target, value, scope, varScope);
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
      return DEFINED_ORDINARY_MASK;
    }

    if (ts.isClassExpression(node)) {
      visitClassLike(node, scope, varScope, ownerBinding);
      return DEFINED_ORDINARY_MASK;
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
      return DEFINED_ORDINARY_MASK;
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
      return DEFINED_ORDINARY_MASK;
    }

    if (ts.isPropertyDeclaration(node) && !hasDeclareModifier(node) && !hasStaticModifier(node) && node.initializer) {
      visitInstancePropertyDeclaration(node, scope, varScope, ownerBinding);
      return DEFINED_ORDINARY_MASK;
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
      shadowBinding(memberScope, node.name.text, DEFINED_ORDINARY_MASK);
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

    const isExportedFn = hasExportModifier(node);

    registerDeferredEntry(node, "function", scope, varScope, {
      escaped: isExportedFn || (!effectiveOwner && !isDefaultExportFn),
      isAccessor,
      isDirectIife,
      ownerBinding: effectiveOwner,
    });
  }

  function visitFunctionLikeBody(node, outerScope, outerVarScope, callArgs = null) {
    const paramScope = createScope(outerScope, true);
    activeFunctionBoundaryScopes.push(paramScope);
    try {
      if (ts.isFunctionExpression(node) && node.name) {
        shadowBinding(paramScope, node.name.text, DEFINED_ORDINARY_MASK);
      }

      const parameters = getRuntimeParameters(node);
      for (const parameter of parameters) {
        addBindingNames(parameter.name, (name) => shadowBinding(paramScope, name));
      }

      for (let paramIndex = 0; paramIndex < parameters.length; paramIndex += 1) {
        const parameter = parameters[paramIndex];
        if (parameter.dotDotDotToken) {
          const restValue = buildRestParamValue(callArgs, paramIndex);
          bindPatternFromValue(parameter.name, restValue, paramScope, paramScope, paramScope);
          continue;
        }
        if (ts.isObjectBindingPattern(parameter.name)) {
          markActiveEvalFramesOpaque();
          flushInvocationTargets(null, { accessorsOnly: true, callerScope: paramScope });
        }
        const argValue = resolvePositionalArgValue(callArgs, paramIndex);
        const finalValue = resolveValueWithDefault(
          argValue,
          parameter.initializer,
          paramScope,
          paramScope,
        );
        bindPatternFromValue(parameter.name, finalValue, paramScope, paramScope, paramScope);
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
      if (!node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const element of node.exportClause.elements) {
          const localName = (element.propertyName ?? element.name).text;
          markBindingDeferredEscaped(scope, localName);
          markBindingStructuredMutated(scope, localName);
        }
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
      return resolveIdentifierMaskTracked(node.text, scope);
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
      return UNKNOWN_MASK;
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
      const unwrappedBase = unwrapExpression(node.expression);
      let resultMask;
      if (hasStructuredBaseExpression(unwrappedBase, scope)) {
        const baseValue = evaluateStructuredRhs(node.expression, scope, varScope);
        resultMask = propertyValueFor(baseValue, node.name.text).mask;
      } else if (isUnshadowedSafeBuiltinObject(unwrappedBase, scope)) {
        resultMask = DEFINED_ORDINARY_MASK;
      } else {
        const targetMask = visit(node.expression, scope, varScope);
        const derived = propertyMaskFor(targetMask, node.name.text);
        resultMask =
          derived !== CAP_NONE
            ? derived | DEFINED_ORDINARY_MASK | (targetMask & CAP_UNKNOWN)
            : UNKNOWN_MASK;
      }
      if (!isUnshadowedAmbientIdentifier(node.expression, scope)) {
        markActiveEvalFramesOpaque();
        flushInvocationTargets(null, { accessorsOnly: true, callerScope: scope });
      }
      return resultMask;
    }

    if (ts.isElementAccessExpression(node)) {
      const unwrappedBase = unwrapExpression(node.expression);
      const needsStructured = hasStructuredBaseExpression(unwrappedBase, scope);
      const isSafeBuiltin = !needsStructured && isUnshadowedSafeBuiltinObject(unwrappedBase, scope);
      const baseValue = needsStructured
        ? evaluateStructuredRhs(node.expression, scope, varScope)
        : null;
      const targetMask =
        !needsStructured && !isSafeBuiltin ? visit(node.expression, scope, varScope) : CAP_NONE;
      let resultMask = UNKNOWN_MASK;
      if (node.argumentExpression) {
        if (ts.isOptionalChain(node)) {
          visitConditionally(scope, () => visit(node.argumentExpression, scope, varScope));
        } else {
          visit(node.argumentExpression, scope, varScope);
        }
        const unwrappedArg = unwrapExpression(node.argumentExpression);
        if (needsStructured) {
          if (ts.isStringLiteralLike(unwrappedArg)) {
            resultMask = propertyValueFor(baseValue, unwrappedArg.text).mask;
          } else if (ts.isNumericLiteral(unwrappedArg)) {
            const idx = Number(unwrappedArg.text);
            if (Number.isInteger(idx) && idx >= 0) {
              resultMask = elementValueFor(baseValue, idx).mask;
            } else {
              resultMask = propertyValueFor(baseValue, null).mask;
            }
          } else {
            resultMask = propertyValueFor(baseValue, null).mask;
          }
        } else if (isSafeBuiltin) {
          resultMask = ts.isStringLiteralLike(unwrappedArg)
            ? DEFINED_ORDINARY_MASK
            : DEFINED_ORDINARY_MASK | UNDEFINED_MASK;
        } else if (ts.isStringLiteralLike(unwrappedArg)) {
          const derived = propertyMaskFor(targetMask, unwrappedArg.text);
          if (derived !== CAP_NONE) {
            resultMask = derived | DEFINED_ORDINARY_MASK | (targetMask & CAP_UNKNOWN);
          }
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
      let receiverValue = null;

      if (unwrappedCallee.kind === ts.SyntaxKind.ImportKeyword) {
        calleeMask = CAP_DYNAMIC_IMPORT | DEFINED_ORDINARY_MASK;
        sawAnyLoaderCapability = true;
      } else if (ts.isIdentifier(unwrappedCallee)) {
        directEntries = lookupDeferredEntries(scope, unwrappedCallee.text);
        exactEntry = lookupExactCallee(scope, unwrappedCallee.text);
        calleeMask = resolveIdentifierMaskTracked(unwrappedCallee.text, scope);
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
        calleeMask = DEFINED_ORDINARY_MASK;
      } else if (
        ts.isPropertyAccessExpression(unwrappedCallee) &&
        ts.isIdentifier(unwrapExpression(unwrappedCallee.expression))
      ) {
        const baseIdent = unwrapExpression(unwrappedCallee.expression);
        directEntries = lookupDeferredEntries(scope, baseIdent.text);
        const baseMask = resolveIdentifierMaskTracked(baseIdent.text, scope);
        const baseStructured = lookupStructuredBinding(scope, baseIdent.text);
        if (baseStructured) {
          receiverValue = { ...baseStructured, mask: baseMask };
          calleeMask = propertyValueFor(receiverValue, unwrappedCallee.name.text).mask;
        } else if (isUnshadowedSafeBuiltinObject(baseIdent, scope)) {
          calleeMask = DEFINED_ORDINARY_MASK;
        } else {
          const derived = propertyMaskFor(baseMask, unwrappedCallee.name.text);
          calleeMask =
            derived !== CAP_NONE
              ? derived | DEFINED_ORDINARY_MASK | (baseMask & CAP_UNKNOWN)
              : UNKNOWN_MASK;
        }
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
        const baseMask = resolveIdentifierMaskTracked(baseIdent.text, scope);
        const baseStructured = lookupStructuredBinding(scope, baseIdent.text);
        if (baseStructured) {
          receiverValue = { ...baseStructured, mask: baseMask };
        }
        if (unwrappedCallee.argumentExpression) {
          if (ts.isOptionalChain(unwrappedCallee)) {
            visitConditionally(scope, () => visit(unwrappedCallee.argumentExpression, scope, varScope));
          } else {
            visit(unwrappedCallee.argumentExpression, scope, varScope);
          }
          const unwrappedArg = unwrapExpression(unwrappedCallee.argumentExpression);
          if (receiverValue) {
            if (ts.isStringLiteralLike(unwrappedArg)) {
              calleeMask = propertyValueFor(receiverValue, unwrappedArg.text).mask;
            } else if (ts.isNumericLiteral(unwrappedArg)) {
              const idx = Number(unwrappedArg.text);
              if (Number.isInteger(idx) && idx >= 0) {
                calleeMask = elementValueFor(receiverValue, idx).mask;
              } else {
                calleeMask = propertyValueFor(receiverValue, null).mask;
              }
            } else {
              calleeMask = propertyValueFor(receiverValue, null).mask;
            }
          } else if (ts.isStringLiteralLike(unwrappedArg)) {
            const derived = propertyMaskFor(baseMask, unwrappedArg.text);
            if (derived !== CAP_NONE) {
              calleeMask = derived | DEFINED_ORDINARY_MASK | (baseMask & CAP_UNKNOWN);
            }
          }
        }
        if (!isUnshadowedAmbientIdentifier(baseIdent, scope)) {
          markActiveEvalFramesOpaque();
          flushInvocationTargets(directEntries, { accessorsOnly: true, callerScope: scope });
        }
      } else if (
        ts.isPropertyAccessExpression(unwrappedCallee) &&
        hasStructuredBaseExpression(unwrappedCallee.expression, scope)
      ) {
        receiverValue = evaluateStructuredRhs(unwrappedCallee.expression, scope, varScope);
        calleeMask = propertyValueFor(receiverValue, unwrappedCallee.name.text).mask;
        markActiveEvalFramesOpaque();
        flushInvocationTargets(null, { accessorsOnly: true, callerScope: scope });
      } else if (
        ts.isElementAccessExpression(unwrappedCallee) &&
        hasStructuredBaseExpression(unwrappedCallee.expression, scope)
      ) {
        receiverValue = evaluateStructuredRhs(unwrappedCallee.expression, scope, varScope);
        if (unwrappedCallee.argumentExpression) {
          if (ts.isOptionalChain(unwrappedCallee)) {
            visitConditionally(scope, () => visit(unwrappedCallee.argumentExpression, scope, varScope));
          } else {
            visit(unwrappedCallee.argumentExpression, scope, varScope);
          }
          const unwrappedArg = unwrapExpression(unwrappedCallee.argumentExpression);
          if (ts.isStringLiteralLike(unwrappedArg)) {
            calleeMask = propertyValueFor(receiverValue, unwrappedArg.text).mask;
          } else if (ts.isNumericLiteral(unwrappedArg)) {
            const idx = Number(unwrappedArg.text);
            if (Number.isInteger(idx) && idx >= 0) {
              calleeMask = elementValueFor(receiverValue, idx).mask;
            } else {
              calleeMask = propertyValueFor(receiverValue, null).mask;
            }
          } else {
            calleeMask = propertyValueFor(receiverValue, null).mask;
          }
        }
        markActiveEvalFramesOpaque();
        flushInvocationTargets(null, { accessorsOnly: true, callerScope: scope });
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

      const isDirectUnconditionalCall =
        !ts.isOptionalChain(node) && isDirectDefiniteEligible(exactEntry);

      let callArgs = null;
      const evaluateCallArguments = () => {
        if (isDirectUnconditionalCall) {
          const values = [];
          let hasUnknownSpread = false;
          let spreadOverflowMask = CAP_NONE;
          for (const arg of node.arguments) {
            if (ts.isSpreadElement(arg)) {
              const spreadVal = evaluateStructuredRhs(arg.expression, scope, varScope);
              if (!hasUnknownSpread && isExactUnmutatedStructured(spreadVal) && spreadVal.elements) {
                for (const item of spreadVal.elements) {
                  values.push(item);
                }
              } else {
                hasUnknownSpread = true;
                spreadOverflowMask |= collectStructuredLeafMask(spreadVal);
              }
            } else if (!hasUnknownSpread) {
              values.push(evaluateStructuredRhs(arg, scope, varScope));
            } else {
              const tailVal = evaluateStructuredRhs(arg, scope, varScope);
              spreadOverflowMask |= collectStructuredLeafMask(tailVal);
            }
          }
          callArgs = { hasUnknownSpread, spreadOverflowMask, values };
        } else {
          const isReadOnlySafe = isReadOnlySafeBuiltinCall(unwrappedCallee, scope);
          const isObjectAssign =
            !isReadOnlySafe &&
            isUnshadowedObjectAssignCall(unwrappedCallee, scope) &&
            node.arguments.length >= 1 &&
            !node.arguments.some((arg) => ts.isSpreadElement(arg));
          const argValues = [];
          let combinedArgCaps = CAP_NONE;
          for (const arg of node.arguments) {
            const argExpr = ts.isSpreadElement(arg) ? arg.expression : arg;
            const argVal = evaluateStructuredRhs(argExpr, scope, varScope);
            argValues.push(argVal);
            combinedArgCaps |= collectStructuredLeafMask(argVal) & KNOWN_CAP_MASK;
          }
          if (isObjectAssign) {
            let targetVal = argValues[0];
            const rawTarget = unwrapExpression(node.arguments[0]);
            if (
              (!targetVal.originRefs || targetVal.originRefs.length === 0) &&
              ts.isIdentifier(rawTarget) &&
              combinedArgCaps !== CAP_NONE
            ) {
              const targetOwner = findBindingScope(scope, rawTarget.text);
              if (targetOwner && isWithinCurrentFunction(scope, targetOwner)) {
                targetVal = {
                  mask: targetOwner.bindings.get(rawTarget.text) ?? UNKNOWN_MASK,
                  originRefs: [createOriginRef()],
                  unknownMembers: true,
                };
                targetOwner.structuredBindings.set(rawTarget.text, targetVal);
              }
            }
            if (targetVal.originRefs && targetVal.originRefs.length > 0) {
              for (const ref of targetVal.originRefs) {
                markOriginRefMutated(ref);
              }
              for (let srcIndex = 1; srcIndex < argValues.length; srcIndex += 1) {
                const srcCopy = omitRestObjectValue(argValues[srcIndex], EMPTY_STRING_SET, false);
                if (srcCopy.properties) {
                  for (const [k, v] of srcCopy.properties) {
                    for (const ref of targetVal.originRefs) {
                      recordOriginRefPropertyWrite(ref, k, v);
                    }
                  }
                }
                if (!isExactUnmutatedStructured(srcCopy)) {
                  const srcOverflow = (srcCopy.overflowMask ?? CAP_NONE) & KNOWN_CAP_MASK;
                  for (const ref of targetVal.originRefs) {
                    addOriginRefOverflow(ref, srcOverflow);
                  }
                }
              }
              noteOriginRefLoaderCap(combinedArgCaps);
            }
          } else if (!isReadOnlySafe) {
            if (receiverValue) {
              markStructuredValueMutated(receiverValue, combinedArgCaps);
            }
            for (const argVal of argValues) {
              markStructuredValueMutated(argVal, combinedArgCaps);
            }
          }
        }
      };
      if (ts.isOptionalChain(node)) {
        visitConditionally(scope, evaluateCallArguments);
      } else {
        evaluateCallArguments();
      }

      if (isDirectUnconditionalCall) {
        evaluateDeferredEntry(exactEntry, {
          callArgs,
          callerScope: scope,
          isDirectCall: true,
        });
      } else {
        markActiveEvalFramesOpaque();
        flushInvocationTargets(directEntries, { callerScope: scope });
      }

      let returnMask = CAP_NONE;
      let isKnownReturn = false;
      if (calleeMask & CAP_CREATE_REQUIRE) {
        returnMask |= CAP_REQUIRE | DEFINED_ORDINARY_MASK;
        if (!isUnknownMask(calleeMask)) {
          isKnownReturn = true;
        }
      }
      if (
        (calleeMask & (CAP_REQUIRE | CAP_DYNAMIC_IMPORT)) &&
        unwrappedFirstArg &&
        ts.isStringLiteralLike(unwrappedFirstArg) &&
        isNodeModuleSpecifier(unwrappedFirstArg.text)
      ) {
        returnMask |= CAP_NODE_MODULE_NS | DEFINED_ORDINARY_MASK;
        if (!isUnknownMask(calleeMask)) {
          isKnownReturn = true;
        }
      }
      if (!isKnownReturn && isKnownSafeBuiltinCall(unwrappedCallee, scope)) {
        returnMask |= DEFINED_ORDINARY_MASK | UNDEFINED_MASK;
        isKnownReturn = true;
      }
      if (!isKnownReturn) {
        returnMask |= UNKNOWN_MASK;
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
        const argValues = [];
        let combinedArgCaps = CAP_NONE;
        for (const arg of node.arguments) {
          const argExpr = ts.isSpreadElement(arg) ? arg.expression : arg;
          const argVal = evaluateStructuredRhs(argExpr, scope, varScope);
          argValues.push(argVal);
          combinedArgCaps |= collectStructuredLeafMask(argVal) & KNOWN_CAP_MASK;
        }
        for (const argVal of argValues) {
          markStructuredValueMutated(argVal, combinedArgCaps);
        }
      }
      markActiveEvalFramesOpaque();
      flushInvocationTargets(null, { callerScope: scope });
      return isKnownSafeBuiltinConstructor(node.expression, scope)
        ? DEFINED_ORDINARY_MASK
        : UNKNOWN_MASK;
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
      const isDirectTag = isDirectDefiniteEligible(exactEntry);
      let callArgs = null;
      if (isDirectTag) {
        const spanValues = [];
        if (ts.isTemplateExpression(node.template)) {
          for (const span of node.template.templateSpans) {
            spanValues.push(evaluateStructuredRhs(span.expression, scope, varScope));
          }
        } else {
          visit(node.template, scope, varScope);
        }
        const stringsArr = {
          elements: Array.from({ length: spanValues.length + 1 }, () => DEFINED_ORDINARY_VALUE),
          exactShape: true,
          mask: DEFINED_ORDINARY_MASK,
          originRefs: [createOriginRef()],
        };
        callArgs = {
          hasUnknownSpread: false,
          spreadOverflowMask: CAP_NONE,
          values: [stringsArr, ...spanValues],
        };
      } else if (ts.isTemplateExpression(node.template)) {
        const spanValues = [];
        let combinedSpanCaps = CAP_NONE;
        for (const span of node.template.templateSpans) {
          const val = evaluateStructuredRhs(span.expression, scope, varScope);
          spanValues.push(val);
          combinedSpanCaps |= collectStructuredLeafMask(val) & KNOWN_CAP_MASK;
        }
        for (const val of spanValues) {
          markStructuredValueMutated(val, combinedSpanCaps);
        }
      } else {
        visit(node.template, scope, varScope);
      }
      if (isDirectTag) {
        evaluateDeferredEntry(exactEntry, {
          callArgs,
          callerScope: scope,
          isDirectCall: true,
        });
      } else {
        markActiveEvalFramesOpaque();
        flushInvocationTargets(directEntries, { callerScope: scope });
      }
      return UNKNOWN_MASK;
    }

    if (ts.isVariableStatement(node) && !hasDeclareModifier(node)) {
      const targetScope = isBlockScopedDeclarationList(node.declarationList) ? scope : varScope;
      evaluateVariableDeclarationList(node.declarationList, scope, varScope, targetScope);
      if (hasExportModifier(node)) {
        for (const declaration of node.declarationList.declarations) {
          addBindingNames(declaration.name, (name) => {
            markBindingDeferredEscaped(targetScope, name);
            markBindingStructuredMutated(targetScope, name);
          });
        }
      }
      return CAP_NONE;
    }

    if (ts.isBinaryExpression(node)) {
      const operatorKind = node.operatorToken.kind;

      if (operatorKind === ts.SyntaxKind.EqualsToken) {
        const leftTarget = unwrapExpression(node.left);
        if (ts.isIdentifier(leftTarget)) {
          const bindingScope = findBindingScope(scope, leftTarget.text);
          const ownerBinding = bindingScope ? { name: leftTarget.text, scope: bindingScope } : null;
          const assignedValue = evaluateStructuredRhs(node.right, scope, varScope, ownerBinding);
          const assignedCallee = resolveAssignedExactCallee(node.right, scope);
          assignIdentifier(leftTarget.text, assignedValue, scope, {
            exactCallee: assignedCallee,
          });
          return assignedValue.mask;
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
        if (ts.isPropertyAccessExpression(leftTarget) || ts.isElementAccessExpression(leftTarget)) {
          const assignedValue = evaluateStructuredRhs(node.right, scope, varScope);
          assignMemberTarget(leftTarget, assignedValue, scope, varScope);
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
          const currentMask = resolveIdentifierMaskTracked(leftTarget.text, scope);
          const rightValue = visitConditionally(scope, () =>
            evaluateStructuredRhs(node.right, scope, varScope),
          );
          const nextMask = currentMask | rightValue.mask;
          assignIdentifier(leftTarget.text, rightValue, scope, { conditional: true });
          return nextMask;
        }
        if (ts.isPropertyAccessExpression(leftTarget) || ts.isElementAccessExpression(leftTarget)) {
          const currentMask = visit(leftTarget, scope, varScope);
          const rightValue = visitConditionally(scope, () =>
            evaluateStructuredRhs(node.right, scope, varScope),
          );
          assignMemberTarget(leftTarget, rightValue, scope, varScope);
          return currentMask | rightValue.mask;
        }
        visit(node.left, scope, varScope);
        return visitConditionally(scope, () => visit(node.right, scope, varScope));
      }

      if (operatorKind === ts.SyntaxKind.AmpersandAmpersandEqualsToken) {
        const leftTarget = unwrapExpression(node.left);
        if (ts.isIdentifier(leftTarget)) {
          const currentMask = resolveIdentifierMaskTracked(leftTarget.text, scope);
          const rightValue = visitConditionally(scope, () =>
            evaluateStructuredRhs(node.right, scope, varScope),
          );
          const mergedMask = rightValue.mask | (currentMask & VAL_MAY_BE_UNDEFINED);
          assignIdentifier(leftTarget.text, { ...rightValue, mask: mergedMask }, scope);
          return mergedMask;
        }
        if (ts.isPropertyAccessExpression(leftTarget) || ts.isElementAccessExpression(leftTarget)) {
          const currentMask = visit(leftTarget, scope, varScope);
          const rightValue = visitConditionally(scope, () =>
            evaluateStructuredRhs(node.right, scope, varScope),
          );
          assignMemberTarget(leftTarget, rightValue, scope, varScope);
          return rightValue.mask | (currentMask & VAL_MAY_BE_UNDEFINED);
        }
        visit(node.left, scope, varScope);
        return visitConditionally(scope, () => visit(node.right, scope, varScope));
      }

      if (isNonLogicalCompoundAssignmentToken(operatorKind)) {
        const leftTarget = unwrapExpression(node.left);
        if (ts.isIdentifier(leftTarget)) {
          visit(node.right, scope, varScope);
          assignIdentifier(leftTarget.text, DEFINED_ORDINARY_VALUE, scope);
          return DEFINED_ORDINARY_MASK;
        }
        if (ts.isPropertyAccessExpression(leftTarget) || ts.isElementAccessExpression(leftTarget)) {
          visit(node.right, scope, varScope);
          assignMemberTarget(leftTarget, DEFINED_ORDINARY_VALUE, scope, varScope);
          return DEFINED_ORDINARY_MASK;
        }
        visit(node.left, scope, varScope);
        visit(node.right, scope, varScope);
        return DEFINED_ORDINARY_MASK;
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
        const rightMask = visitConditionally(scope, () => visit(node.right, scope, varScope));
        return rightMask | DEFINED_ORDINARY_MASK | (leftMask & VAL_MAY_BE_UNDEFINED);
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
      return DEFINED_ORDINARY_MASK;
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
      return DEFINED_ORDINARY_MASK;
    }

    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      if (!hasDeclareModifier(node)) {
        visitClassLike(node, scope, varScope, null);
      }
      return DEFINED_ORDINARY_MASK;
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
      let exceptionExitState = exceptionState;
      try {
        if (node.catchClause) {
          restoreState(trackedScopes, exceptionState);
          if (node.finallyBlock) {
            const catchTryFrame = {
              everLoaders: trackedScopes.map(() => new Map()),
              everOuterWrites: new Map(),
              mutatedCallees: trackedScopes.map(() => new Set()),
              scopes: trackedScopes,
            };
            activeTryFrames.push(catchTryFrame);
            try {
              visit(node.catchClause, scope, varScope);
            } finally {
              activeTryFrames.pop();
            }
            const afterCatch = snapshotState(trackedScopes);
            exceptionExitState = buildTryExceptionState(
              trackedScopes,
              exceptionState,
              afterCatch,
              catchTryFrame,
            );
            mergeTrackedState(trackedScopes, beforeTry, afterTry, afterCatch);
          } else {
            visit(node.catchClause, scope, varScope);
            const afterCatch = snapshotState(trackedScopes);
            mergeTrackedState(trackedScopes, beforeTry, afterTry, afterCatch);
          }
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
        if (!sawAnyLoaderCapability || finallySplitDepth >= 4) {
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
          finallyEntrySnaps.push(exceptionExitState);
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
        } else {
          const evaluatedFinallies = [];
          const runFinallyForSnapshot = (entrySnap) => {
            for (const cached of evaluatedFinallies) {
              if (statesEqual(cached.entry, entrySnap)) {
                return cached.exit;
              }
            }
            restoreState(trackedScopes, entrySnap);
            finallySplitDepth += 1;
            try {
              visit(node.finallyBlock, scope, varScope);
            } finally {
              finallySplitDepth -= 1;
            }
            const exitSnap = snapshotState(trackedScopes);
            evaluatedFinallies.push({ entry: entrySnap, exit: exitSnap });
            return exitSnap;
          };

          const mergeSnapshotList = (snaps) => {
            restoreState(trackedScopes, snaps[0]);
            for (let index = 1; index < snaps.length; index += 1) {
              const cur = snapshotState(trackedScopes);
              mergeTrackedState(trackedScopes, cur, cur, snaps[index]);
            }
            return snapshotState(trackedScopes);
          };

          let normalExitResult = null;
          if (!normalAfterTryCatch.terminated) {
            normalExitResult = runFinallyForSnapshot(normalAfterTryCatch);
          }

          if (finallyFrame && finallyFrame.returnSnapshots.length > 0) {
            const mergedReturnEntry = mergeSnapshotList(finallyFrame.returnSnapshots);
            const returnExit = runFinallyForSnapshot(mergedReturnEntry);
            if (!returnExit.terminated) {
              restoreState(trackedScopes, returnExit);
              recordReturnSnapshot();
            }
          }

          if (finallyFrame && finallyFrame.pendingJumps.length > 0) {
            const jumpGroups = [];
            for (const jump of finallyFrame.pendingJumps) {
              let group = jumpGroups.find(
                (item) => item.targetFrame === jump.targetFrame && item.kind === jump.kind,
              );
              if (!group) {
                group = { kind: jump.kind, snapshots: [], targetFrame: jump.targetFrame };
                jumpGroups.push(group);
              }
              group.snapshots.push(jump.snapshot);
            }
            for (const group of jumpGroups) {
              const mergedJumpEntry = mergeSnapshotList(group.snapshots);
              const jumpExit = runFinallyForSnapshot(mergedJumpEntry);
              if (!jumpExit.terminated) {
                restoreState(trackedScopes, jumpExit);
                recordJumpOutSnapshot(group.targetFrame, group.kind);
              }
            }
          }

          // Evaluate finally on the exception propagation path:
          // - catches any direct loader call inside finally itself,
          // - records any exception-suppressing return/break/continue inside finally,
          // - widens outer tryFrames / everOuterWrites,
          // - does NOT leak into the normal fallthrough state after try/finally!
          runFinallyForSnapshot(exceptionExitState);

          if (normalExitResult) {
            restoreState(trackedScopes, normalExitResult);
          } else {
            restoreState(trackedScopes, normalAfterTryCatch);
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
        bindPatternFromValue(
          node.variableDeclaration.name,
          UNKNOWN_VALUE,
          catchScope,
          varScope,
          catchScope,
        );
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
      if (condStatic.known && condStatic.truthy) {
        visitGuaranteedEntryLoop(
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
      let condAlwaysTruthy = !node.condition;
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
        condAlwaysTruthy = condStatic.known && condStatic.truthy;
      }
      const runBody = () => {
        visit(node.statement, loopScope, varScope);
      };
      const runConditionAfterBody = node.condition
        ? () => {
            visit(node.condition, loopScope, varScope);
          }
        : null;
      const runIncrementor = node.incrementor
        ? () => {
            visit(node.incrementor, loopScope, varScope);
          }
        : null;
      if (condAlwaysTruthy) {
        const runUnreachableIncrementor = node.incrementor
          ? () => {
              visitInIsolatedScope(loopScope, varScope, (clonedScope, clonedVarScope) => {
                visit(node.incrementor, clonedScope, clonedVarScope);
              });
            }
          : null;
        visitGuaranteedEntryLoop(
          loopScope,
          labels,
          runBody,
          runConditionAfterBody,
          runIncrementor,
          runUnreachableIncrementor,
        );
      } else {
        visitPossiblyZeroIterationLoop(
          loopScope,
          labels,
          runBody,
          runConditionAfterBody,
          runIncrementor,
        );
      }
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
      let iterItemValue = DEFINED_ORDINARY_VALUE;
      if (ts.isForOfStatement(node)) {
        const iterableValue = evaluateStructuredRhs(node.expression, loopScope, varScope);
        if (isExactUnmutatedStructured(iterableValue) && iterableValue.elements) {
          if (iterableValue.elements.length === 0) {
            iterItemValue = UNDEFINED_VALUE;
          } else {
            iterItemValue = iterableValue.elements[0];
            for (let i = 1; i < iterableValue.elements.length; i += 1) {
              iterItemValue = mergeStructuredValues(iterItemValue, iterableValue.elements[i]);
            }
          }
        } else {
          iterItemValue = { mask: collectStructuredLeafMask(iterableValue) | UNKNOWN_MASK };
        }
      } else {
        visit(node.expression, loopScope, varScope);
      }
      visitPossiblyZeroIterationLoop(loopScope, labels, () => {
        if (ts.isVariableDeclarationList(node.initializer)) {
          const targetScope = isBlockScopedDeclarationList(node.initializer) ? loopScope : varScope;
          for (const declaration of node.initializer.declarations) {
            if (declaration.type) {
              visitTypeNode(declaration.type);
            }
            bindPatternFromValue(declaration.name, iterItemValue, loopScope, varScope, targetScope);
          }
        } else {
          assignDestructuringTarget(node.initializer, iterItemValue, loopScope, varScope);
        }
        visit(node.statement, loopScope, varScope);
      });
      return CAP_NONE;
    }

    if (ts.isDeleteExpression(node)) {
      const target = unwrapExpression(node.expression);
      if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) {
        if (ts.isElementAccessExpression(target) && target.argumentExpression) {
          visit(target.argumentExpression, scope, varScope);
        }
        const baseExpr = unwrapExpression(target.expression);
        let baseValue = null;
        if (ts.isIdentifier(baseExpr)) {
          baseValue = lookupStructuredBinding(scope, baseExpr.text);
          markBindingDeferredEscaped(scope, baseExpr.text);
        } else if (hasStructuredBaseExpression(baseExpr, scope)) {
          baseValue = evaluateStructuredRhs(baseExpr, scope, varScope);
        } else {
          visit(target.expression, scope, varScope);
        }
        if (baseValue && baseValue.originRefs) {
          for (const ref of baseValue.originRefs) {
            markOriginRefMutated(ref);
          }
        }
        return DEFINED_ORDINARY_MASK;
      }
      visit(node.expression, scope, varScope);
      return DEFINED_ORDINARY_MASK;
    }

    if (ts.isVoidExpression(node)) {
      visit(node.expression, scope, varScope);
      return UNDEFINED_MASK;
    }

    if (node.kind === ts.SyntaxKind.ThisKeyword || node.kind === ts.SyntaxKind.SuperKeyword) {
      return UNKNOWN_MASK;
    }

    ts.forEachChild(node, (child) => {
      visit(child, scope, varScope);
    });
    if (isKnownDefinedOrdinaryNode(node)) {
      return DEFINED_ORDINARY_MASK;
    }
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
      const hasDefault = node.clauses.some((clause) => ts.isDefaultClause(clause));
      for (const clause of node.clauses) {
        if (ts.isCaseClause(clause)) {
          visitConditionally(caseScope, () => visit(clause.expression, caseScope, varScope));
        }
      }
      const switchEntry = snapshotState(trackedScopes);
      let fallthroughState = null;
      for (const clause of node.clauses) {
        if (!fallthroughState || fallthroughState.terminated) {
          restoreState(trackedScopes, switchEntry);
        } else {
          restoreState(trackedScopes, switchEntry);
          const cur = snapshotState(trackedScopes);
          mergeTrackedState(trackedScopes, cur, cur, fallthroughState);
        }
        visitStatementList(clause.statements, caseScope, varScope);
        fallthroughState = snapshotState(trackedScopes);
      }
      const normalExits = [];
      if (!hasDefault) {
        normalExits.push(switchEntry);
      }
      if (fallthroughState && !fallthroughState.terminated) {
        normalExits.push(fallthroughState);
      }
      for (const snap of frame.breakSnapshots) {
        normalExits.push(snap);
      }
      if (normalExits.length === 0) {
        restoreState(trackedScopes, switchEntry);
        currentTerminated = true;
      } else {
        restoreState(trackedScopes, normalExits[0]);
        for (let index = 1; index < normalExits.length; index += 1) {
          const current = snapshotState(trackedScopes);
          mergeTrackedState(trackedScopes, current, current, normalExits[index]);
        }
      }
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
    structuredBindings: new Map(),
  };
}

function cloneScopeChain(
  scope,
  varScope,
  propagateLoaderWidening,
  isolateOriginRefs = !propagateLoaderWidening,
) {
  const scopeMap = new Map();
  const refCloneMap = isolateOriginRefs ? new Map() : null;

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
    const clonedStructured = new Map();
    if (refCloneMap) {
      for (const [name, value] of original.structuredBindings) {
        clonedStructured.set(name, cloneStructuredValueOriginRefs(value, refCloneMap));
      }
    } else {
      for (const [name, value] of original.structuredBindings) {
        clonedStructured.set(name, value);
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
      structuredBindings: clonedStructured,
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
  const prevKnown = (prev ?? CAP_NONE) & KNOWN_CAP_MASK;
  const nextKnown = mask & KNOWN_CAP_MASK;
  scope.bindings.set(name, mask);
  if (nextKnown !== CAP_NONE && (prevKnown & nextKnown) !== nextKnown) {
    scope.loaderVersion += 1;
    return true;
  }
  return false;
}

function declareScopeBinding(scope, name, mask) {
  scope.declaredNames.add(name);
  scope.exactCallees.set(name, null);
  scope.structuredBindings.delete(name);
  return setScopeBinding(scope, name, mask);
}

function shadowBinding(scope, name, initialMask = UNDEFINED_MASK) {
  scope.declaredNames.add(name);
  scope.bindings.set(name, initialMask);
  scope.exactCallees.set(name, null);
  scope.structuredBindings.delete(name);
}

function cloneOuterWritesMap(outerWrites) {
  if (!outerWrites || outerWrites.size === 0) {
    return new Map();
  }
  const cloned = new Map();
  for (const [targetOuter, nameMap] of outerWrites) {
    const inner = new Map();
    for (const [name, entry] of nameMap) {
      inner.set(name, {
        definite: entry.definite,
        mask: entry.mask,
        value: entry.value ?? null,
      });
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
      let value = null;
      if (a && b) {
        mask = a.mask | b.mask;
        definite = a.definite && b.definite && !isUnknownMask(mask);
        if (a.value || b.value) {
          value = mergeStructuredValues(
            a.value ?? { mask: a.mask, unknownMembers: true },
            b.value ?? { mask: b.mask, unknownMembers: true },
          );
        }
      } else if (a) {
        mask = a.mask;
        definite = false;
        if (a.value && hasStructuredKnownCap(a.value)) {
          value = { ...a.value, exactShape: false, unknownMembers: true };
        }
      } else if (b) {
        mask = b.mask;
        definite = false;
        if (b.value && hasStructuredKnownCap(b.value)) {
          value = { ...b.value, exactShape: false, unknownMembers: true };
        }
      }
      if (
        definite ||
        (mask & CAP_OR_UNKNOWN_MASK) !== CAP_NONE ||
        Boolean(value && hasStructuredKnownCap(value))
      ) {
        if (!mergedInner) {
          mergedInner = new Map();
        }
        mergedInner.set(name, { definite, mask, value });
      }
    }
    if (mergedInner && mergedInner.size > 0) {
      result.set(targetOuter, mergedInner);
    }
  }
  return result;
}

function widenEverOuterWrites(everMap, targetOuter, name, mask) {
  const knownMask = mask & KNOWN_CAP_MASK;
  if (knownMask === CAP_NONE) {
    return;
  }
  let inner = everMap.get(targetOuter);
  if (!inner) {
    inner = new Map();
    everMap.set(targetOuter, inner);
  }
  const prev = inner.get(name) ?? CAP_NONE;
  if ((prev & knownMask) !== knownMask) {
    inner.set(name, prev | knownMask);
  }
}

function setOuterWriteEntry(outerWrites, targetOuter, name, mask, definite, value = null) {
  const isUnknown = isUnknownMask(mask);
  const effectiveDefinite = definite && !isUnknown;
  let inner = outerWrites.get(targetOuter);
  if (effectiveDefinite) {
    if (!inner) {
      inner = new Map();
      outerWrites.set(targetOuter, inner);
    }
    inner.set(name, { definite: true, mask, value });
    return;
  }
  const existing = inner?.get(name);
  const nonExactVal =
    value && hasStructuredKnownCap(value)
      ? { ...value, exactShape: false, unknownMembers: true }
      : null;
  if (existing) {
    let nextValue = existing.value ?? null;
    if (nonExactVal) {
      nextValue = nextValue
        ? mergeStructuredValues(nextValue, nonExactVal)
        : nonExactVal;
    } else if (isUnknown && nextValue && !hasStructuredKnownCap(nextValue)) {
      nextValue = null;
    } else if (isUnknown && nextValue) {
      nextValue = { ...nextValue, exactShape: false, unknownMembers: true };
    }
    inner.set(name, {
      definite: isUnknown ? false : existing.definite,
      mask: existing.mask | mask,
      value: nextValue,
    });
  } else if ((mask & CAP_OR_UNKNOWN_MASK) !== CAP_NONE || nonExactVal) {
    if (!inner) {
      inner = new Map();
      outerWrites.set(targetOuter, inner);
    }
    inner.set(name, { definite: false, mask, value: nonExactVal });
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
          ? UNDEFINED_MASK
          : resolveSnapshotMask(trackedScopes, beforeTry.scopeBindings, index + 1, key);
      const maskB = hasB
        ? mapB.get(key)
        : isDeclaredHere
          ? UNDEFINED_MASK
          : resolveSnapshotMask(trackedScopes, afterTry.scopeBindings, index + 1, key);
      const everMask = (everMap.get(key) ?? CAP_NONE) & KNOWN_CAP_MASK;
      const combined = maskA | maskB | everMask;
      if (isDeclaredHere || (hasA && hasB) || (combined & CAP_OR_UNKNOWN_MASK) !== CAP_NONE) {
        merged.set(key, combined);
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

  const mergedStructured = [];
  for (let index = 0; index < trackedScopes.length; index += 1) {
    const mapA = beforeTry.scopeStructured[index];
    const mapB = afterTry.scopeStructured[index];
    const merged = new Map();
    const keys = new Set([...mapA.keys(), ...mapB.keys()]);
    for (const key of keys) {
      const a = mapA.get(key);
      const b = mapB.get(key);
      if (a && b) {
        merged.set(key, mergeStructuredValues(a, b));
      } else {
        const only = a ?? b;
        const otherMask = mergedBindings[index].get(key) ?? UNKNOWN_MASK;
        merged.set(key, mergeStructuredValues(only, { mask: otherMask, unknownMembers: true }));
      }
    }
    mergedStructured.push(merged);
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
    scopeStructured: mergedStructured,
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
      return UNDEFINED_MASK;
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
          ? UNDEFINED_MASK
          : resolveSnapshotMask(scopes, branchA, index + 1, key);
      const maskB = hasB
        ? mapB.get(key)
        : isDeclaredHere
          ? UNDEFINED_MASK
          : resolveSnapshotMask(scopes, branchB, index + 1, key);
      const mergedMask = maskA | maskB;
      const mergedKnown = mergedMask & KNOWN_CAP_MASK;
      if (isDeclaredHere || (hasA && hasB)) {
        merged.set(key, mergedMask);
      } else {
        const inheritedMask = resolveSnapshotMask(scopes, branchA, index + 1, key);
        if (mergedMask !== inheritedMask) {
          merged.set(key, mergedMask);
        }
      }
      if (mergedKnown !== CAP_NONE) {
        const beforeMask = beforeMap.has(key)
          ? beforeMap.get(key)
          : isDeclaredHere
            ? UNDEFINED_MASK
            : resolveSnapshotMask(scopes, before, index + 1, key);
        const beforeKnown = beforeMask & KNOWN_CAP_MASK;
        if ((beforeKnown & mergedKnown) !== mergedKnown) {
          scope.loaderVersion += 1;
          changedLoaderVersion = true;
        }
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
    if (name === "require") return CAP_REQUIRE | DEFINED_ORDINARY_MASK;
    if (name === "module") return CAP_MODULE_OBJ | DEFINED_ORDINARY_MASK;
    if (name === "undefined") return UNDEFINED_MASK;
    if (KNOWN_SAFE_AMBIENT_IDENTIFIERS.has(name)) return DEFINED_ORDINARY_MASK;
    return UNKNOWN_MASK;
  }
  return boundMask;
}

function isUnknownMask(mask) {
  return (mask & CAP_UNKNOWN) !== CAP_NONE;
}

function hasKnownCapMask(mask) {
  return (mask & KNOWN_CAP_MASK) !== CAP_NONE;
}

function undefStateOfMask(mask) {
  const hasUndef = (mask & VAL_MAY_BE_UNDEFINED) !== CAP_NONE;
  const hasDef = (mask & (VAL_MAY_BE_DEFINED | KNOWN_CAP_MASK | CAP_UNKNOWN)) !== CAP_NONE;
  if (hasUndef && !hasDef) return "always";
  if (!hasUndef && (mask & (VAL_MAY_BE_DEFINED | KNOWN_CAP_MASK)) !== CAP_NONE) return "never";
  return "maybe";
}

function stripUndefinedFromMask(value) {
  const cleaned = value.mask & ~VAL_MAY_BE_UNDEFINED;
  if (cleaned === value.mask) return value;
  return { ...value, mask: cleaned };
}

function createOriginRef() {
  return {
    mutated: false,
    mutationVersion: 0,
    writtenElems: null,
    writtenOverflowMask: CAP_NONE,
    writtenProps: null,
  };
}

function isCanonicalArrayIndex(name) {
  return typeof name === "string" && /^(0|[1-9]\d*)$/.test(name);
}

function isObjectPrototypeProperty(name) {
  return name === "__proto__" || Object.prototype.hasOwnProperty.call(Object.prototype, name);
}

function isTypeScriptThisParameter(parameter, index) {
  return (
    index === 0 &&
    !parameter.dotDotDotToken &&
    ts.isIdentifier(parameter.name) &&
    parameter.name.text === "this"
  );
}

function getRuntimeParameters(functionNode) {
  if (!functionNode || !("parameters" in functionNode) || !Array.isArray(functionNode.parameters)) {
    return [];
  }
  const params = functionNode.parameters;
  if (params.length > 0 && isTypeScriptThisParameter(params[0], 0)) {
    return params.slice(1);
  }
  return params;
}

function buildRestParamValue(callArgs, paramIndex) {
  if (!callArgs) {
    return {
      mask: DEFINED_ORDINARY_MASK,
      originRefs: [createOriginRef()],
      overflowMask: UNKNOWN_MASK,
      unknownMembers: true,
    };
  }
  const restElements = callArgs.values.slice(paramIndex);
  return {
    elements: restElements,
    exactShape: !callArgs.hasUnknownSpread,
    mask: DEFINED_ORDINARY_MASK,
    originRefs: [createOriginRef()],
    ...(callArgs.hasUnknownSpread
      ? {
          overflowMask: callArgs.spreadOverflowMask | UNKNOWN_MASK,
          unknownMembers: true,
        }
      : {}),
  };
}

function resolvePositionalArgValue(callArgs, paramIndex) {
  if (!callArgs) {
    return UNKNOWN_VALUE;
  }
  if (paramIndex < callArgs.values.length) {
    return callArgs.values[paramIndex];
  }
  if (callArgs.hasUnknownSpread) {
    return { mask: callArgs.spreadOverflowMask | UNKNOWN_MASK };
  }
  return UNDEFINED_VALUE;
}

function mergeOriginRefs(a, b) {
  const refsA = a?.originRefs;
  const refsB = b?.originRefs;
  if (!refsA && !refsB) {
    return { overflowed: false, refs: null };
  }
  const merged = [];
  const seen = new Set();
  const addList = (list) => {
    if (!list) return true;
    for (const ref of list) {
      if (seen.has(ref)) continue;
      if (merged.length >= MAX_ORIGIN_REFS) {
        return false;
      }
      seen.add(ref);
      merged.push(ref);
    }
    return true;
  };
  const okA = addList(refsA);
  const okB = okA ? addList(refsB) : false;
  return {
    overflowed: !okA || !okB,
    refs: merged.length > 0 ? merged : null,
  };
}

function getMutatedOriginInfo(value) {
  const refs = value?.originRefs;
  if (!refs || refs.length === 0) {
    return null;
  }
  let anyMutated = false;
  let overflowMask = CAP_NONE;
  let hasWrittenProps = false;
  let hasWrittenElems = false;
  for (const ref of refs) {
    if (ref.mutated) {
      anyMutated = true;
    }
    if (ref.writtenOverflowMask) {
      overflowMask |= ref.writtenOverflowMask;
    }
    if (ref.writtenProps && ref.writtenProps.size > 0) {
      hasWrittenProps = true;
    }
    if (ref.writtenElems && ref.writtenElems.size > 0) {
      hasWrittenElems = true;
    }
  }
  if (!anyMutated && overflowMask === CAP_NONE && !hasWrittenProps && !hasWrittenElems) {
    return null;
  }
  return { anyMutated, hasWrittenElems, hasWrittenProps, overflowMask, refs };
}

function isStructuredMutated(value) {
  const refs = value?.originRefs;
  if (!refs) return false;
  for (const ref of refs) {
    if (ref.mutated) return true;
  }
  return false;
}

function markOriginRefMutated(ref) {
  if (!ref) return;
  ref.mutated = true;
  ref.mutationVersion += 1;
}

function addOriginRefOverflow(ref, mask) {
  if (!ref) return;
  const known = mask & KNOWN_CAP_MASK;
  if (known !== CAP_NONE && (ref.writtenOverflowMask & known) !== known) {
    ref.writtenOverflowMask |= known;
    ref.mutationVersion += 1;
    originCapEpoch += 1;
  }
}

function recordOriginRefPropertyWrite(ref, propName, rhsValue) {
  if (!ref || !propName) return;
  if (!ref.writtenProps) {
    ref.writtenProps = new Map();
  }
  const prev = ref.writtenProps.get(propName);
  if (
    ref.mutated &&
    prev &&
    (prev === rhsValue ||
      (!hasTrackableStructuredInfo(prev) &&
        !hasTrackableStructuredInfo(rhsValue) &&
        prev.mask === rhsValue.mask))
  ) {
    return;
  }
  ref.mutated = true;
  ref.mutationVersion += 1;
  if ((rhsValue.mask & KNOWN_CAP_MASK) !== CAP_NONE || hasStructuredKnownCap(rhsValue)) {
    originCapEpoch += 1;
  }
  ref.writtenProps.set(propName, prev ? mergeStructuredValues(prev, rhsValue, 1) : rhsValue);
}

function recordOriginRefElementWrite(ref, elemIndex, rhsValue) {
  if (!ref || !Number.isInteger(elemIndex) || elemIndex < 0) return;
  if (!ref.writtenElems) {
    ref.writtenElems = new Map();
  }
  const prev = ref.writtenElems.get(elemIndex);
  if (
    ref.mutated &&
    prev &&
    (prev === rhsValue ||
      (!hasTrackableStructuredInfo(prev) &&
        !hasTrackableStructuredInfo(rhsValue) &&
        prev.mask === rhsValue.mask))
  ) {
    return;
  }
  ref.mutated = true;
  ref.mutationVersion += 1;
  if ((rhsValue.mask & KNOWN_CAP_MASK) !== CAP_NONE || hasStructuredKnownCap(rhsValue)) {
    originCapEpoch += 1;
  }
  ref.writtenElems.set(elemIndex, prev ? mergeStructuredValues(prev, rhsValue, 1) : rhsValue);
}

function collectReachableOriginRefs(value, out = new Set(), depth = 0, visited = new Set()) {
  if (!value || depth > 5 || visited.has(value)) return out;
  visited.add(value);
  if (value.originRefs) {
    for (const ref of value.originRefs) {
      if (out.has(ref)) continue;
      out.add(ref);
      if (ref.writtenProps) {
        for (const propVal of ref.writtenProps.values()) {
          collectReachableOriginRefs(propVal, out, depth + 1, visited);
        }
      }
      if (ref.writtenElems) {
        for (const elemVal of ref.writtenElems.values()) {
          collectReachableOriginRefs(elemVal, out, depth + 1, visited);
        }
      }
    }
  }
  if (value.elements) {
    for (const elem of value.elements) {
      collectReachableOriginRefs(elem, out, depth + 1, visited);
    }
  }
  if (value.properties) {
    for (const propVal of value.properties.values()) {
      collectReachableOriginRefs(propVal, out, depth + 1, visited);
    }
  }
  return out;
}

function markStructuredValueMutatedDeep(value, extraCapMask = CAP_NONE) {
  if (!value) return;
  const refs = collectReachableOriginRefs(value);
  const known = extraCapMask & KNOWN_CAP_MASK;
  for (const ref of refs) {
    markOriginRefMutated(ref);
    if (known !== CAP_NONE) {
      addOriginRefOverflow(ref, known);
    }
  }
}

function cloneOriginRef(ref, refMap, depth) {
  const existing = refMap.get(ref);
  if (existing) return existing;
  const cloned = {
    mutated: ref.mutated,
    mutationVersion: ref.mutationVersion,
    writtenElems: null,
    writtenOverflowMask: ref.writtenOverflowMask,
    writtenProps: null,
  };
  refMap.set(ref, cloned);
  if (depth <= 5) {
    if (ref.writtenProps && ref.writtenProps.size > 0) {
      cloned.writtenProps = new Map();
      for (const [k, v] of ref.writtenProps) {
        cloned.writtenProps.set(k, cloneStructuredValueOriginRefs(v, refMap, depth + 1));
      }
    }
    if (ref.writtenElems && ref.writtenElems.size > 0) {
      cloned.writtenElems = new Map();
      for (const [idx, v] of ref.writtenElems) {
        cloned.writtenElems.set(idx, cloneStructuredValueOriginRefs(v, refMap, depth + 1));
      }
    }
  }
  return cloned;
}

function cloneStructuredValueOriginRefs(value, refMap, depth = 0) {
  if (!value || depth > 5) return value;
  const hasRefs = Boolean(value.originRefs && value.originRefs.length > 0);
  const hasElems = Boolean(value.elements && value.elements.length > 0);
  const hasProps = Boolean(value.properties && value.properties.size > 0);
  if (!hasRefs && !hasElems && !hasProps) {
    return value;
  }
  const next = { ...value };
  if (hasRefs) {
    next.originRefs = value.originRefs.map((ref) => cloneOriginRef(ref, refMap, depth));
  }
  if (hasElems) {
    next.elements = value.elements.map((elem) =>
      cloneStructuredValueOriginRefs(elem, refMap, depth + 1),
    );
  }
  if (hasProps) {
    const nextProps = new Map();
    for (const [k, v] of value.properties) {
      nextProps.set(k, cloneStructuredValueOriginRefs(v, refMap, depth + 1));
    }
    next.properties = nextProps;
  }
  return next;
}

function snapshotCallArgOriginRefs(callArgs) {
  const snapshots = [];
  for (let i = 0; i < callArgs.values.length; i += 1) {
    const val = callArgs.values[i];
    const refs = collectReachableOriginRefs(val);
    if (refs.size === 0) {
      snapshots.push(null);
      continue;
    }
    const topRefs = new Set(val.originRefs ?? []);
    const entries = [];
    for (const ref of refs) {
      entries.push({
        isTop: topRefs.has(ref),
        ref,
        versionBefore: ref.mutationVersion,
      });
    }
    snapshots.push(entries);
  }
  return snapshots;
}

function diffCallArgOriginRefs(snapshots, callArgs) {
  let result = null;
  for (let i = 0; i < snapshots.length; i += 1) {
    const entries = snapshots[i];
    if (!entries) continue;
    let changed = false;
    let nestedChanged = false;
    let overflowMask = CAP_NONE;
    let writtenProps = null;
    let writtenElems = null;
    for (const item of entries) {
      if (item.ref.mutationVersion === item.versionBefore) continue;
      changed = true;
      overflowMask |= item.ref.writtenOverflowMask & KNOWN_CAP_MASK;
      if (!item.isTop) {
        nestedChanged = true;
        if (item.ref.writtenProps) {
          for (const propVal of item.ref.writtenProps.values()) {
            overflowMask |= collectStructuredLeafMask(propVal) & KNOWN_CAP_MASK;
          }
        }
        if (item.ref.writtenElems) {
          for (const elemVal of item.ref.writtenElems.values()) {
            overflowMask |= collectStructuredLeafMask(elemVal) & KNOWN_CAP_MASK;
          }
        }
      } else {
        if (item.ref.writtenProps) {
          if (!writtenProps) writtenProps = new Map();
          for (const [k, v] of item.ref.writtenProps) {
            const prev = writtenProps.get(k);
            writtenProps.set(k, prev ? mergeStructuredValues(prev, v) : v);
          }
        }
        if (item.ref.writtenElems) {
          if (!writtenElems) writtenElems = new Map();
          for (const [idx, v] of item.ref.writtenElems) {
            const prev = writtenElems.get(idx);
            writtenElems.set(idx, prev ? mergeStructuredValues(prev, v) : v);
          }
        }
      }
    }
    if (!changed) continue;
    if (!result) result = new Map();
    if (nestedChanged) {
      if (writtenProps) {
        for (const v of writtenProps.values()) {
          overflowMask |= collectStructuredLeafMask(v) & KNOWN_CAP_MASK;
        }
      }
      if (writtenElems) {
        for (const v of writtenElems.values()) {
          overflowMask |= collectStructuredLeafMask(v) & KNOWN_CAP_MASK;
        }
      }
      result.set(i, { deep: true, overflowMask });
    } else {
      result.set(i, {
        deep: false,
        overflowMask,
        writtenElems,
        writtenProps,
      });
    }
  }
  return result;
}

function applyArgMutationSummary(argMutations, callArgs) {
  let replayedCaps = CAP_NONE;
  for (const [argIndex, delta] of argMutations) {
    const targetVal = callArgs.values[argIndex];
    if (!targetVal) continue;
    if (delta.deep) {
      markStructuredValueMutatedDeep(targetVal, delta.overflowMask);
      replayedCaps |= delta.overflowMask & KNOWN_CAP_MASK;
    } else if (targetVal.originRefs && targetVal.originRefs.length > 0) {
      for (const ref of targetVal.originRefs) {
        markOriginRefMutated(ref);
        if (delta.overflowMask) {
          addOriginRefOverflow(ref, delta.overflowMask);
          replayedCaps |= delta.overflowMask & KNOWN_CAP_MASK;
        }
        if (delta.writtenProps) {
          for (const [k, v] of delta.writtenProps) {
            recordOriginRefPropertyWrite(ref, k, v);
            replayedCaps |= collectStructuredLeafMask(v) & KNOWN_CAP_MASK;
          }
        }
        if (delta.writtenElems) {
          for (const [idx, v] of delta.writtenElems) {
            recordOriginRefElementWrite(ref, idx, v);
            replayedCaps |= collectStructuredLeafMask(v) & KNOWN_CAP_MASK;
          }
        }
      }
    }
  }
  return replayedCaps;
}

function hasStructuredShape(value) {
  return Boolean(
    value &&
      (value.elements ||
        value.properties ||
        value.safeBuiltinObject ||
        value.exactShape ||
        value.unknownMembers ||
        (value.originRefs && value.originRefs.length > 0)),
  );
}

function isExactUnmutatedStructured(value) {
  return Boolean(
    value &&
      value.exactShape &&
      !value.unknownMembers &&
      !isStructuredMutated(value) &&
      !isUnknownMask(value.mask),
  );
}

function collectStructuredLeafMask(value, depth = 0, visited = null) {
  if (!value || depth > 4) return UNKNOWN_MASK;
  if (visited) {
    if (visited.has(value)) return CAP_NONE;
    visited.add(value);
  } else if (value.elements || value.properties || value.originRefs) {
    visited = new Set([value]);
  }
  let mask = value.mask & CAP_OR_UNKNOWN_MASK;
  if (value.overflowMask) {
    mask |= value.overflowMask & CAP_OR_UNKNOWN_MASK;
  }
  if (value.elements) {
    for (const elem of value.elements) {
      mask |= collectStructuredLeafMask(elem, depth + 1, visited);
    }
  }
  if (value.properties) {
    for (const propVal of value.properties.values()) {
      mask |= collectStructuredLeafMask(propVal, depth + 1, visited);
    }
  }
  if (value.originRefs) {
    for (const ref of value.originRefs) {
      if (ref.mutated) {
        mask |= UNKNOWN_MASK;
      }
      if (ref.writtenOverflowMask) {
        mask |= ref.writtenOverflowMask & CAP_OR_UNKNOWN_MASK;
      }
      if (ref.writtenProps) {
        for (const propVal of ref.writtenProps.values()) {
          mask |= collectStructuredLeafMask(propVal, depth + 1, visited);
        }
      }
      if (ref.writtenElems) {
        for (const elemVal of ref.writtenElems.values()) {
          mask |= collectStructuredLeafMask(elemVal, depth + 1, visited);
        }
      }
    }
  }
  return mask;
}

function degradeMutatedMember(val, extraMask = CAP_NONE, depth = 0) {
  const preservedCap = ((val?.mask ?? CAP_NONE) | extraMask) & KNOWN_CAP_MASK;
  const preservedRefs = val?.originRefs && val.originRefs.length > 0 ? val.originRefs : null;
  if (!val || depth > 4 || !hasStructuredKnownCap(val, depth)) {
    return preservedRefs
      ? { mask: preservedCap | UNKNOWN_MASK, originRefs: preservedRefs, unknownMembers: true }
      : { mask: preservedCap | UNKNOWN_MASK };
  }
  const next = {
    mask: preservedCap | UNKNOWN_MASK,
    ...(preservedRefs ? { originRefs: preservedRefs } : {}),
    unknownMembers: true,
  };
  const extraOverflow =
    ((val.overflowMask ?? CAP_NONE) |
      (getMutatedOriginInfo(val)?.overflowMask ?? CAP_NONE) |
      extraMask) &
    KNOWN_CAP_MASK;
  if (extraOverflow !== CAP_NONE) {
    next.overflowMask = extraOverflow | UNKNOWN_MASK;
  }
  if (val.elements && val.elements.length > 0) {
    next.elements = val.elements.map((elem) => degradeMutatedMember(elem, CAP_NONE, depth + 1));
  }
  const propKeys = new Set(val.properties?.keys() ?? []);
  if (val.originRefs) {
    for (const ref of val.originRefs) {
      if (ref.writtenProps) {
        for (const k of ref.writtenProps.keys()) {
          propKeys.add(k);
        }
      }
    }
  }
  if (propKeys.size > 0) {
    const degradedProps = new Map();
    for (const k of propKeys) {
      const propVal = propertyValueFor(val, k, depth + 1);
      if (hasKnownCapMask(propVal.mask) || hasStructuredKnownCap(propVal, depth + 1)) {
        degradedProps.set(k, degradeMutatedMember(propVal, CAP_NONE, depth + 1));
      }
    }
    if (degradedProps.size > 0) {
      next.properties = degradedProps;
    }
  }
  return next;
}

function omitRestObjectValue(value, excludedKeys, hasDynamicExcludedKey) {
  if (!value) {
    return {
      mask: DEFINED_ORDINARY_MASK,
      originRefs: [createOriginRef()],
      overflowMask: UNKNOWN_MASK,
      unknownMembers: true,
    };
  }
  const originInfo = getMutatedOriginInfo(value);
  const sourceExact =
    isExactUnmutatedStructured(value) &&
    !value.safeBuiltinObject &&
    (value.mask & KNOWN_CAP_MASK) === CAP_NONE;
  const restExact = sourceExact && !hasDynamicExcludedKey;
  const restProperties = new Map();
  const candidateKeys = new Set();

  if (value.properties) {
    for (const key of value.properties.keys()) {
      candidateKeys.add(key);
    }
  }
  if (value.elements) {
    for (let i = 0; i < value.elements.length; i += 1) {
      candidateKeys.add(String(i));
    }
  }
  if (originInfo) {
    for (const ref of originInfo.refs) {
      if (ref.writtenProps) {
        for (const key of ref.writtenProps.keys()) {
          candidateKeys.add(key);
        }
      }
      if (ref.writtenElems) {
        for (const idx of ref.writtenElems.keys()) {
          candidateKeys.add(String(idx));
        }
      }
    }
  }
  if ((value.mask & CAP_REQUIRE) !== CAP_NONE) {
    candidateKeys.add("resolve");
  }
  if ((value.mask & CAP_NODE_MODULE_NS) !== CAP_NONE) {
    candidateKeys.add("createRequire");
  }
  if ((value.mask & CAP_MODULE_OBJ) !== CAP_NONE) {
    candidateKeys.add("require");
  }

  for (const key of candidateKeys) {
    if (excludedKeys.has(key)) {
      continue;
    }
    const propVal = propertyValueFor(value, key);
    if (hasDynamicExcludedKey) {
      restProperties.set(key, { ...propVal, mask: propVal.mask | UNDEFINED_MASK });
    } else {
      restProperties.set(key, propVal);
    }
  }

  if (!restExact) {
    for (const excludedKey of excludedKeys) {
      if (!isObjectPrototypeProperty(excludedKey)) {
        restProperties.set(excludedKey, UNDEFINED_VALUE);
      }
    }
  }

  if (restExact) {
    return {
      exactShape: true,
      mask: DEFINED_ORDINARY_MASK,
      originRefs: [createOriginRef()],
      properties: restProperties,
    };
  }

  const restOverflow =
    ((value.overflowMask ?? CAP_NONE) | (originInfo?.overflowMask ?? CAP_NONE)) | UNKNOWN_MASK;
  return {
    mask: DEFINED_ORDINARY_MASK,
    originRefs: [createOriginRef()],
    overflowMask: restOverflow,
    ...(restProperties.size > 0 ? { properties: restProperties } : {}),
    unknownMembers: true,
  };
}

function sliceRestElementValue(value, startIndex) {
  const originInfo = getMutatedOriginInfo(value);
  const mutated = Boolean(originInfo?.anyMutated);
  if (value.elements) {
    const sliced = value.elements.slice(startIndex);
    const exact = isExactUnmutatedStructured(value);
    let overflowMask = (value.overflowMask ?? CAP_NONE) | (originInfo?.overflowMask ?? CAP_NONE);
    if (mutated && originInfo) {
      for (const ref of originInfo.refs) {
        if (ref.writtenElems) {
          for (const elemVal of ref.writtenElems.values()) {
            overflowMask |= collectStructuredLeafMask(elemVal) & KNOWN_CAP_MASK;
          }
        }
        if (ref.writtenProps) {
          for (const [k, propVal] of ref.writtenProps) {
            if (isCanonicalArrayIndex(k)) {
              overflowMask |= collectStructuredLeafMask(propVal) & KNOWN_CAP_MASK;
            }
          }
        }
      }
    }
    return {
      elements: mutated
        ? sliced.map((e) => degradeMutatedMember(e, overflowMask & KNOWN_CAP_MASK))
        : sliced,
      exactShape: exact,
      mask: DEFINED_ORDINARY_MASK,
      originRefs: [createOriginRef()],
      ...(!exact ? { overflowMask: overflowMask | UNKNOWN_MASK, unknownMembers: true } : {}),
    };
  }
  if (isExactUnmutatedStructured(value)) {
    return {
      elements: [],
      exactShape: true,
      mask: DEFINED_ORDINARY_MASK,
      originRefs: [createOriginRef()],
    };
  }
  return {
    mask: DEFINED_ORDINARY_MASK,
    originRefs: [createOriginRef()],
    overflowMask: collectStructuredLeafMask(value) | UNKNOWN_MASK,
    unknownMembers: true,
  };
}

function serializeStructuredValue(value, depth = 0) {
  if (!value) return "0";
  if (depth > 5) return `${value.mask}:~`;
  const originInfo = getMutatedOriginInfo(value);
  const mutated = Boolean(originInfo?.anyMutated);
  const effectiveOverflow = (value.overflowMask ?? CAP_NONE) | (originInfo?.overflowMask ?? CAP_NONE);
  let out = `${value.mask}`;
  if (value.safeBuiltinObject) out += ":B";
  if (value.exactShape && !mutated && !value.unknownMembers) out += ":E";
  if (value.unknownMembers || mutated) out += `:U${effectiveOverflow}`;
  if (mutated && !hasStructuredKnownCap(value, depth)) {
    return out;
  }
  if (value.elements) {
    out += `:[${value.elements.map((e) => serializeStructuredValue(e, depth + 1)).join(",")}]`;
  }
  if (value.properties && value.properties.size > 0) {
    const keys = Array.from(value.properties.keys()).sort();
    out += `:{${keys.map((k) => `${JSON.stringify(k)}=${serializeStructuredValue(value.properties.get(k), depth + 1)}`).join(",")}}`;
  }
  if (originInfo?.hasWrittenProps) {
    const writtenMap = new Map();
    for (const ref of originInfo.refs) {
      if (!ref.writtenProps) continue;
      for (const [k, v] of ref.writtenProps) {
        const prev = writtenMap.get(k);
        writtenMap.set(k, prev ? mergeStructuredValues(prev, v, depth + 1) : v);
      }
    }
    const keys = Array.from(writtenMap.keys()).sort();
    out += `:WP{${keys.map((k) => `${JSON.stringify(k)}=${serializeStructuredValue(writtenMap.get(k), depth + 1)}`).join(",")}}`;
  }
  if (originInfo?.hasWrittenElems) {
    const writtenMap = new Map();
    for (const ref of originInfo.refs) {
      if (!ref.writtenElems) continue;
      for (const [idx, v] of ref.writtenElems) {
        const prev = writtenMap.get(idx);
        writtenMap.set(idx, prev ? mergeStructuredValues(prev, v, depth + 1) : v);
      }
    }
    const indices = Array.from(writtenMap.keys()).sort((a, b) => a - b);
    out += `:WE[${indices.map((idx) => `${idx}=${serializeStructuredValue(writtenMap.get(idx), depth + 1)}`).join(",")}]`;
  }
  return out;
}

function hasStructuredKnownCap(value, depth = 0, visited = null) {
  if (!value || depth > 5) return false;
  if (depth === 0 && value._capEpoch === originCapEpoch) {
    return value._capHit;
  }
  const hasContainer = Boolean(
    value.elements ||
      value.properties ||
      (value.originRefs && value.originRefs.length > 0),
  );
  if ((value.mask & KNOWN_CAP_MASK) !== CAP_NONE) {
    return hasContainer;
  }
  if (value.overflowMask && (value.overflowMask & KNOWN_CAP_MASK) !== CAP_NONE) {
    return true;
  }
  if (!hasContainer) {
    return false;
  }
  if (visited) {
    if (visited.has(value)) return false;
    visited.add(value);
  } else if (depth >= 1) {
    visited = new Set([value]);
  }
  let found = false;
  if (value.elements) {
    for (const elem of value.elements) {
      if ((elem.mask & KNOWN_CAP_MASK) !== CAP_NONE || hasStructuredKnownCap(elem, depth + 1, visited)) {
        found = true;
        break;
      }
    }
  }
  if (!found && value.properties) {
    for (const propVal of value.properties.values()) {
      if (
        (propVal.mask & KNOWN_CAP_MASK) !== CAP_NONE ||
        hasStructuredKnownCap(propVal, depth + 1, visited)
      ) {
        found = true;
        break;
      }
    }
  }
  if (!found && value.originRefs) {
    for (const ref of value.originRefs) {
      if ((ref.writtenOverflowMask & KNOWN_CAP_MASK) !== CAP_NONE) {
        found = true;
        break;
      }
      if (ref.writtenProps) {
        for (const propVal of ref.writtenProps.values()) {
          if (
            (propVal.mask & KNOWN_CAP_MASK) !== CAP_NONE ||
            hasStructuredKnownCap(propVal, depth + 1, visited)
          ) {
            found = true;
            break;
          }
        }
        if (found) break;
      }
      if (ref.writtenElems) {
        for (const elemVal of ref.writtenElems.values()) {
          if (
            (elemVal.mask & KNOWN_CAP_MASK) !== CAP_NONE ||
            hasStructuredKnownCap(elemVal, depth + 1, visited)
          ) {
            found = true;
            break;
          }
        }
        if (found) break;
      }
    }
  }
  if (depth === 0 && !Object.isFrozen(value)) {
    value._capEpoch = originCapEpoch;
    value._capHit = found;
  }
  return found;
}

function hasTrackableStructuredInfo(value, depth = 0) {
  if (!value || depth > 5) return false;
  if (value.safeBuiltinObject) return true;
  if (isExactUnmutatedStructured(value)) return true;
  if (value.originRefs && value.originRefs.length > 0) return true;
  if (hasStructuredKnownCap(value, depth)) return true;
  if (value.elements && value.elements.length > 0) return true;
  if (value.properties && value.properties.size > 0) return true;
  return false;
}

function callArgsHasKnownCap(callArgs) {
  if (!callArgs) return false;
  if ((callArgs.spreadOverflowMask & KNOWN_CAP_MASK) !== CAP_NONE) return true;
  for (const val of callArgs.values) {
    if ((val.mask & KNOWN_CAP_MASK) !== CAP_NONE || hasStructuredKnownCap(val)) {
      return true;
    }
  }
  return false;
}

function serializeArgForPattern(bindingName, value, depth = 0) {
  if (!value) return "0";
  if (depth > 4) return `${value.mask}`;
  if (ts.isIdentifier(bindingName)) {
    return hasTrackableStructuredInfo(value, depth)
      ? serializeStructuredValue(value, depth)
      : `${value.mask}`;
  }
  if (ts.isObjectBindingPattern(bindingName)) {
    const parts = [`${value.mask}`];
    const excludedKeys = new Set();
    let hasDynamicExcludedKey = false;
    for (const element of bindingName.elements) {
      if (!ts.isBindingElement(element)) continue;
      if (element.dotDotDotToken) {
        const restVal = omitRestObjectValue(value, excludedKeys, hasDynamicExcludedKey);
        parts.push(`...=${serializeArgForPattern(element.name, restVal, depth + 1)}`);
        continue;
      }
      const propName = readBindingElementPropertyName(element);
      if (propName !== null) {
        excludedKeys.add(propName);
        parts.push(
          `${JSON.stringify(propName)}=${serializeArgForPattern(element.name, propertyValueFor(value, propName), depth + 1)}`,
        );
      } else {
        hasDynamicExcludedKey = true;
        parts.push(`*=${serializeArgForPattern(element.name, propertyValueFor(value, null), depth + 1)}`);
      }
    }
    return `{${parts.join(",")}}`;
  }
  if (ts.isArrayBindingPattern(bindingName)) {
    const parts = [`${value.mask}`];
    for (let i = 0; i < bindingName.elements.length; i += 1) {
      const element = bindingName.elements[i];
      if (!ts.isBindingElement(element)) continue;
      if (element.dotDotDotToken) {
        parts.push(`...${serializeArgForPattern(element.name, sliceRestElementValue(value, i), depth + 1)}`);
      } else {
        parts.push(serializeArgForPattern(element.name, elementValueFor(value, i), depth + 1));
      }
    }
    return `[${parts.join(",")}]`;
  }
  return hasTrackableStructuredInfo(value, depth)
    ? serializeStructuredValue(value, depth)
    : `${value.mask}`;
}

function serializeCallArgsSignature(callArgs, entry) {
  if (!callArgs) return "args:?";
  const hasParams = Boolean(
    entry?.node && "parameters" in entry.node && Array.isArray(entry.node.parameters),
  );
  const params = hasParams ? getRuntimeParameters(entry.node) : null;
  if (params && params.length === 0) {
    return "args:0";
  }
  if (params) {
    const items = [];
    for (let i = 0; i < params.length; i += 1) {
      const param = params[i];
      if (param.dotDotDotToken) {
        const restVal = buildRestParamValue(callArgs, i);
        items.push(`...${serializeArgForPattern(param.name, restVal, 0)}`);
        break;
      }
      const argVal = resolvePositionalArgValue(callArgs, i);
      items.push(serializeArgForPattern(param.name, argVal, 0));
    }
    return `args:[${items.join(",")}]`;
  }
  const items = callArgs.values.map((v) => serializeStructuredValue(v, 0)).join(",");
  const spread = callArgs.hasUnknownSpread ? `...${callArgs.spreadOverflowMask}` : "";
  return `args:[${items}${spread}]`;
}

function statesEqual(snapA, snapB) {
  if (snapA.terminated !== snapB.terminated) return false;
  if (snapA.scopeBindings.length !== snapB.scopeBindings.length) return false;
  for (let i = 0; i < snapA.scopeBindings.length; i += 1) {
    const bA = snapA.scopeBindings[i];
    const bB = snapB.scopeBindings[i];
    if (bA.size !== bB.size) return false;
    for (const [k, v] of bA) {
      if (!bB.has(k) || bB.get(k) !== v) return false;
    }
    const cA = snapA.scopeCallees[i];
    const cB = snapB.scopeCallees[i];
    if (cA.size !== cB.size) return false;
    for (const [k, v] of cA) {
      if (!cB.has(k) || cB.get(k) !== v) return false;
    }
    const sA = snapA.scopeStructured[i];
    const sB = snapB.scopeStructured[i];
    if (sA.size !== sB.size) return false;
    for (const [k, v] of sA) {
      if (!sB.has(k)) return false;
      const vB = sB.get(k);
      if (v !== vB && serializeStructuredValue(v) !== serializeStructuredValue(vB)) {
        return false;
      }
    }
  }
  const owA = snapA.outerWrites;
  const owB = snapB.outerWrites;
  if (!owA && !owB) return true;
  if (!owA || !owB || owA.size !== owB.size) return false;
  for (const [target, mapA] of owA) {
    const mapB = owB.get(target);
    if (!mapB || mapA.size !== mapB.size) return false;
    for (const [name, entryA] of mapA) {
      const entryB = mapB.get(name);
      if (!entryB || entryA.definite !== entryB.definite || entryA.mask !== entryB.mask) {
        return false;
      }
      if (
        entryA.value !== entryB.value &&
        serializeStructuredValue(entryA.value) !== serializeStructuredValue(entryB.value)
      ) {
        return false;
      }
    }
  }
  return true;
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

function propertyValueFor(value, propertyName, depth = 0) {
  if (!value) {
    return UNKNOWN_VALUE;
  }
  if (depth > 5) {
    return { mask: (collectStructuredLeafMask(value, depth) & KNOWN_CAP_MASK) | UNKNOWN_MASK };
  }
  if (value.safeBuiltinObject) {
    return propertyName == null
      ? { mask: DEFINED_ORDINARY_MASK | UNDEFINED_MASK }
      : DEFINED_ORDINARY_VALUE;
  }
  if (propertyName === null || propertyName === undefined) {
    let combined = UNKNOWN_VALUE;
    const leafCaps = collectStructuredLeafMask(value, depth) & KNOWN_CAP_MASK;
    if (leafCaps !== CAP_NONE) {
      combined = { mask: leafCaps | UNKNOWN_MASK };
    }
    const members = [];
    if (value.properties) {
      for (const propVal of value.properties.values()) {
        if (hasStructuredKnownCap(propVal, depth + 1)) {
          members.push(propVal);
        }
      }
    }
    if (value.elements) {
      for (const elemVal of value.elements) {
        if (hasStructuredKnownCap(elemVal, depth + 1)) {
          members.push(elemVal);
        }
      }
    }
    if (value.originRefs) {
      for (const ref of value.originRefs) {
        if (ref.writtenProps) {
          for (const propVal of ref.writtenProps.values()) {
            if (hasStructuredKnownCap(propVal, depth + 1)) {
              members.push(propVal);
            }
          }
        }
        if (ref.writtenElems) {
          for (const elemVal of ref.writtenElems.values()) {
            if (hasStructuredKnownCap(elemVal, depth + 1)) {
              members.push(elemVal);
            }
          }
        }
      }
    }
    for (const member of members) {
      combined = mergeStructuredValues(combined, member, depth + 1);
    }
    return combined;
  }
  const originInfo = getMutatedOriginInfo(value);
  const mutated = Boolean(originInfo?.anyMutated);
  let fromProp = value.properties?.get(propertyName);
  if (!fromProp && value.elements && isCanonicalArrayIndex(propertyName)) {
    const idx = Number(propertyName);
    if (idx < value.elements.length) {
      fromProp = value.elements[idx];
    }
  }
  if (originInfo) {
    const idx = isCanonicalArrayIndex(propertyName) ? Number(propertyName) : -1;
    for (const ref of originInfo.refs) {
      const written = ref.writtenProps?.get(propertyName);
      if (written) {
        fromProp = fromProp ? mergeStructuredValues(fromProp, written, depth + 1) : written;
      }
      if (idx >= 0) {
        const writtenElem = ref.writtenElems?.get(idx);
        if (writtenElem) {
          fromProp = fromProp ? mergeStructuredValues(fromProp, writtenElem, depth + 1) : writtenElem;
        }
      }
    }
  }
  const derivedMask = propertyMaskFor(value.mask, propertyName);
  const totalOverflow = (value.overflowMask ?? CAP_NONE) | (originInfo?.overflowMask ?? CAP_NONE);
  if (fromProp) {
    if (mutated) {
      return degradeMutatedMember(fromProp, derivedMask | (totalOverflow & KNOWN_CAP_MASK), depth + 1);
    }
    if (derivedMask === CAP_NONE || (fromProp.mask & derivedMask) === derivedMask) {
      return fromProp;
    }
    return {
      ...fromProp,
      mask: fromProp.mask | derivedMask,
    };
  }
  if (derivedMask !== CAP_NONE) {
    return {
      mask:
        derivedMask |
        DEFINED_ORDINARY_MASK |
        (value.mask & CAP_UNKNOWN) |
        (totalOverflow & KNOWN_CAP_MASK) |
        (mutated ? UNKNOWN_MASK : CAP_NONE),
    };
  }
  if (value.exactShape && !mutated && !value.unknownMembers && !isUnknownMask(value.mask)) {
    return UNDEFINED_VALUE;
  }
  return { mask: totalOverflow | UNKNOWN_MASK };
}

function elementValueFor(value, index, depth = 0) {
  if (!value) {
    return UNKNOWN_VALUE;
  }
  if (depth > 5) {
    return { mask: (collectStructuredLeafMask(value, depth) & KNOWN_CAP_MASK) | UNKNOWN_MASK };
  }
  if (value.properties && !value.elements) {
    return propertyValueFor(value, String(index), depth);
  }
  const originInfo = getMutatedOriginInfo(value);
  const mutated = Boolean(originInfo?.anyMutated);
  let fromElem = value.elements && index < value.elements.length ? value.elements[index] : undefined;
  if (originInfo) {
    const strKey = String(index);
    for (const ref of originInfo.refs) {
      const writtenElem = ref.writtenElems?.get(index);
      if (writtenElem) {
        fromElem = fromElem ? mergeStructuredValues(fromElem, writtenElem, depth + 1) : writtenElem;
      }
      const writtenProp = ref.writtenProps?.get(strKey);
      if (writtenProp) {
        fromElem = fromElem ? mergeStructuredValues(fromElem, writtenProp, depth + 1) : writtenProp;
      }
    }
  }
  const totalOverflow = (value.overflowMask ?? CAP_NONE) | (originInfo?.overflowMask ?? CAP_NONE);
  if (fromElem) {
    if (mutated) {
      return degradeMutatedMember(fromElem, totalOverflow & KNOWN_CAP_MASK, depth + 1);
    }
    return fromElem;
  }
  if (value.exactShape && !mutated && !value.unknownMembers && !isUnknownMask(value.mask)) {
    return UNDEFINED_VALUE;
  }
  return { mask: totalOverflow | UNKNOWN_MASK };
}

function mergeStructuredValues(a, b, depth = 0) {
  if (!a) return b;
  if (!b) return a;
  if (a === b) return a;
  if (depth > 5) {
    return {
      mask: a.mask | b.mask | UNKNOWN_MASK,
      unknownMembers: true,
    };
  }
  const mask = a.mask | b.mask;
  const originA = getMutatedOriginInfo(a);
  const originB = getMutatedOriginInfo(b);
  const mutA = Boolean(originA?.anyMutated);
  const mutB = Boolean(originB?.anyMutated);
  const mergedOrigin = mergeOriginRefs(a, b);
  const exactShape =
    !mergedOrigin.overflowed &&
    Boolean(a.exactShape && !mutA && !a.unknownMembers && !isUnknownMask(a.mask)) &&
    Boolean(b.exactShape && !mutB && !b.unknownMembers && !isUnknownMask(b.mask));
  const unknownMembers = Boolean(
    mergedOrigin.overflowed ||
      a.unknownMembers ||
      b.unknownMembers ||
      mutA ||
      mutB ||
      (!exactShape && (a.elements || b.elements || a.properties || b.properties)),
  );
  const overflowMask =
    (a.overflowMask ?? CAP_NONE) |
    (b.overflowMask ?? CAP_NONE) |
    (originA?.overflowMask ?? CAP_NONE) |
    (originB?.overflowMask ?? CAP_NONE);
  const safeBuiltinObject = Boolean(a.safeBuiltinObject && b.safeBuiltinObject);
  let elements;
  if (a.elements || b.elements) {
    const len = Math.max(a.elements?.length ?? 0, b.elements?.length ?? 0);
    elements = [];
    for (let index = 0; index < len; index += 1) {
      elements.push(
        mergeStructuredValues(
          elementValueFor(a, index, depth + 1),
          elementValueFor(b, index, depth + 1),
          depth + 1,
        ),
      );
    }
  }
  const propKeys = new Set([
    ...(a.properties?.keys() ?? []),
    ...(b.properties?.keys() ?? []),
  ]);
  if (originA?.hasWrittenProps) {
    for (const ref of originA.refs) {
      if (ref.writtenProps) {
        for (const k of ref.writtenProps.keys()) propKeys.add(k);
      }
    }
  }
  if (originB?.hasWrittenProps) {
    for (const ref of originB.refs) {
      if (ref.writtenProps) {
        for (const k of ref.writtenProps.keys()) propKeys.add(k);
      }
    }
  }
  let properties;
  if (propKeys.size > 0 || a.properties || b.properties) {
    properties = new Map();
    for (const key of propKeys) {
      const mergedProp = mergeStructuredValues(
        propertyValueFor(a, key, depth + 1),
        propertyValueFor(b, key, depth + 1),
        depth + 1,
      );
      if (
        exactShape ||
        !isUnknownMask(mergedProp.mask) ||
        hasKnownCapMask(mergedProp.mask) ||
        hasStructuredKnownCap(mergedProp, depth + 1)
      ) {
        properties.set(key, mergedProp);
      }
    }
    if (properties.size === 0 && !exactShape) {
      properties = undefined;
    }
  }
  return {
    ...(elements ? { elements } : {}),
    ...(exactShape ? { exactShape: true } : {}),
    mask,
    ...(mergedOrigin.refs ? { originRefs: mergedOrigin.refs } : {}),
    ...(overflowMask !== CAP_NONE ? { overflowMask } : {}),
    ...(properties ? { properties } : {}),
    ...(safeBuiltinObject ? { safeBuiltinObject: true } : {}),
    ...(unknownMembers ? { unknownMembers: true } : {}),
  };
}

function isUnshadowedSafeBuiltinObject(rawNode, scope) {
  const node = unwrapExpression(rawNode);
  return (
    ts.isIdentifier(node) &&
    KNOWN_SAFE_BUILTIN_OBJECTS.has(node.text) &&
    !findBindingScope(scope, node.text)
  );
}

function isReadOnlySafeBuiltinCall(unwrappedCallee, scope) {
  if (ts.isPropertyAccessExpression(unwrappedCallee)) {
    const base = unwrapExpression(unwrappedCallee.expression);
    if (!ts.isIdentifier(base) || findBindingScope(scope, base.text)) {
      return false;
    }
    if (KNOWN_SAFE_BUILTIN_CALL_ALL_METHODS.has(base.text)) {
      return true;
    }
    const allowedMethods = KNOWN_SAFE_BUILTIN_CALL_METHODS.get(base.text);
    return Boolean(allowedMethods && allowedMethods.has(unwrappedCallee.name.text));
  }
  return false;
}

function isUnshadowedObjectAssignCall(unwrappedCallee, scope) {
  if (!ts.isPropertyAccessExpression(unwrappedCallee)) {
    return false;
  }
  const base = unwrapExpression(unwrappedCallee.expression);
  return (
    ts.isIdentifier(base) &&
    base.text === "Object" &&
    unwrappedCallee.name.text === "assign" &&
    !findBindingScope(scope, "Object")
  );
}

function isKnownSafeBuiltinCall(unwrappedCallee, scope) {
  if (ts.isIdentifier(unwrappedCallee)) {
    return (
      KNOWN_SAFE_AMBIENT_FUNCTIONS.has(unwrappedCallee.text) &&
      !findBindingScope(scope, unwrappedCallee.text)
    );
  }
  return isReadOnlySafeBuiltinCall(unwrappedCallee, scope);
}

function isKnownSafeBuiltinConstructor(rawCtor, scope) {
  const ctor = unwrapExpression(rawCtor);
  return (
    ts.isIdentifier(ctor) &&
    KNOWN_SAFE_BUILTIN_CONSTRUCTORS.has(ctor.text) &&
    !findBindingScope(scope, ctor.text)
  );
}

function isKnownDefinedOrdinaryNode(node) {
  return (
    ts.isStringLiteralLike(node) ||
    ts.isNumericLiteral(node) ||
    ts.isBigIntLiteral(node) ||
    ts.isRegularExpressionLiteral(node) ||
    ts.isTemplateExpression(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    ts.isTypeOfExpression(node) ||
    ts.isDeleteExpression(node) ||
    ts.isPrefixUnaryExpression(node) ||
    ts.isPostfixUnaryExpression(node) ||
    ts.isObjectLiteralExpression(node) ||
    ts.isArrayLiteralExpression(node) ||
    ts.isMetaProperty(node) ||
    ts.isJsxElement(node) ||
    ts.isJsxSelfClosingElement(node) ||
    ts.isJsxFragment(node)
  );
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
          declareScopeBinding(scope, clause.name.text, CAP_NODE_MODULE_NS | DEFINED_ORDINARY_MASK);
        } else {
          shadowBinding(scope, clause.name.text, UNKNOWN_MASK);
        }
      }

      const bindings = clause.namedBindings;
      if (!bindings) continue;
      if (ts.isNamespaceImport(bindings)) {
        if (isNodeModule) {
          declareScopeBinding(scope, bindings.name.text, CAP_NODE_MODULE_NS | DEFINED_ORDINARY_MASK);
        } else {
          shadowBinding(scope, bindings.name.text, UNKNOWN_MASK);
        }
      } else if (ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          const importedName = element.propertyName ? element.propertyName.text : element.name.text;
          if (isNodeModule && importedName === "createRequire") {
            declareScopeBinding(scope, element.name.text, CAP_CREATE_REQUIRE | DEFINED_ORDINARY_MASK);
          } else if (isNodeModule && importedName === "default") {
            declareScopeBinding(scope, element.name.text, CAP_NODE_MODULE_NS | DEFINED_ORDINARY_MASK);
          } else {
            shadowBinding(scope, element.name.text, UNKNOWN_MASK);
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
        declareScopeBinding(scope, statement.name.text, CAP_NODE_MODULE_NS | DEFINED_ORDINARY_MASK);
      } else {
        shadowBinding(scope, statement.name.text, UNKNOWN_MASK);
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
    if ((paramMask & KNOWN_CAP_MASK) !== CAP_NONE) {
      functionScope.loaderVersion += 1;
    }
    if (paramScope.structuredBindings.has(name)) {
      functionScope.structuredBindings.set(name, paramScope.structuredBindings.get(name));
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
      shadowBinding(scope, statement.name.text, DEFINED_ORDINARY_MASK);
    } else if (ts.isClassDeclaration(statement) && statement.name) {
      shadowBinding(scope, statement.name.text, DEFINED_ORDINARY_MASK);
    } else if (ts.isEnumDeclaration(statement) && statement.name) {
      shadowBinding(scope, statement.name.text, DEFINED_ORDINARY_MASK);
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
  if (ts.isNumericLiteral(propertyName)) {
    return String(Number(propertyName.text));
  }
  if (ts.isComputedPropertyName(propertyName)) {
    const expr = unwrapExpression(propertyName.expression);
    if (ts.isStringLiteralLike(expr)) {
      return expr.text;
    }
    if (ts.isNumericLiteral(expr)) {
      return String(Number(expr.text));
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

function hasExportModifier(node) {
  return Boolean(
    ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword),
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
