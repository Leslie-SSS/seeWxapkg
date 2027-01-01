const wu = require("./wuLib.js");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const csstree = require('css-tree');
const {combineParseableScripts, parseScript, propertyName, staticEvaluate} = require('./wuStatic.js');
const {relativeContained, resolveContained} = require('./wuPaths.js');
const diagnostics = require('./wuDiagnostics.js');

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const GLOBAL_OBJECT_NAMES = new Set(['window', 'globalThis', 'self', 'global']);

function collectPatternNames(pattern, names = []) {
    if (!pattern) return names;
    if (pattern.type === 'Identifier') {
        names.push(pattern.name);
    } else if (pattern.type === 'AssignmentPattern') {
        collectPatternNames(pattern.left, names);
    } else if (pattern.type === 'RestElement') {
        collectPatternNames(pattern.argument, names);
    } else if (pattern.type === 'ObjectPattern') {
        for (const property of pattern.properties || []) {
            if (!property) continue;
            if (property.type === 'RestElement') collectPatternNames(property.argument, names);
            else if (property.type === 'Property' || property.type === 'ObjectProperty') {
                collectPatternNames(property.value, names);
            } else collectPatternNames(property, names);
        }
    } else if (pattern.type === 'ArrayPattern') {
        for (const element of pattern.elements || []) collectPatternNames(element, names);
    }
    return names;
}

function aliasIdentifiers(node) {
    if (!node) return [];
    if (node.type === 'Identifier') return [node.name];
    if (node.type === 'LogicalExpression' || node.type === 'ConditionalExpression') {
        const parts = node.type === 'LogicalExpression'
            ? [node.left, node.right]
            : [node.consequent, node.alternate];
        return parts.flatMap(aliasIdentifiers);
    }
    if (node.type === 'SequenceExpression') {
        return (node.expressions || []).flatMap(aliasIdentifiers);
    }
    return [];
}

function envWithoutBinding(env, name) {
    const scoped = Object.create(null);
    for (const key of Object.keys(env)) {
        if (key !== name) scoped[key] = env[key];
    }
    return scoped;
}

function evaluateStylesheetInitializer(node, name, env) {
    try {
        return staticEvaluate(node, env);
    } catch (error) {
        // 4.x bundles initialize their shared table with `table = table || {}`.
        // An absent self-reference is the only unknown value treated as empty.
        if (
            node &&
            node.type === 'LogicalExpression' &&
            (node.operator === '||' || node.operator === '??') &&
            node.left.type === 'Identifier' &&
            node.left.name === name &&
            !hasOwn(env, name)
        ) {
            return staticEvaluate(node.right, env);
        }
        throw error;
    }
}

function directBindings(statements) {
    const bindings = [];
    for (const statement of statements) {
        if (statement.type === 'VariableDeclaration') {
            for (const declaration of statement.declarations) {
                if (declaration.id.type === 'Identifier' && declaration.init) {
                    bindings.push({name: declaration.id.name, value: declaration.init});
                }
            }
        } else if (
            statement.type === 'ExpressionStatement' &&
            statement.expression.type === 'AssignmentExpression' &&
            statement.expression.operator === '=' &&
            statement.expression.left.type === 'Identifier'
        ) {
            bindings.push({name: statement.expression.left.name, value: statement.expression.right});
        }
    }
    return bindings;
}

function findSetCssBody(program) {
    let body = null;
    for (const statement of program.body) {
        if (statement.type === 'FunctionDeclaration' && statement.id && statement.id.name === 'setCssToHead') {
            body = statement.body.body;
            continue;
        }
        if (statement.type !== 'VariableDeclaration') continue;
        for (const declaration of statement.declarations) {
            if (
                declaration.id.type === 'Identifier' &&
                declaration.id.name === 'setCssToHead' &&
                declaration.init &&
                (declaration.init.type === 'FunctionExpression' || declaration.init.type === 'ArrowFunctionExpression') &&
                declaration.init.body.type === 'BlockStatement'
            ) body = declaration.init.body.body;
        }
    }
    return body;
}

function evaluateKnownCondition(node, env) {
    try {
        return {known: true, value: Boolean(staticEvaluate(node, env))};
    } catch (error) {
        if (node.type === 'UnaryExpression' && node.operator === '!') {
            const argument = evaluateKnownCondition(node.argument, env);
            return argument.known ? {known: true, value: !argument.value} : argument;
        }
        if (node.type === 'CallExpression' && node.arguments.length === 1 && node.callee.type === 'MemberExpression') {
            try {
                if (propertyName(node.callee, env) !== 'hasOwnProperty') return {known: false, value: false};
                const target = staticEvaluate(node.callee.object, env);
                const key = staticEvaluate(node.arguments[0], env);
                if (target && typeof target === 'object' && (typeof key === 'string' || typeof key === 'number')) {
                    return {known: true, value: hasOwn(target, key)};
                }
            } catch (ignored) {
                // Fall through to the conservative unknown result.
            }
        }
        return {known: false, value: false};
    }
}

function programDeclaresCommonStylesheets(program, env = Object.create(null)) {
    const isInline = node => Boolean(node) &&
        (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression');
    const scanFunction = (fn, env) => Boolean(fn) && fn.body && fn.body.type === 'BlockStatement' &&
        scanStatements(fn.body.body, env);
    const scanExpression = (expression, env) => {
        if (!expression || typeof expression !== 'object') return false;
        if (expression.type === 'CallExpression' && isInline(expression.callee)) {
            return scanFunction(expression.callee, env);
        }
        if (
            expression.type === 'AssignmentExpression' &&
            expression.operator === '=' &&
            expression.right &&
            expression.right.type === 'CallExpression' &&
            isInline(expression.right.callee)
        ) {
            return scanFunction(expression.right.callee, env);
        }
        if (expression.type === 'SequenceExpression') {
            return expression.expressions.some(item => scanExpression(item, env));
        }
        return false;
    };
    const scanStatements = (statements, env) => {
        if (!Array.isArray(statements)) return false;
        for (const statement of statements) {
            if (!statement || typeof statement !== 'object') continue;
            if (statement.type === 'VariableDeclaration') {
                for (const declaration of statement.declarations) {
                    if (
                        declaration.id &&
                        declaration.id.type === 'Identifier' &&
                        declaration.id.name === '__COMMON_STYLESHEETS__'
                    ) return true;
                    if (declaration.init && scanExpression(declaration.init, env)) return true;
                }
                continue;
            }
            if (statement.type === 'ExpressionStatement' && scanExpression(statement.expression, env)) return true;
            if (statement.type === 'BlockStatement' && scanStatements(statement.body, env)) return true;
            if (statement.type === 'IfStatement') {
                const condition = evaluateKnownCondition(statement.test, env);
                if (condition.known) {
                    const selected = condition.value ? statement.consequent : statement.alternate;
                    if (selected && scanStatements(selected.type === 'BlockStatement'
                        ? selected.body
                        : [selected], env)) return true;
                    continue;
                }
                if (scanStatements(statement.consequent.type === 'BlockStatement'
                    ? statement.consequent.body
                    : [statement.consequent], env)) return true;
                if (statement.alternate && scanStatements(statement.alternate.type === 'BlockStatement'
                    ? statement.alternate.body
                    : [statement.alternate], env)) return true;
                continue;
            }
            if (statement.type === 'ReturnStatement') {
                if (isInline(statement.argument)) {
                    if (scanFunction(statement.argument, env)) return true;
                } else if (scanExpression(statement.argument, env)) return true;
            }
            // Uncalled FunctionDeclarations and function expressions are ignored.
        }
        return false;
    };
    return scanStatements(program.body, env);
}

/**
 * Recover the compiler's `_C` stylesheet table without executing package code.
 * Supports both the legacy array literal and 4.x object-table assignments.
 */
function extractStaticStylesheetData(code) {
    const program = parseScript(code);
    const topLevelBindings = directBindings(program.body);
    const topLevelBoundNames = new Set(topLevelBindings.map(binding => binding.name));
    const nonFunctionBindings = [];
    const nonFunctionAssignments = [];
    const topLevelFunctionNames = new Set();
    const visitTopLevel = node => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            for (const item of node) visitTopLevel(item);
            return;
        }
        if (node.type === 'FunctionDeclaration') {
            if (node.id && node.id.type === 'Identifier') topLevelFunctionNames.add(node.id.name);
            return;
        }
        if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') return;
        if (node.type === 'VariableDeclaration') {
            for (const declaration of node.declarations || []) {
                if (declaration.id && declaration.id.type === 'Identifier') {
                    if (node.kind === 'var') topLevelBoundNames.add(declaration.id.name);
                    if (declaration.init) {
                        nonFunctionBindings.push({name: declaration.id.name, value: declaration.init});
                    }
                } else if (node.kind === 'var') {
                    for (const name of collectPatternNames(declaration.id)) topLevelBoundNames.add(name);
                }
            }
        }
        if (node.type === 'AssignmentExpression' && node.operator === '=' &&
            node.left && node.left.type === 'Identifier') {
            nonFunctionAssignments.push({name: node.left.name, value: node.right});
            topLevelBoundNames.add(node.left.name);
        }
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
            visitTopLevel(node[key]);
        }
    };
    visitTopLevel(program.body);
    const setCssBody = findSetCssBody(program);
    const setCssBindings = setCssBody ? directBindings(setCssBody).filter(binding => binding.name === '_C') : [];

    // Discover aliases from direct program bindings, the canonical top-level
    // setCssToHead function, and immediately invoked module wrappers. Uncalled
    // or dynamic-branch functions never participate. 4.x bundles may expose
    // the shared table as __COMMON_STYLESHEETS__ or initialize it inside a
    // module wrapper.
    const bindingCandidates = [...topLevelBindings, ...setCssBindings];
    const initialTracked = new Set(['_C', '__COMMON_STYLESHEETS__']);
    const isInitiallyTracked = name => initialTracked.has(name);
    const tracked = new Set(initialTracked);
    let changed = true;
    while (changed) {
        changed = false;
        for (const binding of bindingCandidates) {
            if (!tracked.has(binding.name)) continue;
            for (const identifier of aliasIdentifiers(binding.value)) {
                if (!tracked.has(identifier)) {
                    tracked.add(identifier);
                    changed = true;
                }
            }
        }
    }
    // Top-level names assigned from a shared table (directly or through a
    // chain of aliases) participate in the alias graph, so a later
    // `name = { ... }` must detach that alias instead of merging into `_C`.
    const aliasGraph = new Set(initialTracked);
    const aliasGraphBindings = [...bindingCandidates, ...nonFunctionBindings, ...nonFunctionAssignments];
    let graphChanged = true;
    while (graphChanged) {
        graphChanged = false;
        for (const binding of aliasGraphBindings) {
            const aliases = aliasIdentifiers(binding.value);
            if (aliases.some(alias => aliasGraph.has(alias)) && !aliasGraph.has(binding.name)) {
                aliasGraph.add(binding.name);
                graphChanged = true;
            }
            if (aliasGraph.has(binding.name)) {
                for (const alias of aliases) {
                    if (!aliasGraph.has(alias)) {
                        aliasGraph.add(alias);
                        graphChanged = true;
                    }
                }
            }
        }
    }
    const reboundTracked = new Set([...aliasGraph].filter(name => !initialTracked.has(name)));

    const env = Object.create(null);
    const localScopes = [];
    const localFunctionScopes = [];
    const rootFunctionScope = new Map();
    const UNKNOWN_LOCAL = Symbol('unknown-local-value');
    const MAX_EXTRACT_INVOCATIONS_PER_FUNCTION = 1024;
    const rootLocalValues = new Map();
    const rootGlobalObjectAliases = new Set();
    const rootShadowedGlobalNames = new Set();
    const activeExtractFunctions = new Set();
    const extractInvocationCache = new Map();
    const extractObjectIds = new WeakMap();
    const invalidatedTableNames = new Set();
    const extractModifiedIteratorPrototypes = new Set();
    const EXTRACT_ITERATOR_PROTOTYPE_OWNERS = new Set([
        'Array', 'String', 'Map', 'Set',
        'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
        'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
    ]);
    const extractIteratorPrototypeMemberKey = node => {
        if (!node || node.type !== 'MemberExpression' || !node.computed) return null;
        const property = node.property;
        if (!property || property.type !== 'MemberExpression' || property.computed) return null;
        if (!property.object || property.object.type !== 'Identifier' || property.object.name !== 'Symbol') return null;
        if (!property.property || property.property.type !== 'Identifier' || property.property.name !== 'iterator') return null;
        const object = node.object;
        if (!object || object.type !== 'MemberExpression' || object.computed) return null;
        if (!object.object || object.object.type !== 'Identifier' ||
            !EXTRACT_ITERATOR_PROTOTYPE_OWNERS.has(object.object.name)) return null;
        if (!object.property || object.property.type !== 'Identifier' || object.property.name !== 'prototype') return null;
        return object.object.name + '.prototype';
    };
    const extractSameIteratorMember = (left, right) => {
        const leftKey = extractIteratorPrototypeMemberKey(left);
        return Boolean(leftKey && leftKey === extractIteratorPrototypeMemberKey(right));
    };
    let nextExtractObjectId = 1;
    function extractObjectId(value) {
        if (!value || typeof value !== 'object') return String(value);
        if (!extractObjectIds.has(value)) extractObjectIds.set(value, nextExtractObjectId++);
        return extractObjectIds.get(value);
    }
    function extractArgumentSignature(argument) {
        if (!argument) return 'hole';
        if (isInlineFunction(argument)) return 'fn:' + extractObjectId(argument);
        try {
            const value = staticEvaluate(argument, localValueEnv());
            if (value !== undefined) {
                if (value && typeof value === 'object') return 'val:object#' + extractObjectId(value);
                return 'val:' + typeof value + ':' + String(value);
            }
        } catch (error) {
            // Fall back to structural identifiers for unknown arguments.
        }
        if (argument.type === 'Identifier') {
            const suffix = hasOwn(env, argument.name) && env[argument.name] && typeof env[argument.name] === 'object'
                ? '#' + extractObjectId(env[argument.name])
                : '';
            return 'id:' + argument.name + suffix;
        }
        if (argument.type === 'Literal') return 'lit:' + typeof argument.value + ':' + String(argument.value);
        if (argument.type === 'ArrayExpression') {
            return 'arr:[' + (argument.elements || []).map(extractArgumentSignature).join(',') + ']';
        }
        if (argument.type === 'SpreadElement') return 'spread:' + extractArgumentSignature(argument.argument);
        return 'node:' + argument.type;
    }
    function extractInvocationSignature(args) {
        return (args || []).map(extractArgumentSignature).join('|');
    }
    function localValueEnv() {
        const resolved = Object.create(null);
        for (const key of Object.keys(env)) resolved[key] = env[key];
        const apply = (name, value) => {
            if (value === UNKNOWN_LOCAL) delete resolved[name];
            else resolved[name] = value;
        };
        for (const [name, value] of rootLocalValues) apply(name, value);
        for (const scope of localScopes) {
            if (!scope.values) continue;
            for (const [name, value] of scope.values) apply(name, value);
        }
        return resolved;
    }
    function setLocalValue(name, value, location = 'assign') {
        const scopeValueMap = scope => {
            if (!scope.values) scope.values = new Map();
            return scope.values;
        };
        if (location === 'assign') {
            for (let index = localScopes.length - 1; index >= 0; index -= 1) {
                const values = localScopes[index].values;
                if (values && values.has(name)) {
                    values.set(name, value);
                    return;
                }
            }
            if (rootLocalValues.has(name)) {
                rootLocalValues.set(name, value);
                return;
            }
            rootLocalValues.set(name, value);
            return;
        }
        if (location === 'var' || location === 'function') {
            for (let index = localScopes.length - 1; index >= 0; index -= 1) {
                if (localScopes[index].kind === 'function') {
                    scopeValueMap(localScopes[index]).set(name, value);
                    return;
                }
            }
            rootLocalValues.set(name, value);
            return;
        }
        const top = localScopes[localScopes.length - 1];
        if (top) scopeValueMap(top).set(name, value);
        else rootLocalValues.set(name, value);
    }
    function localValuesSignature() {
        const parts = [];
        const valueSignature = (value, seen) => {
            if (value === null) return 'null';
            if (typeof value !== 'object') return typeof value + ':' + String(value);
            if (seen.has(value)) return 'cycle#' + extractObjectId(value);
            seen.add(value);
            let result;
            if (Array.isArray(value)) {
                result = '[' + value.map(item => valueSignature(item, seen)).join(',') + ']';
            } else {
                result = '{' + Object.keys(value).sort()
                    .map(key => JSON.stringify(key) + ':' + valueSignature(value[key], seen)).join(',') + '}';
            }
            seen.delete(value);
            return result;
        };
        const append = (name, value, content = false) => {
            if (value === UNKNOWN_LOCAL) parts.push(name + '=?');
            else if (value === null) parts.push(name + '=null');
            else if (typeof value === 'object') {
                parts.push(content
                    ? name + '=' + valueSignature(value, new Set())
                    : name + '=obj#' + extractObjectId(value));
            } else parts.push(name + '=' + typeof value + ':' + String(value));
        };
        for (const key of Object.keys(env)) append(key, env[key], true);
        for (const frame of localFunctionScopes) {
            for (const [name, fn] of frame) {
                parts.push('fn:' + name + '=' + (fn && typeof fn === 'object' ? 'fn#' + extractObjectId(fn) : 'null'));
            }
        }
        for (const [name, value] of rootLocalValues) append(name, value);
        for (const scope of localScopes) {
            if (!scope.values) continue;
            for (const [name, value] of scope.values) append(name, value);
        }
        return parts.join('|');
    }
    function setUnknownLocal(name, location = 'assign') {
        setLocalValue(name, UNKNOWN_LOCAL, location);
    }
    function clearLocalValue(name) {
        rootLocalValues.delete(name);
        for (const scope of localScopes) {
            if (scope.values) scope.values.delete(name);
        }
    }
    function declareUninitializedLocal(name, location) {
        if (location === 'var' || location === 'function') {
            for (let index = localScopes.length - 1; index >= 0; index -= 1) {
                if (localScopes[index].kind === 'function') {
                    const values = localScopes[index].values || (localScopes[index].values = new Map());
                    if (!values.has(name)) values.set(name, UNKNOWN_LOCAL);
                    return;
                }
            }
            if (!rootLocalValues.has(name)) rootLocalValues.set(name, UNKNOWN_LOCAL);
            return;
        }
        const top = localScopes[localScopes.length - 1];
        if (top) {
            const values = top.values || (top.values = new Map());
            if (!values.has(name)) values.set(name, UNKNOWN_LOCAL);
        } else if (!rootLocalValues.has(name)) {
            rootLocalValues.set(name, UNKNOWN_LOCAL);
        }
    }
    function collectDeclaredNames(declaration, names) {
        for (const name of collectPatternNames(declaration.id)) names.add(name);
    }
    function collectAssignedScoped(node, names, lexicalScope) {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            for (const item of node) collectAssignedScoped(item, names, lexicalScope);
            return;
        }
        if (
            node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' ||
            node.type === 'ArrowFunctionExpression'
        ) return;
        if (node.type === 'BlockStatement') {
            const blockLexical = new Set(lexicalScope);
            for (const statement of node.body || []) {
                if (statement && statement.type === 'VariableDeclaration' &&
                    (statement.kind === 'let' || statement.kind === 'const')) {
                    for (const declaration of statement.declarations || []) {
                        collectDeclaredNames(declaration, blockLexical);
                    }
                }
            }
            for (const statement of node.body || []) collectAssignedScoped(statement, names, blockLexical);
            return;
        }
        if (node.type === 'ForStatement' || node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
            const loopLexical = new Set(lexicalScope);
            const head = node.type === 'ForStatement' ? node.init : node.left;
            if (head && head.type === 'VariableDeclaration' &&
                (head.kind === 'let' || head.kind === 'const')) {
                for (const declaration of head.declarations || []) {
                    collectDeclaredNames(declaration, loopLexical);
                }
            }
            for (const key of Object.keys(node)) {
                if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
                const value = node[key];
                if (value && typeof value === 'object') collectAssignedScoped(value, names, loopLexical);
            }
            return;
        }
        if (node.type === 'AssignmentExpression') {
            if (node.left && node.left.type === 'Identifier') {
                if (!lexicalScope.has(node.left.name)) names.add(node.left.name);
            } else if (node.left && (node.left.type === 'ObjectPattern' || node.left.type === 'ArrayPattern')) {
                for (const name of collectPatternNames(node.left)) {
                    if (!lexicalScope.has(name)) names.add(name);
                }
            }
        } else if (node.type === 'UpdateExpression' && node.argument && node.argument.type === 'Identifier') {
            if (!lexicalScope.has(node.argument.name)) names.add(node.argument.name);
        } else if (node.type === 'VariableDeclaration' && node.kind !== 'let' && node.kind !== 'const') {
            for (const declaration of node.declarations || []) {
                for (const name of collectPatternNames(declaration.id)) {
                    if (!lexicalScope.has(name)) names.add(name);
                }
            }
        }
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
            const value = node[key];
            if (value && typeof value === 'object') collectAssignedScoped(value, names, lexicalScope);
        }
    }
    function collectAssignedIdentifierNames(node) {
        const names = new Set();
        collectAssignedScoped(node, names, new Set());
        return names;
    }
    function invalidateLocalAssignments(node) {
        for (const name of collectAssignedIdentifierNames(node)) {
            for (const scope of localScopes) {
                if (scope.values && scope.values.has(name)) scope.values.set(name, UNKNOWN_LOCAL);
            }
            if (rootLocalValues.has(name)) rootLocalValues.set(name, UNKNOWN_LOCAL);
        }
    }
    function getLocalValue(name) {
        for (let index = localScopes.length - 1; index >= 0; index -= 1) {
            const values = localScopes[index].values;
            if (values && values.has(name)) return {found: true, value: values.get(name)};
        }
        if (rootLocalValues.has(name)) return {found: true, value: rootLocalValues.get(name)};
        return {found: false};
    }
    function trackedNameForObject(value) {
        if (!value || typeof value !== 'object') return null;
        for (const key of Object.keys(env)) {
            if (hasOwn(env, key) && env[key] === value && isTracked(key)) return key;
        }
        return null;
    }

    function bindingNameIsGlobalObjectAlias(name) {
        if (!GLOBAL_OBJECT_NAMES.has(name)) return false;
        for (let index = localScopes.length - 1; index >= 0; index -= 1) {
            const scope = localScopes[index];
            if (scope.shadowedGlobalNames && scope.shadowedGlobalNames.has(name)) return false;
            if (scope.globalObjectAliases && scope.globalObjectAliases.has(name)) return true;
            if (scope.shadows && scope.shadows.has(name)) return false;
            if (scope.aliases && scope.aliases.has(name)) return false;
            if (scope.params && scope.params.has(name)) return false;
            if (scope.values && scope.values.has(name)) return false;
        }
        if (rootGlobalObjectAliases.has(name)) return true;
        if (rootShadowedGlobalNames.has(name)) return false;
        if (rootLocalValues.has(name)) return false;
        if (topLevelFunctionNames.has(name)) return false;
        return true;
    }

    function staticExpressionTruthiness(node) {
        if (!node) return 'unknown';
        if (node.type === 'Literal') return node.value ? 'truthy' : 'falsy';
        if (node.type === 'ObjectExpression' || node.type === 'ArrayExpression' ||
            node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' ||
            node.type === 'ClassExpression' || node.type === 'ThisExpression') return 'truthy';
        if (node.type === 'Identifier') {
            if (node.name === 'undefined' && !rootLocalValues.has('undefined') &&
                !localScopes.some(scope => (scope.values && scope.values.has('undefined')) ||
                    (scope.params && scope.params.has('undefined')) ||
                    (scope.shadows && scope.shadows.has('undefined')))) return 'falsy';
            if (bindingNameIsGlobalObjectAlias(node.name)) return 'truthy';
            try {
                const value = staticEvaluate(node, localValueEnv());
                if (value !== undefined) return value ? 'truthy' : 'falsy';
            } catch (error) {
                // Unknown local value.
            }
        }
        if (node.type === 'UnaryExpression') {
            if (node.operator === '!') {
                const inner = staticExpressionTruthiness(node.argument);
                if (inner === 'truthy') return 'falsy';
                if (inner === 'falsy') return 'truthy';
            }
            if (node.operator === 'void') return 'falsy';
            if (node.operator === 'typeof') return 'truthy';
        }
        return 'unknown';
    }

    function staticExpressionNullish(node) {
        if (!node) return 'unknown';
        if (node.type === 'Literal') return node.value === null ? 'nullish' : 'non-nullish';
        if (node.type === 'Identifier' && node.name === 'undefined' &&
            !rootLocalValues.has('undefined') &&
            !localScopes.some(scope => (scope.values && scope.values.has('undefined')) ||
                (scope.params && scope.params.has('undefined')) ||
                (scope.shadows && scope.shadows.has('undefined')))) return 'nullish';
        if (node.type === 'UnaryExpression' && node.operator === 'void') return 'nullish';
        const truthiness = staticExpressionTruthiness(node);
        if (truthiness === 'truthy' || node.type === 'ObjectExpression' ||
            node.type === 'ArrayExpression' || node.type === 'FunctionExpression' ||
            node.type === 'ArrowFunctionExpression' || node.type === 'ClassExpression' ||
            node.type === 'ThisExpression') return 'non-nullish';
        if (truthiness === 'falsy' && node.type === 'Literal' && node.value !== null &&
            node.value !== undefined) return 'non-nullish';
        return 'unknown';
    }

    function expressionIsGlobalObject(node) {
        if (!node) return false;
        if (node.type === 'Identifier') return bindingNameIsGlobalObjectAlias(node.name);
        if (node.type === 'ThisExpression') return true;
        if (node.type === 'ConditionalExpression') {
            return expressionIsGlobalObject(node.consequent) && expressionIsGlobalObject(node.alternate);
        }
        if (node.type === 'LogicalExpression') {
            if (node.operator === '||') {
                const leftTruth = staticExpressionTruthiness(node.left);
                if (leftTruth === 'truthy') return expressionIsGlobalObject(node.left);
                if (leftTruth === 'falsy') return expressionIsGlobalObject(node.right);
                return false;
            }
            if (node.operator === '??') {
                const leftNullish = staticExpressionNullish(node.left);
                if (leftNullish === 'nullish') return expressionIsGlobalObject(node.right);
                if (leftNullish === 'non-nullish') return expressionIsGlobalObject(node.left);
                return false;
            }
            if (node.operator === '&&') {
                const leftTruth = staticExpressionTruthiness(node.left);
                if (leftTruth === 'truthy') return expressionIsGlobalObject(node.right);
                return false;
            }
        }
        return false;
    }

    function isExplicitUndefinedArgument(node) {
        if (!node) return true;
        if (node.type === 'UnaryExpression' && node.operator === 'void') return true;
        if (node.type === 'Identifier' && node.name === 'undefined' &&
            !rootLocalValues.has('undefined') &&
            !localScopes.some(scope => (scope.values && scope.values.has('undefined')) ||
                (scope.params && scope.params.has('undefined')) ||
                (scope.shadows && scope.shadows.has('undefined')) ||
                (scope.aliases && scope.aliases.has('undefined')))) return true;
        return false;
    }

    function updateGlobalAliasBinding(name, isGlobal, location = 'assign') {
        if (!GLOBAL_OBJECT_NAMES.has(name)) return;
        let scope = null;
        if (location === 'assign') {
            for (let index = localScopes.length - 1; index >= 0; index -= 1) {
                const candidate = localScopes[index];
                if ((candidate.shadowedGlobalNames && candidate.shadowedGlobalNames.has(name)) ||
                    (candidate.globalObjectAliases && candidate.globalObjectAliases.has(name)) ||
                    (candidate.shadows && candidate.shadows.has(name)) ||
                    (candidate.params && candidate.params.has(name)) ||
                    (candidate.values && candidate.values.has(name))) {
                    scope = candidate;
                    break;
                }
            }
            if (!scope) {
                for (let index = localScopes.length - 1; index >= 0; index -= 1) {
                    if (localScopes[index].kind === 'function') {
                        scope = localScopes[index];
                        break;
                    }
                }
            }
        } else if (location === 'var' || location === 'function') {
            for (let index = localScopes.length - 1; index >= 0; index -= 1) {
                if (localScopes[index].kind === 'function') {
                    scope = localScopes[index];
                    break;
                }
            }
        } else if (localScopes.length > 0) {
            scope = localScopes[localScopes.length - 1];
        }
        const apply = target => {
            if (!target.globalObjectAliases) target.globalObjectAliases = new Set();
            if (!target.shadowedGlobalNames) target.shadowedGlobalNames = new Set();
            if (isGlobal) {
                target.globalObjectAliases.add(name);
                target.shadowedGlobalNames.delete(name);
            } else {
                target.globalObjectAliases.delete(name);
                target.shadowedGlobalNames.add(name);
            }
        };
        if (scope) {
            apply(scope);
        } else if (isGlobal) {
            rootGlobalObjectAliases.add(name);
            rootShadowedGlobalNames.delete(name);
        } else {
            rootGlobalObjectAliases.delete(name);
            rootShadowedGlobalNames.add(name);
        }
    }

    function isUnshadowedGlobalObjectName(name) {
        return GLOBAL_OBJECT_NAMES.has(name) && bindingNameIsGlobalObjectAlias(name);
    }

    function resolveSharedArgumentValue(node) {
        if (!node) return null;
        if (node.type === 'LogicalExpression' && (node.operator === '||' || node.operator === '??')) {
            const leftShared = resolveSharedArgumentValue(node.left);
            if (leftShared) return leftShared;
        }
        if (node.type === 'SequenceExpression' && node.expressions && node.expressions.length > 0) {
            return resolveSharedArgumentValue(node.expressions[node.expressions.length - 1]);
        }
        let value;
        let known = false;
        try {
            value = staticEvaluate(node, localValueEnv());
            known = value !== undefined;
        } catch (error) {
            known = false;
        }
        if (known) {
            if (value && typeof value === 'object' && trackedNameForObject(value)) return value;
            return null;
        }
        if (node.type === 'ConditionalExpression') {
            const consequent = resolveSharedArgumentValue(node.consequent);
            const alternate = resolveSharedArgumentValue(node.alternate);
            if (consequent && consequent === alternate) return consequent;
            return null;
        }
        if (node.type === 'MemberExpression') {
            const object = node.object;
            const globalBase = object && object.type === 'Identifier' &&
                isUnshadowedGlobalObjectName(object.name);
            const property = node.property;
            const key = property && !node.computed && property.type === 'Identifier'
                ? property.name
                : property && property.type === 'Literal' ? String(property.value) : null;
            if (globalBase && key && hasOwn(env, key) && isTracked(key) &&
                env[key] && typeof env[key] === 'object' && trackedNameForObject(env[key])) {
                return env[key];
            }
        }
        return null;
    }

    function currentFunctionParameterIsShared(name) {
        for (let index = localScopes.length - 1; index >= 0; index -= 1) {
            if (localScopes[index].kind === 'function') {
                return Boolean(localScopes[index].paramSharedAliases &&
                    localScopes[index].paramSharedAliases.has(name));
            }
        }
        return false;
    }

    function trackedKind(name) {
        for (let index = localScopes.length - 1; index >= 0; index -= 1) {
            const scope = localScopes[index];
            if (scope.shadows.has(name)) return 'none';
            if (scope.aliases.has(name)) return 'local';
        }
        return tracked.has(name) ? 'base' : 'none';
    }

    function isTracked(name) {
        return trackedKind(name) !== 'none';
    }

    function isInvalidatedTableValue(value) {
        if (!value || typeof value !== 'object') return false;
        for (const name of invalidatedTableNames) {
            if (hasOwn(env, name) && env[name] === value) return true;
        }
        return false;
    }

    function markAlias(name, value, declarationKind = 'assign') {
        clearLocalValue(name);
        let index = localScopes.length - 1;
        if (declarationKind === 'var' || declarationKind === 'assign') {
            // `var` and implicit assignments belong to the nearest function (or
            // global) scope; block scopes only own let/const declarations.
            while (index >= 0 && localScopes[index].kind === 'block') index -= 1;
        }
        const target = index >= 0 ? localScopes[index] : null;
        if (target) {
            if (!target.savedEnv) target.savedEnv = new Map();
            if (!target.savedEnv.has(name)) {
                target.savedEnv.set(name, {had: hasOwn(env, name), value: env[name]});
            }
            env[name] = value;
            if (isInvalidatedTableValue(value)) invalidatedTableNames.add(name);
            target.shadows.delete(name);
            target.aliases.add(name);
            return;
        }
        env[name] = value;
        if (isInvalidatedTableValue(value)) invalidatedTableNames.add(name);
        tracked.add(name);
    }
    function restoreScopeEnv(scope) {
        if (!scope || !scope.savedEnv) return;
        for (const [name, binding] of scope.savedEnv) {
            if (binding.had) env[name] = binding.value;
            else delete env[name];
        }
        scope.savedEnv.clear();
    }

    function markLocalShadow(name) {
        const top = localScopes[localScopes.length - 1];
        if (!top) return;
        top.aliases.delete(name);
        top.shadows.add(name);
    }

    function restoreScopeEnvBinding(scope, name) {
        if (!scope || !scope.savedEnv || !scope.savedEnv.has(name)) return false;
        const binding = scope.savedEnv.get(name);
        if (binding.had) env[name] = binding.value;
        else delete env[name];
        scope.savedEnv.delete(name);
        return true;
    }

    function demoteLocalAlias(name) {
        for (let index = localScopes.length - 1; index >= 0; index -= 1) {
            const scope = localScopes[index];
            if (scope.aliases.delete(name)) {
                scope.shadows.add(name);
                if (!restoreScopeEnvBinding(scope, name)) delete env[name];
                return;
            }
            if (scope.shadows.has(name)) return;
        }
    }

    function mergeTrackedValue(name, value) {
        if (!Array.isArray(value) && (!value || typeof value !== 'object')) {
            invalidatedTableNames.add(name);
            return;
        }
        invalidatedTableNames.delete(name);
        const existing = hasOwn(env, name) ? env[name] : undefined;
        if (
            !Array.isArray(value) &&
            existing &&
            typeof existing === 'object' &&
            !Array.isArray(existing) &&
            existing !== value
        ) {
            Object.assign(existing, value);
            return;
        }
        env[name] = value;
        if (existing && existing !== value) {
            for (const aliasName of tracked) {
                if (aliasName !== name && hasOwn(env, aliasName) && env[aliasName] === existing) {
                    delete env[aliasName];
                    invalidatedTableNames.delete(aliasName);
                }
            }
        }
    }

    function reassignTrackedAlias(name, assignment) {
        const aliases = aliasIdentifiers(assignment.right);
        if (!aliases.some(alias => alias !== name && isTracked(alias) && hasOwn(env, alias))) {
            if (reboundTracked.has(name)) {
                try {
                    const value = evaluateStylesheetInitializer(assignment.right, name, env);
                    if (Array.isArray(value) || (value && typeof value === 'object')) {
                        env[name] = value;
                        invalidatedTableNames.delete(name);
                        return true;
                    }
                    invalidatedTableNames.add(name);
                    return true;
                } catch (error) {
                    // Dynamic values cannot expand the static table safely.
                }
            }
            return false;
        }
        try {
            const value = evaluateStylesheetInitializer(assignment.right, name, env);
            if (!Array.isArray(value) && (!value || typeof value !== 'object')) {
                invalidatedTableNames.add(name);
                return true;
            }
            // `alias = _C` attaches to an existing tracked table;
            // `alias = { ... }` detaches the alias from the shared table.
            for (const trackedName of tracked) {
                if (trackedName !== name && hasOwn(env, trackedName) && env[trackedName] === value) {
                    env[name] = env[trackedName];
                    invalidatedTableNames.delete(name);
                    return true;
                }
            }
            if (name === '_C' || name === '__COMMON_STYLESHEETS__' || !reboundTracked.has(name)) return true;
            const replacement = Object.create(null);
            for (const key of Object.keys(value)) replacement[key] = value[key];
            env[name] = replacement;
            invalidatedTableNames.delete(name);
        } catch (error) {
            // A dynamic alias cannot expand the static table safely.
        }
        return true;
    }

    function processAssignment(assignment, shadowed) {
        const iteratorPrototypeKey = extractIteratorPrototypeMemberKey(assignment.left);
        if (iteratorPrototypeKey) {
            if (assignment.operator !== '=') {
                extractModifiedIteratorPrototypes.add(iteratorPrototypeKey);
            } else {
                const sameMember = extractSameIteratorMember(assignment.left, assignment.right);
                const logicalPreserve = !sameMember && assignment.right &&
                    assignment.right.type === 'LogicalExpression' &&
                    (assignment.right.operator === '||' || assignment.right.operator === '??') &&
                    extractSameIteratorMember(assignment.left, assignment.right.left);
                if (!sameMember && !logicalPreserve) {
                    extractModifiedIteratorPrototypes.add(iteratorPrototypeKey);
                }
            }
        }
        if (assignment.operator !== '=') {
            if (!assignment.left || assignment.left.type !== 'Identifier') return;
            const name = assignment.left.name;
            if ([...localScopes].reverse().some(scope => scope.kind === 'function' &&
                ((scope.pendingTracked && scope.pendingTracked.has(name)) ||
                 (scope.blockedTracked && scope.blockedTracked.has(name))))) return;
            if (shadowed.has(name) && trackedKind(name) === 'none') return;
            if (trackedKind(name) !== 'none') {
                setUnknownLocal(name);
                return;
            }
            try {
                const previous = staticEvaluate(assignment.left, localValueEnv());
                const rightValue = staticEvaluate(assignment.right, localValueEnv());
                let next = undefined;
                if (assignment.operator === '+=' &&
                    (typeof previous === 'string' || typeof rightValue === 'string')) {
                    next = String(previous) + String(rightValue);
                } else if ((assignment.operator === '+=' || assignment.operator === '-=' ||
                    assignment.operator === '*=' || assignment.operator === '/=' ||
                    assignment.operator === '%=' || assignment.operator === '**=') &&
                    typeof previous === 'number' && typeof rightValue === 'number') {
                    if (assignment.operator === '+=') next = previous + rightValue;
                    else if (assignment.operator === '-=') next = previous - rightValue;
                    else if (assignment.operator === '*=') next = previous * rightValue;
                    else if (assignment.operator === '/=') next = previous / rightValue;
                    else if (assignment.operator === '%=') next = previous % rightValue;
                    else next = previous ** rightValue;
                }
                if (next !== undefined) setLocalValue(name, next);
                else setUnknownLocal(name);
            } catch (error) {
                setUnknownLocal(name);
            }
            markLocalShadow(name);
            return;
        }
        if (assignment.left.type === 'Identifier') {
            const name = assignment.left.name;
            if (GLOBAL_OBJECT_NAMES.has(name)) {
                updateGlobalAliasBinding(name, assignment.operator === '=' && expressionIsGlobalObject(assignment.right), 'assign');
            }
            const functionScopes = [...localScopes].reverse().filter(scope => scope.kind === 'function');
            if (functionScopes.some(scope => scope.blockedTracked && scope.blockedTracked.has(name))) return;
            for (const scope of functionScopes) {
                if (scope.pendingTracked && scope.pendingTracked.has(name)) {
                    const aliases = aliasIdentifiers(assignment.right);
                    const aliasesTracked = aliases.some(alias => alias !== name && isTracked(alias) && hasOwn(env, alias));
                    if (aliasesTracked || hasOwn(env, name)) {
                        try {
                            const value = evaluateStylesheetInitializer(
                                assignment.right,
                                name,
                                envWithoutBinding(env, name)
                            );
                            if (Array.isArray(value) || (value && typeof value === 'object')) {
                                markAlias(name, value, 'assign');
                                scope.pendingTracked.delete(name);
                                if (scope.shadows) scope.shadows.delete(name);
                                return;
                            }
                        } catch (error) {
                            // A dynamic alias cannot expand the static table safely.
                        }
                        if (hasOwn(env, name)) return;
                    }
                    scope.pendingTracked.delete(name);
                    if (scope.shadows) scope.shadows.delete(name);
                    clearLocalValue(name);
                    break;
                }
            }
            if (shadowed.has(name) && trackedKind(name) === 'none') return;
            const functionFrame = localFunctionScopes[localFunctionScopes.length - 1];
            if (functionFrame && trackedKind(name) === 'none') {
                const assignedFunction = isInlineFunction(assignment.right) ? assignment.right : null;
                if (assignedFunction) {
                    functionFrame.set(name, assignedFunction);
                    return;
                }
                if (functionFrame.has(name) && functionFrame.get(name) !== null) {
                    functionFrame.set(name, null);
                    return;
                }
            }
            if (shadowed.has(name)) return;
            const kind = trackedKind(name);
            if (kind === 'base' && currentFunctionParameterIsShared(name)) {
                const resolvedShared = resolveSharedArgumentValue(assignment.right);
                if (resolvedShared) {
                    markAlias(name, resolvedShared, 'assign');
                    return;
                }
                const rhsAliases = aliasIdentifiers(assignment.right);
                const rhsAliasesShared = rhsAliases.some(alias =>
                    alias !== name && isTracked(alias) && hasOwn(env, alias));
                if (!rhsAliasesShared) {
                    let value = null;
                    try {
                        value = evaluateStylesheetInitializer(assignment.right, name, env);
                    } catch (error) {
                        value = null;
                    }
                    if (!Array.isArray(value) && (!value || typeof value !== 'object')) value = {};
                    markAlias(name, value, 'assign');
                    return;
                }
            }
            if (kind === 'base' && reassignTrackedAlias(name, assignment)) return;
            if (kind === 'local') {
                const aliases = aliasIdentifiers(assignment.right);
                if (aliases.some(alias => alias !== name && isTracked(alias) && hasOwn(env, alias))) {
                    try {
                        const value = evaluateStylesheetInitializer(assignment.right, name, env);
                        if (Array.isArray(value) || (value && typeof value === 'object')) {
                            env[name] = value;
                            if (isInvalidatedTableValue(value)) invalidatedTableNames.add(name);
                        }
                    } catch (error) {
                        // A dynamic alias cannot expand the static table safely.
                    }
                    return;
                }
                demoteLocalAlias(name);
                return;
            }
            if (kind === 'none') {
                const aliases = aliasIdentifiers(assignment.right);
                if (!aliases.some(alias => alias !== name && isTracked(alias) && hasOwn(env, alias))) {
                    try {
                        const value = staticEvaluate(assignment.right, localValueEnv());
                        if (value !== undefined) setLocalValue(name, value);
                        else setUnknownLocal(name);
                    } catch (error) {
                        setUnknownLocal(name);
                    }
                    return;
                }
                try {
                    const value = evaluateStylesheetInitializer(assignment.right, name, env);
                    if (Array.isArray(value) || (value && typeof value === 'object')) {
                        markAlias(name, value, 'assign');
                    }
                } catch (error) {
                    // A dynamic alias cannot expand the static table safely.
                }
                return;
            }
            try {
                const value = evaluateStylesheetInitializer(assignment.right, name, localValueEnv());
                mergeTrackedValue(name, value);
            } catch (error) {
                invalidatedTableNames.add(name);
            }
            return;
        }
        if (assignment.left.type !== 'MemberExpression' || assignment.left.object.type !== 'Identifier') return;
        const tableName = assignment.left.object.name;
        if ([...localScopes].reverse().some(scope => scope.kind === 'function' &&
            ((scope.pendingTracked && scope.pendingTracked.has(tableName)) ||
             (scope.blockedTracked && scope.blockedTracked.has(tableName))))) return;
        if (invalidatedTableNames.has(tableName)) return;
        if (!isTracked(tableName) || (shadowed.has(tableName) && trackedKind(tableName) === 'none') || !hasOwn(env, tableName)) return;
        const target = env[tableName];
        if (!target || typeof target !== 'object') return;
        const key = propertyName(assignment.left, localValueEnv());
        const value = staticEvaluate(assignment.right, localValueEnv());
        if (Array.isArray(value)) target[key] = value;
    }

    function processExpression(expression, shadowed) {
        if (expression.type === 'AssignmentExpression') processAssignment(expression, shadowed);
        else if (expression.type === 'UpdateExpression') {
            const iteratorPrototypeKey = extractIteratorPrototypeMemberKey(expression.argument);
            if (iteratorPrototypeKey) extractModifiedIteratorPrototypes.add(iteratorPrototypeKey);
            if (expression.argument && expression.argument.type === 'Identifier') {
                const name = expression.argument.name;
                if (!(shadowed.has(name) && trackedKind(name) === 'none') && trackedKind(name) === 'none') {
                    try {
                        const previous = staticEvaluate(expression.argument, localValueEnv());
                        if (typeof previous === 'number') {
                            setLocalValue(name, previous + (expression.operator === '++' ? 1 : -1));
                        } else {
                            setUnknownLocal(name);
                        }
                    } catch (error) {
                        setUnknownLocal(name);
                    }
                    markLocalShadow(name);
                }
            }
        } else if (expression.type === 'SequenceExpression') {
            for (const item of expression.expressions) processExpression(item, shadowed);
        } else if (expression.type === 'UnaryExpression' && expression.operator === 'delete') {
            const iteratorPrototypeKey = extractIteratorPrototypeMemberKey(expression.argument);
            if (iteratorPrototypeKey) extractModifiedIteratorPrototypes.add(iteratorPrototypeKey);
        }
    }

    function isInlineFunction(node) {
        return Boolean(node) && (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression');
    }

    function resolveInlineFunction(expression) {
        if (!expression) return null;
        if (isInlineFunction(expression)) return expression;
        if (expression.type === 'Identifier') {
            for (let index = localFunctionScopes.length - 1; index >= 0; index -= 1) {
                if (localFunctionScopes[index].has(expression.name)) {
                    return localFunctionScopes[index].get(expression.name);
                }
            }
            return null;
        }
        if (
            expression.type === 'MemberExpression' &&
            expression.property && expression.property.type === 'Identifier' &&
            (expression.property.name === 'call' || expression.property.name === 'apply')
        ) {
            return resolveInlineFunction(expression.object);
        }
        return null;
    }

    function callArguments(node) {
        const args = Array.isArray(node.arguments) ? node.arguments.slice() : [];
        const callee = node.callee;
        if (
            callee && callee.type === 'MemberExpression' &&
            callee.property && callee.property.type === 'Identifier'
        ) {
            if (callee.property.name === 'call') return args.slice(1);
            if (callee.property.name === 'apply') {
                const list = args[1];
                if (list && list.type === 'ArrayExpression') return (list.elements || []).filter(Boolean);
                if (list && list.type === 'Identifier') {
                    const resolved = getLocalValue(list.name);
                    if (resolved.found && Array.isArray(resolved.value)) {
                        return resolved.value.map(value => {
                            const trackedName = trackedNameForObject(value);
                            if (trackedName) return {type: 'Identifier', name: trackedName};
                            if (value === null || typeof value !== 'object') return {type: 'Literal', value};
                            return {type: 'Identifier', name: list.name + '#' + extractObjectId(value)};
                        });
                    }
                }
                return [];
            }
        }
        return args;
    }

    function collectVarDeclarationNames(node, names = new Set()) {
        if (!node || typeof node !== 'object') return names;
        if (Array.isArray(node)) {
            for (const item of node) collectVarDeclarationNames(item, names);
            return names;
        }
        if (
            node.type === 'FunctionDeclaration' ||
            node.type === 'FunctionExpression' ||
            node.type === 'ArrowFunctionExpression'
        ) return names;
        if (node.type === 'VariableDeclaration' && (!node.kind || node.kind === 'var')) {
            for (const declaration of node.declarations || []) {
                for (const name of collectPatternNames(declaration.id)) names.add(name);
            }
            return names;
        }
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
            const value = node[key];
            if (value && typeof value === 'object') collectVarDeclarationNames(value, names);
        }
        return names;
    }

    function processFunctionExpression(fn, shadowed, args = []) {
        if (
            !fn ||
            (fn.type !== 'FunctionExpression' && fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionDeclaration') ||
            !fn.body || fn.body.type !== 'BlockStatement'
        ) return;
        if (activeExtractFunctions.has(fn)) return;
        let seen = extractInvocationCache.get(fn);
        if (!seen) {
            seen = new Set();
            extractInvocationCache.set(fn, seen);
        }
        const invocationKey = extractInvocationSignature(args) + '|' + localValuesSignature();
        if (seen.has(invocationKey)) return;
        if (seen.size >= MAX_EXTRACT_INVOCATIONS_PER_FUNCTION) return;
        seen.add(invocationKey);
        activeExtractFunctions.add(fn);
        const localFunctions = new Map();
        const functionBodyStatements = fn.body.body || [];
        for (const name of collectVarDeclarationNames(fn.body)) {
            localFunctions.set(name, null);
        }
        for (const child of functionBodyStatements) {
            if (child.type === 'FunctionDeclaration' && child.id && child.id.name) {
                localFunctions.set(child.id.name, child);
            }
        }
        const paramSharedAliases = new Set();
        const pendingTracked = new Set();
        const blockedTracked = new Set();
        for (const [name, binding] of localFunctions) {
            if (!isTracked(name)) continue;
            if (binding && typeof binding === 'object') blockedTracked.add(name);
            else pendingTracked.add(name);
        }
        const innerShadowed = new Set(shadowed);
        const parameterAliases = new Set();
        const parameterShadows = new Set();
        const paramGlobalObjectAliases = new Set();
        const savedEnvBindings = new Map();
        const sharedParamValues = new Map();
        const earlierParamBindings = new Map();

        const params = Array.isArray(fn.params) ? fn.params : [];
        const parameterNames = new Set();
        for (const param of params) {
            for (const paramName of collectPatternNames(param)) parameterNames.add(paramName);
        }
        const withEarlierParamScope = callback => {
            const scope = {
                kind: 'function',
                aliases: new Set(),
                shadows: new Set(),
                values: new Map(),
                params: new Set(),
                globalObjectAliases: new Set(),
                shadowedGlobalNames: new Set(),
            };
            for (const [name, info] of earlierParamBindings) {
                scope.params.add(name);
                if (GLOBAL_OBJECT_NAMES.has(name)) {
                    if (info.isGlobal) scope.globalObjectAliases.add(name);
                    else scope.shadowedGlobalNames.add(name);
                }
                if (info.known) scope.values.set(name, info.value);
                else if (!GLOBAL_OBJECT_NAMES.has(name)) scope.values.set(name, UNKNOWN_LOCAL);
            }
            localScopes.push(scope);
            try {
                return callback();
            } finally {
                localScopes.pop();
            }
        };
        const recordEarlierParam = (name, info) => {
            earlierParamBindings.set(name, info);
        };
        const analyzePatternParamGlobals = (param, argument) => {
            const result = new Map();
            const pattern = param && param.type === 'AssignmentPattern' ? param.left : param;
            if (!pattern || (pattern.type !== 'ObjectPattern' && pattern.type !== 'ArrayPattern')) return result;
            const argumentIsUndefined = !argument || isExplicitUndefinedArgument(argument);
            let rootSource;
            if (!argumentIsUndefined) {
                rootSource = {
                    status: argument.type === 'ObjectExpression' || argument.type === 'ArrayExpression'
                        ? 'value' : 'unknown',
                    node: argument,
                    useDefaultCtx: false,
                };
            } else if (param.type === 'AssignmentPattern') {
                const init = param.right;
                rootSource = {
                    status: init && (init.type === 'ObjectExpression' || init.type === 'ArrayExpression')
                        ? 'value' : 'unknown',
                    node: init,
                    useDefaultCtx: true,
                };
            } else {
                rootSource = {status: 'unknown', node: null, useDefaultCtx: false};
            }
            const evalGlobal = (sourceNode, useDefaultCtx) => {
                if (!sourceNode) return false;
                try {
                    const evaluate = () => expressionIsGlobalObject(sourceNode);
                    return useDefaultCtx ? withEarlierParamScope(evaluate) : evaluate();
                } catch (error) {
                    return false;
                }
            };
            const propertyKey = property => {
                if (!property || !property.key) return null;
                if (property.computed) {
                    if (property.key.type === 'Literal') return String(property.key.value);
                    return null;
                }
                if (property.key.type === 'Identifier') return property.key.name;
                if (property.key.type === 'Literal') return String(property.key.value);
                return null;
            };
            const propertySource = (source, keyName) => {
                if (source.status !== 'value') {
                    return {status: source.status, node: null, useDefaultCtx: source.useDefaultCtx};
                }
                if (source.node && source.node.type === 'ObjectExpression') {
                    let matched = null;
                    let unknownOverride = false;
                    for (const property of source.node.properties || []) {
                        if (!property) continue;
                        if (property.type === 'SpreadElement' || property.type === 'ExperimentalSpreadProperty') {
                            matched = null;
                            unknownOverride = true;
                            continue;
                        }
                        if (property.type !== 'Property') continue;
                        if (property.computed) {
                            const key = propertyKey(property);
                            if (key === null) {
                                matched = null;
                                unknownOverride = true;
                            } else if (key === keyName) {
                                matched = property;
                                unknownOverride = false;
                            }
                            continue;
                        }
                        if (propertyKey(property) === keyName) {
                            matched = property;
                            unknownOverride = false;
                        }
                    }
                    if (matched) {
                        return {status: 'value', node: matched.value, useDefaultCtx: source.useDefaultCtx};
                    }
                    if (unknownOverride) {
                        return {status: 'unknown', node: null, useDefaultCtx: source.useDefaultCtx};
                    }
                    return {status: 'missing', node: null, useDefaultCtx: source.useDefaultCtx};
                }
                return {status: 'unknown', node: null, useDefaultCtx: source.useDefaultCtx};
            };
            const elementSource = (source, index) => {
                if (source.status !== 'value') {
                    return {status: source.status, node: null, useDefaultCtx: source.useDefaultCtx};
                }
                if (source.node && source.node.type === 'ArrayExpression') {
                    const element = (source.node.elements || [])[index];
                    if (!element) return {status: 'missing', node: null, useDefaultCtx: source.useDefaultCtx};
                    return {status: 'value', node: element, useDefaultCtx: source.useDefaultCtx};
                }
                return {status: 'unknown', node: null, useDefaultCtx: source.useDefaultCtx};
            };
            const visit = (binding, source) => {
                if (!binding) return;
                if (binding.type === 'RestElement') {
                    for (const name of collectPatternNames(binding.argument)) {
                        if (GLOBAL_OBJECT_NAMES.has(name)) result.set(name, {isGlobal: false});
                    }
                    return;
                }
                if (binding.type === 'AssignmentPattern') {
                    let effective = source;
                    if (source.status === 'missing' ||
                        (source.status === 'value' && isExplicitUndefinedArgument(source.node))) {
                        effective = {status: 'value', node: binding.right, useDefaultCtx: true};
                    }
                    visit(binding.left, effective);
                    return;
                }
                if (binding.type === 'Identifier') {
                    if (GLOBAL_OBJECT_NAMES.has(binding.name)) {
                        result.set(binding.name, {
                            isGlobal: source.status === 'value' && evalGlobal(source.node, source.useDefaultCtx),
                        });
                    }
                    return;
                }
                if (binding.type === 'ObjectPattern') {
                    for (const property of binding.properties || []) {
                        if (!property) continue;
                        if (property.type === 'RestElement') {
                            visit(property.argument, {status: 'unknown', node: null, useDefaultCtx: source.useDefaultCtx});
                            continue;
                        }
                        const keyName = propertyKey(property);
                        const childSource = keyName === null
                            ? {status: 'unknown', node: null, useDefaultCtx: source.useDefaultCtx}
                            : propertySource(source, keyName);
                        visit(property.value, childSource);
                    }
                    return;
                }
                if (binding.type === 'ArrayPattern') {
                    const elements = binding.elements || [];
                    for (let index = 0; index < elements.length; index += 1) {
                        const element = elements[index];
                        if (!element) continue;
                        if (element.type === 'RestElement') {
                            visit(element.argument, {status: 'unknown', node: null, useDefaultCtx: source.useDefaultCtx});
                            continue;
                        }
                        visit(element, elementSource(source, index));
                    }
                }
            };
            visit(pattern, rootSource);
            return result;
        };
        for (let index = 0; index < params.length; index += 1) {
            const param = params[index];
            if (!param) continue;
            const target = param.type === 'AssignmentPattern' ? param.left : param;
            const argument = args[index] || null;
            let paramIsGlobal = false;
            let paramStaticKnown = false;
            let paramStaticValue = UNKNOWN_LOCAL;
            const patternGlobalInfo = target && target.type !== 'Identifier'
                ? analyzePatternParamGlobals(param, args[index] || null)
                : null;
            if (target && target.type === 'Identifier') {
                const argumentIsUndefined = !argument || isExplicitUndefinedArgument(argument);
                const hasArgumentValue = Boolean(argument) && !argumentIsUndefined;
                const useDefault = argumentIsUndefined && param.type === 'AssignmentPattern';
                const effectiveArgument = hasArgumentValue
                    ? argument
                    : (useDefault ? param.right : (argument || null));
                const evaluateEffective = callback =>
                    useDefault ? withEarlierParamScope(callback) : callback();
                if (effectiveArgument) {
                    if (GLOBAL_OBJECT_NAMES.has(target.name) &&
                        evaluateEffective(() => expressionIsGlobalObject(effectiveArgument))) {
                        paramGlobalObjectAliases.add(target.name);
                        paramIsGlobal = true;
                    }
                    try {
                        const argumentValue = evaluateEffective(() =>
                            resolveSharedArgumentValue(effectiveArgument));
                        if (argumentValue) {
                            paramSharedAliases.add(target.name);
                            sharedParamValues.set(target.name, argumentValue);
                            paramStaticKnown = true;
                            paramStaticValue = argumentValue;
                        }
                    } catch (error) {
                        // Dynamic arguments cannot be proven to alias the shared table.
                    }
                    if (!paramStaticKnown) {
                        const evaluateStatic = () => {
                            try {
                                const value = staticEvaluate(effectiveArgument, localValueEnv());
                                if (value !== undefined) {
                                    paramStaticKnown = true;
                                    paramStaticValue = value;
                                }
                            } catch (error) {
                                // Unknown parameter values remain unknown.
                            }
                        };
                        evaluateEffective(evaluateStatic);
                    }
                }
            }
            if (target && target.type === 'Identifier' && sharedParamValues.has(target.name)) {
                const name = target.name;
                if (!savedEnvBindings.has(name)) {
                    savedEnvBindings.set(name, {
                        had: hasOwn(env, name),
                        value: env[name],
                    });
                }
                env[name] = sharedParamValues.get(name);
                if (isInvalidatedTableValue(env[name])) invalidatedTableNames.add(name);
                if (!tracked.has(name)) parameterAliases.add(name);
                if (localFunctions.has(name)) localFunctions.set(name, null);
                recordEarlierParam(name, {
                    isGlobal: false,
                    known: true,
                    value: sharedParamValues.get(name),
                });
                continue;
            }
            if (target && target.type === 'Identifier') {
                const name = target.name;
                const boundFunction = argument ? resolveInlineFunction(argument) : null;
                if (boundFunction) {
                    localFunctions.set(name, boundFunction);
                    parameterShadows.add(name);
                } else if (localFunctions.has(name)) {
                    localFunctions.set(name, null);
                } else if (localFunctionScopes.some(frame => frame.has(name))) {
                    localFunctions.set(name, null);
                } else if (argument && argument.type === 'Identifier' && !shadowed.has(argument.name) &&
                    isTracked(argument.name) && hasOwn(env, argument.name)) {
                    if (!savedEnvBindings.has(name)) {
                        savedEnvBindings.set(name, {
                            had: hasOwn(env, name),
                            value: env[name],
                        });
                    }
                    env[name] = env[argument.name];
                    if (isInvalidatedTableValue(env[name])) invalidatedTableNames.add(name);
                    parameterAliases.add(name);
                } else if (isTracked(name) || (hasOwn(env, name) && env[name])) {
                    parameterShadows.add(name);
                } else {
                    // Any unbound parameter must not accidentally resolve to an outer helper.
                    for (let scopeIndex = localFunctionScopes.length - 1; scopeIndex >= 0; scopeIndex -= 1) {
                        if (localFunctionScopes[scopeIndex].has(name)) {
                            localFunctions.set(name, null);
                            break;
                        }
                    }
                }
                recordEarlierParam(name, {
                    isGlobal: paramIsGlobal && !parameterShadows.has(name),
                    known: paramStaticKnown,
                    value: paramStaticValue,
                });
            } else {
                for (const name of collectPatternNames(param)) {
                    if (isTracked(name)) innerShadowed.add(name);
                    parameterShadows.add(name);
                    localFunctions.set(name, null);
                    const patternInfo = patternGlobalInfo && patternGlobalInfo.get(name);
                    const isGlobalPattern = Boolean(patternInfo && patternInfo.isGlobal);
                    if (isGlobalPattern) paramGlobalObjectAliases.add(name);
                    recordEarlierParam(name, {
                        isGlobal: isGlobalPattern,
                        known: false,
                        value: UNKNOWN_LOCAL,
                    });
                }
            }
        }
        const functionShadowedGlobals = new Set();
        for (const varName of collectVarDeclarationNames(fn.body)) {
            if (GLOBAL_OBJECT_NAMES.has(varName) && !parameterNames.has(varName)) {
                functionShadowedGlobals.add(varName);
            }
        }
        for (const child of functionBodyStatements) {
            if (child.type === 'FunctionDeclaration' && child.id && child.id.type === 'Identifier' &&
                GLOBAL_OBJECT_NAMES.has(child.id.name)) {
                functionShadowedGlobals.add(child.id.name);
            }
        }
        localScopes.push({
            kind: 'function',
            aliases: parameterAliases,
            shadows: parameterShadows,
            values: new Map(),
            body: fn.body,
            pendingTracked,
            blockedTracked,
            params: parameterNames,
            paramSharedAliases,
            globalObjectAliases: paramGlobalObjectAliases,
            shadowedGlobalNames: functionShadowedGlobals,
        });
        for (let index = 0; index < params.length; index += 1) {
            const param = params[index];
            if (!param) continue;
            const target = param.type === 'AssignmentPattern' ? param.left : param;
            const rawArgument = args[index];
            const argument = rawArgument && !isExplicitUndefinedArgument(rawArgument) ? rawArgument : null;
            if (!target || target.type !== 'Identifier') {
                for (const name of collectPatternNames(param)) {
                    if (!parameterAliases.has(name)) setUnknownLocal(name, 'function');
                }
                continue;
            }
            const name = target.name;
            if (parameterAliases.has(name)) continue;
            let bound = false;
            if (argument) {
                try {
                    const staticArg = staticEvaluate(argument, localValueEnv());
                    setLocalValue(name, staticArg === undefined ? undefined : staticArg, 'function');
                    bound = true;
                } catch (error) {
                    // Dynamic arguments shadow any outer local value.
                }
            }
            if (!bound && param.type === 'AssignmentPattern') {
                try {
                    const fallback = staticEvaluate(param.right, localValueEnv());
                    setLocalValue(name, fallback === undefined ? undefined : fallback, 'function');
                    bound = true;
                } catch (error) {
                    // Dynamic defaults remain unknown.
                }
            }
            if (!bound) setUnknownLocal(name, 'function');
        }
        localFunctionScopes.push(localFunctions);
        try {
            for (const child of fn.body.body) {
                if (processStatement(child, innerShadowed)) break;
            }
        } finally {
            restoreScopeEnv(localScopes[localScopes.length - 1]);
            for (const [name, binding] of savedEnvBindings) {
                if (binding.had) env[name] = binding.value;
                else delete env[name];
            }
            localFunctionScopes.pop();
            localScopes.pop();
            activeExtractFunctions.delete(fn);
        }
    }

    function countIdentifierOccurrences(node, name) {
        if (!node || typeof node !== 'object') return 0;
        if (Array.isArray(node)) {
            return node.reduce((total, item) => total + countIdentifierOccurrences(item, name), 0);
        }
        let total = node.type === 'Identifier' && node.name === name ? 1 : 0;
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
            const value = node[key];
            if (value && typeof value === 'object') total += countIdentifierOccurrences(value, name);
        }
        return total;
    }

    function processIIFE(expression, shadowed) {
        if (!expression) return;
        let callee = null;
        let args = [];
        if (expression.type === 'CallExpression') {
            callee = resolveInlineFunction(expression.callee);
            args = callArguments(expression);
        } else if (
            expression.type === 'AssignmentExpression' &&
            expression.operator === '=' &&
            expression.right.type === 'CallExpression'
        ) {
            callee = resolveInlineFunction(expression.right.callee);
            args = callArguments(expression.right);
        }
        if (callee) processFunctionExpression(callee, shadowed, args);
    }

    function findIgnoredFunctionDeclaration(name) {
        for (let index = localFunctionScopes.length - 1; index >= 0; index -= 1) {
            const frame = localFunctionScopes[index];
            if (frame && frame.has(name)) return frame.get(name);
        }
        return null;
    }

    function ignoredExpressionDefinitelyThrows(node, depth = 0, overrides = null, getEnv = null) {
        if (!node || typeof node !== 'object' || depth > 12) return false;
        const env = getEnv || localValueEnv;
        if (node.type === 'CallExpression' && node.callee && node.callee.type === 'Identifier') {
            const name = node.callee.name;
            const fn = overrides && overrides.has(name)
                ? overrides.get(name)
                : findIgnoredFunctionDeclaration(name);
            if (fn && fn.body) {
                if (fn.body.type === 'BlockStatement') {
                    return ignoredStatementsDefinitelyThrow(fn.body.body, depth + 1, overrides, getEnv);
                }
                return ignoredExpressionDefinitelyThrows(fn.body, depth + 1, overrides, getEnv);
            }
            return false;
        }
        if (node.type === 'SequenceExpression') {
            return (node.expressions || []).some(expr =>
                ignoredExpressionDefinitelyThrows(expr, depth, overrides, getEnv));
        }
        if (node.type === 'AssignmentExpression') {
            return ignoredExpressionDefinitelyThrows(node.right, depth, overrides, getEnv);
        }
        if (node.type === 'ConditionalExpression') {
            const condition = evaluateKnownCondition(node.test, env());
            if (condition.known) {
                return ignoredExpressionDefinitelyThrows(
                    condition.value ? node.consequent : node.alternate, depth, overrides, getEnv);
            }
            return ignoredExpressionDefinitelyThrows(node.consequent, depth, overrides, getEnv) &&
                ignoredExpressionDefinitelyThrows(node.alternate, depth, overrides, getEnv);
        }
        if (node.type === 'LogicalExpression') {
            const left = evaluateKnownCondition(node.left, env());
            if (!left.known) {
                return ignoredExpressionDefinitelyThrows(node.left, depth, overrides, getEnv);
            }
            if (node.operator === '&&') {
                return left.value
                    ? ignoredExpressionDefinitelyThrows(node.right, depth, overrides, getEnv) : false;
            }
            if (node.operator === '||') {
                return left.value
                    ? false : ignoredExpressionDefinitelyThrows(node.right, depth, overrides, getEnv);
            }
            if (node.operator === '??') {
                return left.value === null || left.value === undefined
                    ? ignoredExpressionDefinitelyThrows(node.right, depth, overrides, getEnv) : false;
            }
        }
        return false;
    }

    function ignoredStatementCompletion(stmt, depth = 0, overrides = null, getEnv = null, labels = null) {
        if (!stmt || typeof stmt !== 'object' || depth > 12) return 'normal';
        const env = getEnv || localValueEnv;
        if (stmt.type === 'ThrowStatement') return 'throw';
        if (stmt.type === 'ReturnStatement') {
            return ignoredExpressionDefinitelyThrows(stmt.argument, depth, overrides, getEnv)
                ? 'throw' : 'return';
        }
        if (stmt.type === 'BreakStatement') {
            return stmt.label && stmt.label.type === 'Identifier' ? 'break:' + stmt.label.name : 'break';
        }
        if (stmt.type === 'ContinueStatement') {
            return stmt.label && stmt.label.type === 'Identifier' ? 'continue:' + stmt.label.name : 'continue';
        }
        if (stmt.type === 'BlockStatement') {
            return ignoredStatementsCompletion(stmt.body, depth + 1, overrides, getEnv);
        }
        if (stmt.type === 'ExpressionStatement') {
            return ignoredExpressionDefinitelyThrows(stmt.expression, depth, overrides, getEnv)
                ? 'throw' : 'normal';
        }
        if (stmt.type === 'VariableDeclaration') {
            return (stmt.declarations || []).some(declaration =>
                ignoredExpressionDefinitelyThrows(declaration.init, depth, overrides, getEnv))
                ? 'throw' : 'normal';
        }
        if (stmt.type === 'IfStatement') {
            const condition = evaluateKnownCondition(stmt.test, env());
            if (condition.known) {
                return ignoredStatementCompletion(
                    condition.value ? stmt.consequent : stmt.alternate, depth + 1, overrides, getEnv);
            }
            const first = ignoredStatementCompletion(stmt.consequent, depth + 1, overrides, getEnv);
            const second = ignoredStatementCompletion(stmt.alternate, depth + 1, overrides, getEnv);
            return first === second ? first : 'maybe';
        }
        if (stmt.type === 'LabeledStatement') {
            const labels = [];
            let target = stmt;
            while (target && target.type === 'LabeledStatement' && target.body) {
                if (target.label && target.label.type === 'Identifier') labels.push(target.label.name);
                target = target.body;
            }
            if (!target) return 'normal';
            const bodyIsLoop = target.type === 'WhileStatement' || target.type === 'DoWhileStatement' ||
                target.type === 'ForStatement' || target.type === 'ForInStatement' ||
                target.type === 'ForOfStatement';
            const completion = ignoredStatementCompletion(
                target, depth + 1, overrides, getEnv,
                bodyIsLoop && labels.length > 0 ? new Set(labels) : null);
            if (completion === 'break' || completion === 'continue') return completion;
            if (typeof completion === 'string') {
                if (completion.startsWith('break:')) {
                    if (labels.includes(completion.slice('break:'.length))) return 'normal';
                } else if (completion.startsWith('continue:')) {
                    if (labels.includes(completion.slice('continue:'.length))) return 'normal';
                }
            }
            return completion;
        }
        if (stmt.type === 'TryStatement') {
            let tryCompletion;
            const blockCompletion = ignoredStatementCompletion(stmt.block, depth + 1, overrides, getEnv);
            if (blockCompletion === 'throw') {
                tryCompletion = stmt.handler
                    ? ignoredStatementCompletion(stmt.handler.body, depth + 1, overrides, getEnv)
                    : 'throw';
            } else {
                tryCompletion = blockCompletion;
            }
            if (stmt.finalizer) {
                const finalizerCompletion = ignoredStatementCompletion(
                    stmt.finalizer, depth + 1, overrides, getEnv);
                if (finalizerCompletion !== 'normal') return finalizerCompletion;
            }
            return tryCompletion;
        }
        if (stmt.type === 'SwitchStatement') {
            let discriminant;
            let known = false;
            try {
                discriminant = staticEvaluate(stmt.discriminant, env());
                known = true;
            } catch (error) {
                known = false;
            }
            if (!known) return 'maybe';
            const cases = stmt.cases || [];
            let startIndex = -1;
            let defaultIndex = -1;
            for (let index = 0; index < cases.length; index += 1) {
                const switchCase = cases[index];
                if (!switchCase.test) {
                    if (defaultIndex === -1) defaultIndex = index;
                    continue;
                }
                try {
                    if (staticEvaluate(switchCase.test, env()) === discriminant) {
                        startIndex = index;
                        break;
                    }
                } catch (error) {
                    return 'maybe';
                }
            }
            if (startIndex === -1) startIndex = defaultIndex;
            if (startIndex === -1) return 'normal';
            let uncertain = false;
            for (let index = startIndex; index < cases.length; index += 1) {
                const completion = ignoredStatementsCompletion(
                    cases[index].consequent || [], depth + 1, overrides, getEnv);
                if (completion === 'normal') continue;
                if (completion === 'break') return uncertain ? 'maybe' : 'normal';
                if (completion === 'maybe') {
                    uncertain = true;
                    continue;
                }
                return uncertain ? 'maybe' : completion;
            }
            return uncertain ? 'maybe' : 'normal';
        }
        if (stmt.type === 'ForInStatement' || stmt.type === 'ForOfStatement') {
            const bodyCompletion = ignoredStatementCompletion(stmt.body, depth + 1, overrides, getEnv);
            let valueKnown = false;
            let value;
            try {
                value = staticEvaluate(stmt.right, env());
                valueKnown = true;
            } catch (error) {
                valueKnown = false;
            }
            if (valueKnown) {
                if (stmt.type === 'ForOfStatement') {
                    if (value === null || value === undefined ||
                        (typeof value !== 'object' && typeof value !== 'string')) {
                        return 'throw';
                    }
                    if (Array.isArray(value) || typeof value === 'string') {
                        const prototypeKey = Array.isArray(value) ? 'Array.prototype' : 'String.prototype';
                        if (extractModifiedIteratorPrototypes.has(prototypeKey)) {
                            if (typeof bodyCompletion === 'string' &&
                                (bodyCompletion.startsWith('break:') || bodyCompletion.startsWith('continue:'))) {
                                return bodyCompletion;
                            }
                            return bodyCompletion === 'normal' ? 'normal' : 'maybe';
                        }
                        if (value.length === 0) return 'normal';
                        if (bodyCompletion === 'throw') return 'throw';
                        if (bodyCompletion === 'return') return 'return';
                        if (bodyCompletion === 'maybe') return 'maybe';
                        if (typeof bodyCompletion === 'string' &&
                            (bodyCompletion.startsWith('break:') || bodyCompletion.startsWith('continue:'))) {
                            return bodyCompletion;
                        }
                        return 'normal';
                    }
                    return 'throw';
                } else {
                    if (value === null || value === undefined) return 'normal';
                    if ((typeof value === 'object' || typeof value === 'function') &&
                        Object.keys(value).length === 0) return 'normal';
                    if (typeof value === 'string' && value.length === 0) return 'normal';
                    if (typeof value !== 'object' && typeof value !== 'function' && typeof value !== 'string') {
                        return 'normal';
                    }
                    if (typeof value === 'object' || typeof value === 'function' || typeof value === 'string') {
                        if (bodyCompletion === 'throw') return 'throw';
                        if (bodyCompletion === 'return') return 'return';
                        if (bodyCompletion === 'maybe') return 'maybe';
                        if (typeof bodyCompletion === 'string' &&
                            (bodyCompletion.startsWith('break:') || bodyCompletion.startsWith('continue:'))) {
                            return bodyCompletion;
                        }
                        return 'normal';
                    }
                }
            }
            if (bodyCompletion === 'throw' || bodyCompletion === 'return') return 'maybe';
            if (bodyCompletion === 'maybe') return 'maybe';
            if (bodyCompletion === 'break') return 'normal';
            if (typeof bodyCompletion === 'string' &&
                (bodyCompletion.startsWith('break:') || bodyCompletion.startsWith('continue:'))) {
                return bodyCompletion;
            }
            return 'normal';
        }
        if (stmt.type === 'WhileStatement' || stmt.type === 'ForStatement' || stmt.type === 'DoWhileStatement') {
            const test = stmt.type === 'WhileStatement' || stmt.type === 'ForStatement' || stmt.type === 'DoWhileStatement'
                ? stmt.test : null;
            const condition = stmt.type === 'ForStatement' && !stmt.test
                ? {known: true, value: true}
                : evaluateKnownCondition(test, env());
            if (stmt.type !== 'DoWhileStatement' && condition.known && !condition.value) return 'normal';
            const bodyCompletion = ignoredStatementCompletion(stmt.body, depth + 1, overrides, getEnv);
            if (stmt.type === 'DoWhileStatement') {
                if (bodyCompletion === 'throw') return 'throw';
                if (bodyCompletion === 'return') return 'return';
                if (bodyCompletion === 'break') return 'normal';
                if (bodyCompletion === 'maybe') return 'maybe';
                if (typeof bodyCompletion === 'string' && bodyCompletion.startsWith('break:')) {
                    return bodyCompletion;
                }
                if (typeof bodyCompletion === 'string' && bodyCompletion.startsWith('continue:')) {
                    const target = bodyCompletion.slice('continue:'.length);
                    if (labels && labels.has(target)) {
                        if (condition.known && !condition.value) return 'normal';
                        return 'maybe';
                    }
                    return bodyCompletion;
                }
                if (condition.known && !condition.value) return 'normal';
                return 'maybe';
            }
            if (bodyCompletion === 'break') return 'normal';
            if (!condition.known) return 'maybe';
            if (condition.value) {
                if (bodyCompletion === 'throw') return 'throw';
                if (bodyCompletion === 'return') return 'return';
                if (bodyCompletion === 'maybe') return 'maybe';
                if (typeof bodyCompletion === 'string' && bodyCompletion.startsWith('break:')) {
                    return bodyCompletion;
                }
                return 'maybe';
            }
            return 'normal';
        }
        return 'normal';
    }

    function ignoredStatementsCompletion(statements, depth = 0, overrides = null, getEnv = null) {
        let uncertain = false;
        for (const statement of statements || []) {
            const completion = ignoredStatementCompletion(statement, depth, overrides, getEnv);
            if (completion === 'normal') continue;
            if (completion === 'maybe') {
                uncertain = true;
                continue;
            }
            if (uncertain) return 'maybe';
            return completion;
        }
        return uncertain ? 'maybe' : 'normal';
    }

    function ignoredStatementAlwaysAbrupt(stmt, depth = 0, overrides = null, getEnv = null) {
        if (!stmt || depth > 12) return false;
        if (stmt.type === 'ThrowStatement' || stmt.type === 'ReturnStatement' ||
            stmt.type === 'BreakStatement' || stmt.type === 'ContinueStatement') return true;
        const completion = ignoredStatementCompletion(stmt, depth, overrides, getEnv);
        return completion === 'throw' || completion === 'return' ||
            completion === 'break' || completion === 'continue';
    }

    function ignoredStatementMayExitWithoutThrow(
        stmt, depth = 0, overrides = null, getEnv = null, ignoreUnlabeledBreak = false
    ) {
        if (!stmt || typeof stmt !== 'object' || depth > 12) return false;
        const completion = ignoredStatementCompletion(stmt, depth, overrides, getEnv);
        if (completion === 'return' || completion === 'continue') return true;
        if (completion === 'break') return !ignoreUnlabeledBreak;
        if (typeof completion === 'string' &&
            (completion.startsWith('break:') || completion.startsWith('continue:'))) return true;
        if (completion === 'throw' || completion === 'normal') return false;
        if (stmt.type === 'BlockStatement') {
            return (stmt.body || []).some(child =>
                ignoredStatementMayExitWithoutThrow(
                    child, depth + 1, overrides, getEnv, ignoreUnlabeledBreak));
        }
        if (stmt.type === 'IfStatement') {
            const condition = evaluateKnownCondition(stmt.test, (getEnv || localValueEnv)());
            if (condition.known) {
                return ignoredStatementMayExitWithoutThrow(
                    condition.value ? stmt.consequent : stmt.alternate,
                    depth + 1, overrides, getEnv, ignoreUnlabeledBreak);
            }
            return ignoredStatementMayExitWithoutThrow(
                    stmt.consequent, depth + 1, overrides, getEnv, ignoreUnlabeledBreak) ||
                (stmt.alternate
                    ? ignoredStatementMayExitWithoutThrow(
                        stmt.alternate, depth + 1, overrides, getEnv, ignoreUnlabeledBreak)
                    : false);
        }
        if (stmt.type === 'LabeledStatement') {
            return ignoredStatementMayExitWithoutThrow(
                stmt.body, depth + 1, overrides, getEnv, ignoreUnlabeledBreak);
        }
        if (stmt.type === 'ForStatement' || stmt.type === 'ForInStatement' ||
            stmt.type === 'ForOfStatement' || stmt.type === 'WhileStatement' ||
            stmt.type === 'DoWhileStatement') {
            return ignoredStatementMayExitWithoutThrow(
                stmt.body, depth + 1, overrides, getEnv, ignoreUnlabeledBreak);
        }
        if (stmt.type === 'TryStatement') {
            return Boolean(
                (stmt.block && ignoredStatementMayExitWithoutThrow(
                    stmt.block, depth + 1, overrides, getEnv, ignoreUnlabeledBreak)) ||
                (stmt.handler && ignoredStatementMayExitWithoutThrow(
                    stmt.handler.body, depth + 1, overrides, getEnv, ignoreUnlabeledBreak)) ||
                (stmt.finalizer && ignoredStatementMayExitWithoutThrow(
                    stmt.finalizer, depth + 1, overrides, getEnv, ignoreUnlabeledBreak))
            );
        }
        if (stmt.type === 'SwitchStatement') {
            return (stmt.cases || []).some(switchCase =>
                (switchCase.consequent || []).some(child =>
                    ignoredStatementMayExitWithoutThrow(
                        child, depth + 1, overrides, getEnv, true)));
        }
        return false;
    }

    function ignoredStatementsDefinitelyThrow(statements, depth = 0, overrides = null, getEnv = null) {
        for (const statement of statements || []) {
            if (ignoredStatementDefinitelyThrows(statement, depth, overrides, getEnv)) return true;
            const completion = ignoredStatementCompletion(statement, depth, overrides, getEnv);
            if (completion === 'throw') return true;
            if (completion === 'maybe') {
                if (ignoredStatementMayExitWithoutThrow(statement, depth, overrides, getEnv)) return false;
                continue;
            }
            if (ignoredStatementAlwaysAbrupt(statement, depth, overrides, getEnv)) return false;
        }
        return false;
    }

    function ignoredStatementDefinitelyThrows(stmt, depth = 0, overrides = null, getEnv = null) {
        if (!stmt || typeof stmt !== 'object' || depth > 12) return false;
        const env = getEnv || localValueEnv;
        if (stmt.type === 'ThrowStatement') return true;
        if (stmt.type === 'BlockStatement') {
            return ignoredStatementsDefinitelyThrow(stmt.body, depth, overrides, getEnv);
        }
        if (stmt.type === 'ExpressionStatement') {
            return ignoredExpressionDefinitelyThrows(stmt.expression, depth, overrides, getEnv);
        }
        if (stmt.type === 'VariableDeclaration') {
            return (stmt.declarations || []).some(declaration =>
                ignoredExpressionDefinitelyThrows(declaration.init, depth, overrides, getEnv));
        }
        if (stmt.type === 'IfStatement') {
            const condition = evaluateKnownCondition(stmt.test, env());
            if (condition.known) {
                return ignoredStatementDefinitelyThrows(
                    condition.value ? stmt.consequent : stmt.alternate, depth, overrides, getEnv);
            }
            return ignoredStatementDefinitelyThrows(stmt.consequent, depth, overrides, getEnv) &&
                ignoredStatementDefinitelyThrows(stmt.alternate, depth, overrides, getEnv);
        }
        if (stmt.type === 'TryStatement') {
            if (stmt.finalizer) {
                if (ignoredStatementsDefinitelyThrow(stmt.finalizer.body, depth, overrides, getEnv)) return true;
                const finalizerCompletion = ignoredStatementsCompletion(
                    stmt.finalizer.body, depth, overrides, getEnv);
                if (finalizerCompletion === 'throw') return true;
                if (finalizerCompletion === 'maybe') {
                    if ((stmt.finalizer.body || []).some(child =>
                        ignoredStatementMayExitWithoutThrow(child, depth, overrides, getEnv))) return false;
                } else if (finalizerCompletion !== 'normal') {
                    return false;
                }
            }
            const blockThrows = stmt.block &&
                ignoredStatementsDefinitelyThrow(stmt.block.body, depth, overrides, getEnv);
            if (!blockThrows) return false;
            if (!stmt.handler) return true;
            return ignoredStatementsDefinitelyThrow(
                stmt.handler.body && stmt.handler.body.body, depth, overrides, getEnv);
        }
        if (stmt.type === 'LabeledStatement' || stmt.type === 'SwitchStatement' ||
            stmt.type === 'ForStatement' || stmt.type === 'ForInStatement' ||
            stmt.type === 'ForOfStatement' || stmt.type === 'WhileStatement' ||
            stmt.type === 'DoWhileStatement') {
            return ignoredStatementCompletion(stmt, depth, overrides, getEnv) === 'throw';
        }
        return false;
    }

    function shadowGlobalBindingsInIgnoredStatement(node) {
        const UNKNOWN_HELPER = Symbol('ignored-helper-unknown');
        const helperLocalValues = new Map();
        const helperFunctionOverrides = new Map();
        const helperEnv = () => {
            const resolved = localValueEnv();
            for (const [name, value] of helperLocalValues) {
                if (value === UNKNOWN_HELPER) delete resolved[name];
                else resolved[name] = value;
            }
            return resolved;
        };
        const captureAliasState = () => ({
            rootAliases: new Set(rootGlobalObjectAliases),
            rootShadows: new Set(rootShadowedGlobalNames),
            scopes: localScopes.map(scope => ({
                scope,
                globalObjectAliases: scope.globalObjectAliases ? new Set(scope.globalObjectAliases) : null,
                shadowedGlobalNames: scope.shadowedGlobalNames ? new Set(scope.shadowedGlobalNames) : null,
            })),
        });
        const restoreAliasState = state => {
            rootGlobalObjectAliases.clear();
            for (const name of state.rootAliases) rootGlobalObjectAliases.add(name);
            rootShadowedGlobalNames.clear();
            for (const name of state.rootShadows) rootShadowedGlobalNames.add(name);
            for (const item of state.scopes) {
                if (item.globalObjectAliases) {
                    if (!item.scope.globalObjectAliases) item.scope.globalObjectAliases = new Set();
                    item.scope.globalObjectAliases.clear();
                    for (const name of item.globalObjectAliases) item.scope.globalObjectAliases.add(name);
                } else {
                    delete item.scope.globalObjectAliases;
                }
                if (item.shadowedGlobalNames) {
                    if (!item.scope.shadowedGlobalNames) item.scope.shadowedGlobalNames = new Set();
                    item.scope.shadowedGlobalNames.clear();
                    for (const name of item.shadowedGlobalNames) item.scope.shadowedGlobalNames.add(name);
                } else {
                    delete item.scope.shadowedGlobalNames;
                }
            }
        };
        const captureHelperState = () => ({
            aliases: captureAliasState(),
            locals: new Map(helperLocalValues),
            overrides: new Map(helperFunctionOverrides),
        });
        const restoreHelperState = state => {
            restoreAliasState(state.aliases);
            helperLocalValues.clear();
            for (const [name, value] of state.locals) helperLocalValues.set(name, value);
            helperFunctionOverrides.clear();
            for (const [name, fn] of state.overrides) helperFunctionOverrides.set(name, fn);
        };
        const mergeAliasTarget = (targets) => {
            const shadow = new Set();
            const alias = new Set();
            for (const target of targets) {
                for (const name of target.shadows || []) shadow.add(name);
            }
            for (const target of targets) {
                for (const name of target.aliases || []) {
                    if (!shadow.has(name)) alias.add(name);
                }
            }
            return {aliases: alias, shadows: shadow};
        };
        const mergeHelperStates = states => {
            if (!states.length) return;
            const root = mergeAliasTarget(states.map(state => ({
                aliases: state.aliases.rootAliases,
                shadows: state.aliases.rootShadows,
            })));
            rootGlobalObjectAliases.clear();
            for (const name of root.aliases) rootGlobalObjectAliases.add(name);
            rootShadowedGlobalNames.clear();
            for (const name of root.shadows) rootShadowedGlobalNames.add(name);
            const scopeCount = states[0].aliases.scopes.length;
            for (let index = 0; index < scopeCount; index += 1) {
                const scope = states[0].aliases.scopes[index].scope;
                const merged = mergeAliasTarget(states.map(state => {
                    const item = state.aliases.scopes[index];
                    return {
                        aliases: item.globalObjectAliases || new Set(),
                        shadows: item.shadowedGlobalNames || new Set(),
                    };
                }));
                if (merged.aliases.size > 0) {
                    if (!scope.globalObjectAliases) scope.globalObjectAliases = new Set();
                    scope.globalObjectAliases.clear();
                    for (const name of merged.aliases) scope.globalObjectAliases.add(name);
                } else {
                    delete scope.globalObjectAliases;
                }
                if (merged.shadows.size > 0) {
                    if (!scope.shadowedGlobalNames) scope.shadowedGlobalNames = new Set();
                    scope.shadowedGlobalNames.clear();
                    for (const name of merged.shadows) scope.shadowedGlobalNames.add(name);
                } else {
                    delete scope.shadowedGlobalNames;
                }
            }
            const localKeys = new Set();
            for (const state of states) for (const key of state.locals.keys()) localKeys.add(key);
            helperLocalValues.clear();
            for (const key of localKeys) {
                let first = true;
                let value;
                let same = true;
                for (const state of states) {
                    if (!state.locals.has(key)) { same = false; break; }
                    const current = state.locals.get(key);
                    if (first) { first = false; value = current; }
                    else if (current !== value) { same = false; break; }
                }
                helperLocalValues.set(key, same ? value : UNKNOWN_HELPER);
            }
            const overrideKeys = new Set();
            for (const state of states) for (const key of state.overrides.keys()) overrideKeys.add(key);
            helperFunctionOverrides.clear();
            for (const key of overrideKeys) {
                let first = true;
                let value;
                let same = true;
                for (const state of states) {
                    if (!state.overrides.has(key)) { same = false; break; }
                    const current = state.overrides.get(key);
                    if (first) { first = false; value = current; }
                    else if (current !== value) { same = false; break; }
                }
                if (same && value) helperFunctionOverrides.set(key, value);
                else helperFunctionOverrides.set(key, null);
            }
        };
        const controlOutcomes = control => {
            if (!control) return [];
            if (typeof control === 'string' && control.startsWith('mixed:')) {
                return control.slice('mixed:'.length).split(',').filter(Boolean);
            }
            return [control];
        };
        const combineControlOutcomes = outcomes => {
            const unique = [...new Set(outcomes.filter(Boolean))].sort();
            if (unique.length === 0) return null;
            if (unique.length === 1) return unique[0];
            return 'mixed:' + unique.join(',');
        };
        const pendingAbruptStates = [];
        const recordPendingAbrupt = (control, state) => {
            const outcomes = controlOutcomes(control);
            if (outcomes.length > 0) pendingAbruptStates.push({outcomes, state});
        };
        const consumePendingAbrupt = (startIndex, predicate) => {
            const entries = pendingAbruptStates.splice(startIndex);
            const remainingEntries = [];
            const consumedStates = [];
            for (const entry of entries) {
                const remainingOutcomes = entry.outcomes.filter(outcome => !predicate(outcome));
                if (remainingOutcomes.length !== entry.outcomes.length) consumedStates.push(entry.state);
                if (remainingOutcomes.length > 0) remainingEntries.push({outcomes: remainingOutcomes, state: entry.state});
            }
            for (const entry of remainingEntries) pendingAbruptStates.push(entry);
            if (consumedStates.length > 0) {
                mergeHelperStates([captureHelperState(), ...consumedStates]);
            }
        };
        const runUnknownBranches = branches => {
            const base = captureHelperState();
            const outcomes = [];
            for (const branch of branches) {
                restoreHelperState(base);
                const control = branch ? (branch() || null) : null;
                outcomes.push({control, state: captureHelperState()});
            }
            restoreHelperState(base);
            const falling = outcomes.filter(outcome => !outcome.control);
            if (falling.length > 0) {
                mergeHelperStates(falling.map(outcome => outcome.state));
                for (const outcome of outcomes) {
                    if (outcome.control) recordPendingAbrupt(outcome.control, outcome.state);
                }
                return null;
            }
            mergeHelperStates(outcomes.map(outcome => outcome.state));
            const allOutcomes = outcomes.flatMap(outcome => controlOutcomes(outcome.control));
            return combineControlOutcomes(allOutcomes);
        };
        const setHelperLocalFromExpression = (name, expression) => {
            if (!expression) {
                helperLocalValues.set(name, UNKNOWN_HELPER);
                return;
            }
            try {
                const value = staticEvaluate(expression, helperEnv());
                helperLocalValues.set(name, value === undefined ? undefined : value);
            } catch (error) {
                helperLocalValues.set(name, UNKNOWN_HELPER);
            }
        };
        const setHelperFunctionOverride = (name, expression) => {
            if (!expression) {
                helperFunctionOverrides.delete(name);
                return;
            }
            if (expression.type === 'FunctionExpression' || expression.type === 'ArrowFunctionExpression' ||
                expression.type === 'FunctionDeclaration') {
                helperFunctionOverrides.set(name, expression);
            } else if (expression.type === 'Identifier') {
                if (helperFunctionOverrides.has(expression.name)) {
                    helperFunctionOverrides.set(name, helperFunctionOverrides.get(expression.name));
                } else {
                    const original = findIgnoredFunctionDeclaration(expression.name);
                    helperFunctionOverrides.set(name, original || null);
                }
            } else {
                helperFunctionOverrides.set(name, null);
            }
        };
        const markHelperUnknown = name => {
            helperLocalValues.set(name, UNKNOWN_HELPER);
            helperFunctionOverrides.set(name, null);
        };
        const walkPatternDefaults = pattern => {
            if (!pattern || typeof pattern !== 'object') return null;
            if (pattern.type === 'AssignmentPattern') {
                const control = walkExpression(pattern.right);
                if (control) return control;
                return walkPatternDefaults(pattern.left);
            }
            if (pattern.type === 'ObjectPattern') {
                for (const property of pattern.properties || []) {
                    if (!property) continue;
                    if (property.type === 'RestElement') {
                        const control = walkPatternDefaults(property.argument);
                        if (control) return control;
                    } else {
                        if (property.computed && property.key) {
                            const keyControl = walkExpression(property.key);
                            if (keyControl) return keyControl;
                        }
                        const control = walkPatternDefaults(property.value || property);
                        if (control) return control;
                    }
                }
                return null;
            }
            if (pattern.type === 'ArrayPattern') {
                for (const element of pattern.elements || []) {
                    const control = walkPatternDefaults(element);
                    if (control) return control;
                }
                return null;
            }
            if (pattern.type === 'RestElement') return walkPatternDefaults(pattern.argument);
            return null;
        };
        const applyGlobalDeclaration = (declaration, kind) => {
            if (!declaration) return;
            if (declaration.id && declaration.id.type === 'Identifier') {
                const name = declaration.id.name;
                if (kind === 'var' && GLOBAL_OBJECT_NAMES.has(name)) {
                    if (!declaration.init) {
                        const functionScope = [...localScopes].reverse()
                            .find(scope => scope.kind === 'function');
                        if (!functionScope) {
                            setHelperLocalFromExpression(name, null);
                            setHelperFunctionOverride(name, null);
                            return;
                        }
                        const hasBinding = (functionScope.params && functionScope.params.has(name)) ||
                            (functionScope.globalObjectAliases && functionScope.globalObjectAliases.has(name)) ||
                            (functionScope.shadowedGlobalNames && functionScope.shadowedGlobalNames.has(name)) ||
                            (functionScope.shadows && functionScope.shadows.has(name)) ||
                            (functionScope.values && functionScope.values.has(name));
                        if (!hasBinding) updateGlobalAliasBinding(name, false, 'var');
                        setHelperLocalFromExpression(name, null);
                        setHelperFunctionOverride(name, null);
                        return;
                    }
                    const isGlobalInit = expressionIsGlobalObject(declaration.init);
                    updateGlobalAliasBinding(name, isGlobalInit, 'var');
                }
                setHelperLocalFromExpression(name, declaration.init || null);
                if (declaration.init) setHelperFunctionOverride(name, declaration.init);
                return;
            }
            if (kind === 'var') {
                for (const name of collectPatternNames(declaration.id)) {
                    if (GLOBAL_OBJECT_NAMES.has(name)) updateGlobalAliasBinding(name, false, 'var');
                }
            }
            for (const name of collectPatternNames(declaration.id)) {
                markHelperUnknown(name);
            }
        };
        const walkExpression = expression => {
            if (!expression || typeof expression !== 'object') return null;
            if (Array.isArray(expression)) {
                for (const item of expression) {
                    const control = walkExpression(item);
                    if (control) return control;
                }
                return null;
            }
            if (expression.type === 'FunctionExpression' || expression.type === 'ArrowFunctionExpression' ||
                expression.type === 'FunctionDeclaration') {
                return null;
            }
            if (expression.type === 'UnaryExpression' && expression.operator === 'delete') {
                const iteratorPrototypeKey = extractIteratorPrototypeMemberKey(expression.argument);
                if (iteratorPrototypeKey) extractModifiedIteratorPrototypes.add(iteratorPrototypeKey);
                return null;
            }
            if (expression.type === 'AssignmentExpression') {
                const rightControl = walkExpression(expression.right);
                if (rightControl) return rightControl;
                const iteratorPrototypeKey = extractIteratorPrototypeMemberKey(expression.left);
                if (iteratorPrototypeKey) {
                    if (expression.operator !== '=') {
                        extractModifiedIteratorPrototypes.add(iteratorPrototypeKey);
                    } else {
                        const sameMember = extractSameIteratorMember(expression.left, expression.right);
                        const logicalPreserve = !sameMember && expression.right &&
                            expression.right.type === 'LogicalExpression' &&
                            (expression.right.operator === '||' || expression.right.operator === '??') &&
                            extractSameIteratorMember(expression.left, expression.right.left);
                        if (!sameMember && !logicalPreserve) {
                            extractModifiedIteratorPrototypes.add(iteratorPrototypeKey);
                        }
                    }
                }
                if (expression.left && expression.left.type === 'Identifier') {
                    const name = expression.left.name;
                    if (GLOBAL_OBJECT_NAMES.has(name)) {
                        updateGlobalAliasBinding(
                            name,
                            expression.operator === '=' && expressionIsGlobalObject(expression.right),
                            'assign'
                        );
                    }
                    if (expression.operator === '=') {
                        setHelperLocalFromExpression(name, expression.right);
                        setHelperFunctionOverride(name, expression.right);
                    } else {
                        markHelperUnknown(name);
                    }
                } else if (expression.left && expression.left.type === 'MemberExpression') {
                    const leftControl = walkExpression(expression.left);
                    if (leftControl) return leftControl;
                } else if (expression.left && typeof expression.left === 'object') {
                    for (const name of collectPatternNames(expression.left)) {
                        if (GLOBAL_OBJECT_NAMES.has(name)) updateGlobalAliasBinding(name, false, 'assign');
                        markHelperUnknown(name);
                    }
                    const defaultsControl = walkPatternDefaults(expression.left);
                    if (defaultsControl) return defaultsControl;
                }
                return null;
            }
            if (expression.type === 'SequenceExpression') {
                for (const item of expression.expressions || []) {
                    const control = walkExpression(item);
                    if (control) return control;
                }
                return null;
            }
            if (expression.type === 'CallExpression') {
                const calleeControl = walkExpression(expression.callee);
                if (calleeControl) return calleeControl;
                for (const arg of expression.arguments || []) {
                    const argControl = walkExpression(arg);
                    if (argControl) return argControl;
                }
                if (expression.callee && expression.callee.type === 'Identifier' &&
                    ignoredExpressionDefinitelyThrows(expression, 0, helperFunctionOverrides, helperEnv)) {
                    return 'throw';
                }
                return null;
            }
            if (expression.type === 'ConditionalExpression') {
                const testControl = walkExpression(expression.test);
                if (testControl) return testControl;
                const condition = evaluateKnownCondition(expression.test, helperEnv());
                if (condition.known) {
                    return walkExpression(condition.value ? expression.consequent : expression.alternate);
                }
                return runUnknownBranches([
                    () => walkExpression(expression.consequent),
                    () => walkExpression(expression.alternate),
                ]);
            }
            if (expression.type === 'LogicalExpression') {
                const leftControl = walkExpression(expression.left);
                if (leftControl) return leftControl;
                const left = evaluateKnownCondition(expression.left, helperEnv());
                if (left.known) {
                    if (expression.operator === '&&') {
                        return left.value ? walkExpression(expression.right) : null;
                    }
                    if (expression.operator === '||') {
                        return left.value ? null : walkExpression(expression.right);
                    }
                    if (expression.operator === '??') {
                        return left.value === null || left.value === undefined
                            ? walkExpression(expression.right) : null;
                    }
                }
                return runUnknownBranches([
                    null,
                    () => walkExpression(expression.right),
                ]);
            }
            if (expression.type === 'UpdateExpression') {
                const iteratorPrototypeKey = extractIteratorPrototypeMemberKey(expression.argument);
                if (iteratorPrototypeKey) extractModifiedIteratorPrototypes.add(iteratorPrototypeKey);
                if (expression.argument && expression.argument.type === 'Identifier') {
                    const name = expression.argument.name;
                    let changed = false;
                    try {
                        const previous = staticEvaluate(expression.argument, helperEnv());
                        if (typeof previous === 'number') {
                            const delta = expression.operator === '++' ? 1 : -1;
                            helperLocalValues.set(name, previous + delta);
                            changed = true;
                        }
                    } catch (error) {
                        // Unknown update result.
                    }
                    if (!changed) helperLocalValues.set(name, UNKNOWN_HELPER);
                    helperFunctionOverrides.set(name, null);
                    if (GLOBAL_OBJECT_NAMES.has(name)) updateGlobalAliasBinding(name, false, 'assign');
                    return null;
                }
                if (iteratorPrototypeKey) return null;
            }
            for (const key of Object.keys(expression)) {
                if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
                const value = expression[key];
                if (value && typeof value === 'object') {
                    if (Array.isArray(value)) {
                        for (const item of value) {
                            if (item && typeof item === 'object' && typeof item.type === 'string' &&
                                !item.type.endsWith('Statement')) {
                                const control = walkExpression(item);
                                if (control) return control;
                            }
                        }
                    } else if (typeof value.type === 'string' && !value.type.endsWith('Statement')) {
                        const control = walkExpression(value);
                        if (control) return control;
                    }
                }
            }
            return null;
        };
        const helperLoopLabels = new WeakMap();
        const helperStateSignature = () => {
            const parts = [];
            for (const [name, value] of helperLocalValues) {
                let description;
                if (value === UNKNOWN_HELPER) description = '?';
                else if (value === null) description = 'null';
                else if (value === undefined) description = 'undefined';
                else if (typeof value === 'object' || typeof value === 'function') description = typeof value;
                else description = typeof value + ':' + String(value);
                parts.push(name + '=' + description);
            }
            parts.sort();
            parts.push('A:' + [...rootGlobalObjectAliases].sort().join(','));
            parts.push('S:' + [...rootShadowedGlobalNames].sort().join(','));
            for (const scope of localScopes) {
                if (scope.globalObjectAliases) {
                    parts.push('ga:' + [...scope.globalObjectAliases].sort().join(','));
                }
                if (scope.shadowedGlobalNames) {
                    parts.push('gs:' + [...scope.shadowedGlobalNames].sort().join(','));
                }
            }
            return parts.join('|');
        };
        const helperTestIsConstantTrue = (test, type) => {
            if (type === 'ForStatement' && !test) return true;
            if (!test) return false;
            let hasIdentifier = false;
            const visit = node => {
                if (!node || typeof node !== 'object' || hasIdentifier) return;
                if (Array.isArray(node)) {
                    for (const item of node) visit(item);
                    return;
                }
                if (node.type === 'Identifier') {
                    hasIdentifier = true;
                    return;
                }
                if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' ||
                    node.type === 'FunctionDeclaration') return;
                for (const key of Object.keys(node)) {
                    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
                    const value = node[key];
                    if (value && typeof value === 'object') visit(value);
                }
            };
            visit(test);
            if (hasIdentifier) return false;
            try {
                return Boolean(staticEvaluate(test, helperEnv()));
            } catch (error) {
                return false;
            }
        };
        const helperBodyHasBreak = body => {
            let found = false;
            const visit = node => {
                if (!node || typeof node !== 'object' || found) return;
                if (Array.isArray(node)) {
                    for (const item of node) visit(item);
                    return;
                }
                if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' ||
                    node.type === 'FunctionDeclaration') return;
                if (node.type === 'BreakStatement' || node.type === 'ThrowStatement' ||
                    node.type === 'ReturnStatement') {
                    found = true;
                    return;
                }
                for (const key of Object.keys(node)) {
                    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
                    const value = node[key];
                    if (value && typeof value === 'object') visit(value);
                }
            };
            visit(body);
            return found;
        };
        const helperLoopBudgetExceeded = (statement, ownLabels) => {
            for (const key of helperLocalValues.keys()) helperLocalValues.set(key, UNKNOWN_HELPER);
            const control = walkStatement(statement.body);
            const action = loopControlAction(control, ownLabels);
            if (action === 'break' || action === 'continue') return null;
            return control;
        };
        const loopControlAction = (control, ownLabels) => {
            if (!control) return 'continue';
            const outcomes = controlOutcomes(control);
            let hasBreak = false;
            let hasContinue = false;
            let hasPropagate = false;
            for (const outcome of outcomes) {
                if (outcome === 'break' ||
                    (outcome.startsWith('break:') && ownLabels.has(outcome.slice(6)))) {
                    hasBreak = true;
                } else if (outcome === 'continue' ||
                    (outcome.startsWith('continue:') && ownLabels.has(outcome.slice(9)))) {
                    hasContinue = true;
                } else {
                    hasPropagate = true;
                }
            }
            if (hasBreak && !hasPropagate) return 'break';
            if (hasPropagate) return 'propagate';
            if (hasContinue) return 'continue';
            return 'break';
        };
        const runWithAbruptBoundary = (predicate, fn) => {
            const startIndex = pendingAbruptStates.length;
            const result = fn();
            consumePendingAbrupt(startIndex, predicate);
            return result;
        };
        const withLoopBoundary = (statement, fn) => runWithAbruptBoundary(outcome => {
            if (outcome === 'break' || outcome === 'continue') return true;
            const ownLabels = helperLoopLabels.get(statement);
            if (!ownLabels) return false;
            if (outcome.startsWith('break:')) return ownLabels.has(outcome.slice(6));
            if (outcome.startsWith('continue:')) return ownLabels.has(outcome.slice(9));
            return false;
        }, fn);
        const walkStatements = statements => {
            for (const statement of statements || []) {
                const control = walkStatement(statement);
                if (control) return control;
            }
            return null;
        };
        const walkWhile = statement => {
            const ownLabels = helperLoopLabels.get(statement) || new Set();
            const constantTest = helperTestIsConstantTrue(statement.test, 'WhileStatement');
            const hasLexicalBreak = helperBodyHasBreak(statement.body);
            let iterations = 0;
            while (true) {
                const testControl = walkExpression(statement.test);
                if (testControl) return testControl;
                const condition = evaluateKnownCondition(statement.test, helperEnv());
                if (condition.known && !condition.value) return null;
                if (!condition.known) {
                    return runUnknownBranches([
                        null,
                        () => {
                            const bodyControl = walkStatement(statement.body);
                            const action = loopControlAction(bodyControl, ownLabels);
                            return action === 'break' || action === 'continue' ? null : bodyControl;
                        },
                    ]);
                }
                const beforeSignature = helperStateSignature();
                const bodyControl = walkStatement(statement.body);
                const action = loopControlAction(bodyControl, ownLabels);
                if (action === 'break') return null;
                if (action === 'propagate') return bodyControl;
                if (constantTest && !hasLexicalBreak) return null;
                const afterSignature = helperStateSignature();
                if (afterSignature === beforeSignature) return null;
                iterations += 1;
                if (iterations > 100000) return helperLoopBudgetExceeded(statement, ownLabels);
            }
        };
        const walkFor = statement => {
            if (statement.init) {
                const control = statement.init.type === 'VariableDeclaration'
                    ? walkStatement(statement.init) : walkExpression(statement.init);
                if (control) return control;
            }
            const ownLabels = helperLoopLabels.get(statement) || new Set();
            const constantTest = helperTestIsConstantTrue(statement.test, 'ForStatement');
            const hasLexicalBreak = helperBodyHasBreak(statement.body);
            let iterations = 0;
            while (true) {
                if (statement.test) {
                    const testControl = walkExpression(statement.test);
                    if (testControl) return testControl;
                }
                const condition = statement.test
                    ? evaluateKnownCondition(statement.test, helperEnv())
                    : {known: true, value: true};
                if (condition.known && !condition.value) return null;
                if (!condition.known) {
                    return runUnknownBranches([
                        null,
                        () => {
                            const bodyControl = walkStatement(statement.body);
                            const action = loopControlAction(bodyControl, ownLabels);
                            if (action === 'break' || action === 'continue') return null;
                            if (bodyControl) return bodyControl;
                            if (statement.update) return walkExpression(statement.update);
                            return null;
                        },
                    ]);
                }
                const beforeSignature = helperStateSignature();
                const bodyControl = walkStatement(statement.body);
                const action = loopControlAction(bodyControl, ownLabels);
                if (action === 'break') return null;
                if (action === 'propagate') return bodyControl;
                if (statement.update) {
                    const updateControl = walkExpression(statement.update);
                    if (updateControl) return updateControl;
                }
                if (constantTest && !hasLexicalBreak) return null;
                const afterSignature = helperStateSignature();
                if (afterSignature === beforeSignature) return null;
                iterations += 1;
                if (iterations > 100000) return helperLoopBudgetExceeded(statement, ownLabels);
            }
        };
        const walkStatementInner = statement => {
            if (!statement || typeof statement !== 'object') return null;
            if (statement.type === 'BlockStatement') return walkStatements(statement.body);
            if (statement.type === 'VariableDeclaration') {
                for (const declaration of statement.declarations || []) {
                    const initControl = walkExpression(declaration.init);
                    if (initControl) return initControl;
                    const defaultsControl = walkPatternDefaults(declaration.id);
                    if (defaultsControl) return defaultsControl;
                    applyGlobalDeclaration(declaration, statement.kind);
                }
                return null;
            }
            if (statement.type === 'ExpressionStatement') return walkExpression(statement.expression);
            if (statement.type === 'ThrowStatement') {
                const control = walkExpression(statement.argument);
                return control || 'throw';
            }
            if (statement.type === 'ReturnStatement') {
                const control = walkExpression(statement.argument);
                return control === 'throw' ? 'throw' : 'return';
            }
            if (statement.type === 'BreakStatement') {
                const label = statement.label && statement.label.type === 'Identifier' ? statement.label.name : '';
                return label ? 'break:' + label : 'break';
            }
            if (statement.type === 'ContinueStatement') {
                const label = statement.label && statement.label.type === 'Identifier' ? statement.label.name : '';
                return label ? 'continue:' + label : 'continue';
            }
            if (statement.type === 'IfStatement') {
                const testControl = walkExpression(statement.test);
                if (testControl) return testControl;
                const condition = evaluateKnownCondition(statement.test, helperEnv());
                if (condition.known) {
                    return walkStatement(condition.value ? statement.consequent : statement.alternate);
                }
                return runUnknownBranches([
                    () => walkStatement(statement.consequent),
                    () => walkStatement(statement.alternate),
                ]);
            }
            if (statement.type === 'WhileStatement') return walkWhile(statement);
            if (statement.type === 'DoWhileStatement') {
                const ownLabels = helperLoopLabels.get(statement) || new Set();
                const constantTest = helperTestIsConstantTrue(statement.test, 'DoWhileStatement');
                const hasAbrupt = helperBodyHasBreak(statement.body);
                let iterations = 0;
                while (true) {
                    const beforeSignature = helperStateSignature();
                    const bodyControl = walkStatement(statement.body);
                    const action = loopControlAction(bodyControl, ownLabels);
                    if (action === 'break') return null;
                    if (action === 'propagate') return bodyControl;
                    const testControl = walkExpression(statement.test);
                    if (testControl) return testControl;
                    const condition = evaluateKnownCondition(statement.test, helperEnv());
                    if (condition.known && !condition.value) return null;
                    if (!condition.known) {
                        return runUnknownBranches([
                            null,
                            () => walkStatement(statement.body),
                        ]);
                    }
                    if (constantTest && !hasAbrupt) return null;
                    const afterSignature = helperStateSignature();
                    if (afterSignature === beforeSignature) return null;
                    iterations += 1;
                    if (iterations > 100000) return helperLoopBudgetExceeded(statement, ownLabels);
                }
            }
            if (statement.type === 'ForStatement') return walkFor(statement);
            if (statement.type === 'ForInStatement' || statement.type === 'ForOfStatement') {
                const rightControl = walkExpression(statement.right);
                if (rightControl) return rightControl;
                let rightValue;
                let rightKnown = false;
                try {
                    rightValue = staticEvaluate(statement.right, helperEnv());
                    rightKnown = true;
                } catch (error) {
                    rightKnown = false;
                }
                let items = null;
                if (rightKnown) {
                    if (statement.type === 'ForOfStatement') {
                        if (rightValue === null || rightValue === undefined ||
                            (typeof rightValue !== 'object' && typeof rightValue !== 'string')) {
                            return 'throw';
                        }
                        if (!Array.isArray(rightValue) && typeof rightValue !== 'string') {
                            return 'throw';
                        }
                        const prototypeKey = Array.isArray(rightValue) ? 'Array.prototype' : 'String.prototype';
                        if (extractModifiedIteratorPrototypes.has(prototypeKey)) {
                            rightKnown = false;
                        } else {
                            items = Array.from(rightValue);
                            if (items.length === 0) return null;
                        }
                    } else {
                        items = rightValue === null || rightValue === undefined ? [] : Object.keys(rightValue);
                        if (items.length === 0) return null;
                    }
                }
                const bindLeft = () => {
                    if (statement.left && statement.left.type === 'VariableDeclaration') {
                        if (statement.left.kind === 'var') {
                            for (const declaration of statement.left.declarations || []) {
                                if (declaration.id && declaration.id.type === 'Identifier' &&
                                    !declaration.init && GLOBAL_OBJECT_NAMES.has(declaration.id.name)) {
                                    updateGlobalAliasBinding(declaration.id.name, false, 'assign');
                                    markHelperUnknown(declaration.id.name);
                                    return null;
                                }
                            }
                        }
                        return walkStatement(statement.left);
                    }
                    if (statement.left && statement.left.type === 'Identifier') {
                        const name = statement.left.name;
                        if (GLOBAL_OBJECT_NAMES.has(name)) updateGlobalAliasBinding(name, false, 'assign');
                        markHelperUnknown(name);
                        return null;
                    }
                    if (statement.left && typeof statement.left === 'object') {
                        for (const name of collectPatternNames(statement.left)) {
                            if (GLOBAL_OBJECT_NAMES.has(name)) updateGlobalAliasBinding(name, false, 'assign');
                            markHelperUnknown(name);
                        }
                        return walkPatternDefaults(statement.left);
                    }
                    return null;
                };
                if (!rightKnown || items) {
                    const count = rightKnown ? Math.min(items.length, 64) : 1;
                    for (let index = 0; index < count; index += 1) {
                        if (!rightKnown) {
                            const control = runUnknownBranches([
                                null,
                                () => {
                                    const leftControl = bindLeft();
                                    if (leftControl) return leftControl;
                                    const bodyControl = walkStatement(statement.body);
                                    return bodyControl === 'break' || bodyControl === 'continue' ? null : bodyControl;
                                },
                            ]);
                            return control;
                        }
                        const leftControl = bindLeft();
                        if (leftControl) return leftControl;
                        const bodyControl = walkStatement(statement.body);
                        const action = loopControlAction(bodyControl, helperLoopLabels.get(statement) || new Set());
                        if (action === 'break') return null;
                        if (action === 'propagate') return bodyControl;
                    }
                    return null;
                }
                return null;
            }
            if (statement.type === 'SwitchStatement') {
                const discriminantControl = walkExpression(statement.discriminant);
                if (discriminantControl) return discriminantControl;
                const cases = statement.cases || [];
                let discriminant;
                let discriminantKnown = false;
                try {
                    discriminant = staticEvaluate(statement.discriminant, helperEnv());
                    discriminantKnown = true;
                } catch (error) {
                    discriminantKnown = false;
                }
                const runCaseBody = switchCase => {
                    for (const item of switchCase.consequent || []) {
                        if (item.type === 'BreakStatement' && !item.label) return 'switch-break';
                        const control = walkStatement(item);
                        if (control === 'break') return 'switch-break';
                        if (control) return control;
                    }
                    return null;
                };
                const runFromIndex = startIndex => {
                    for (let index = startIndex; index < cases.length; index += 1) {
                        const control = runCaseBody(cases[index]);
                        if (control === 'switch-break') return null;
                        if (control) return control;
                    }
                    return null;
                };
                const caseBranchFrom = index => () => runFromIndex(index);
                if (!discriminantKnown) {
                    for (const switchCase of cases) {
                        if (!switchCase.test) continue;
                        const testControl = walkExpression(switchCase.test);
                        if (testControl) return testControl;
                    }
                    const branches = cases.map((_, index) => caseBranchFrom(index));
                    branches.push(null);
                    return runUnknownBranches(branches);
                }
                let startIndex = -1;
                let defaultIndex = -1;
                let unknownTest = false;
                let unknownTestIndex = -1;
                for (let index = 0; index < cases.length; index += 1) {
                    const switchCase = cases[index];
                    if (!switchCase.test) {
                        if (defaultIndex === -1) defaultIndex = index;
                        continue;
                    }
                    const testControl = walkExpression(switchCase.test);
                    if (testControl) return testControl;
                    let testKnown = false;
                    let testValue;
                    try {
                        testValue = staticEvaluate(switchCase.test, helperEnv());
                        testKnown = true;
                    } catch (error) {
                        testKnown = false;
                    }
                    if (!testKnown) {
                        unknownTest = true;
                        unknownTestIndex = index;
                        break;
                    }
                    if (testValue === discriminant) {
                        startIndex = index;
                        break;
                    }
                }
                if (unknownTest) {
                    const starts = new Set();
                    for (let index = unknownTestIndex; index < cases.length; index += 1) starts.add(index);
                    if (defaultIndex !== -1) starts.add(defaultIndex);
                    const branches = [...starts].map(index => caseBranchFrom(index));
                    branches.push(null);
                    return runUnknownBranches(branches);
                }
                if (startIndex === -1) startIndex = defaultIndex;
                if (startIndex === -1) return null;
                return runFromIndex(startIndex);
            }
            if (statement.type === 'TryStatement') {
                const pendingStart = pendingAbruptStates.length;
                const tryControl = walkStatement(statement.block);
                const tryOutcomes = controlOutcomes(tryControl);
                const innerPending = pendingAbruptStates.splice(pendingStart);
                const throwEntries = [];
                const otherEntries = [];
                for (const entry of innerPending) {
                    const throwOutcomes = entry.outcomes.filter(outcome => outcome === 'throw');
                    const otherOutcomes = entry.outcomes.filter(outcome => outcome !== 'throw');
                    if (throwOutcomes.length > 0) throwEntries.push({outcomes: throwOutcomes, state: entry.state});
                    if (otherOutcomes.length > 0) otherEntries.push({outcomes: otherOutcomes, state: entry.state});
                }
                for (const entry of otherEntries) pendingAbruptStates.push(entry);
                const nonThrowOutcomes = tryOutcomes.filter(outcome => outcome !== 'throw');
                const hasDirectThrow = tryOutcomes.includes('throw');
                const hasThrow = hasDirectThrow || throwEntries.length > 0;
                const abruptOutcomes = [...nonThrowOutcomes];
                let normalCompletion = tryControl === null;
                if (hasThrow) {
                    if (statement.handler) {
                        const throwStates = [];
                        if (hasDirectThrow) throwStates.push(captureHelperState());
                        for (const entry of throwEntries) throwStates.push(entry.state);
                        const normalState = normalCompletion ? captureHelperState() : null;
                        if (throwStates.length > 0) mergeHelperStates(throwStates);
                        const param = statement.handler.param;
                        const catchScope = {kind: 'block', aliases: new Set(), shadows: new Set(), values: new Map()};
                        if (param) {
                            for (const name of collectPatternNames(param)) {
                                if (GLOBAL_OBJECT_NAMES.has(name)) catchScope.shadows.add(name);
                            }
                        }
                        localScopes.push(catchScope);
                        let catchControl = null;
                        try {
                            catchControl = walkStatement(statement.handler.body);
                        } finally {
                            localScopes.pop();
                        }
                        if (catchControl === null) {
                            if (normalCompletion && normalState) {
                                const catchState = captureHelperState();
                                mergeHelperStates([normalState, catchState]);
                            }
                            normalCompletion = true;
                        } else if (normalCompletion && normalState) {
                            recordPendingAbrupt(catchControl, captureHelperState());
                            restoreHelperState(normalState);
                        } else {
                            abruptOutcomes.push(...controlOutcomes(catchControl));
                        }
                    } else if (hasDirectThrow) {
                        abruptOutcomes.push('throw');
                        for (const entry of throwEntries) pendingAbruptStates.push(entry);
                    } else {
                        for (const entry of throwEntries) pendingAbruptStates.push(entry);
                    }
                }
                if (statement.finalizer) {
                    const finalizerStart = pendingAbruptStates.length;
                    const finalizerControl = walkStatement(statement.finalizer);
                    if (finalizerControl) {
                        pendingAbruptStates.splice(pendingStart, finalizerStart - pendingStart);
                        return finalizerControl;
                    }
                }
                if (normalCompletion) return null;
                return combineControlOutcomes(abruptOutcomes);
            }
            if (statement.type === 'LabeledStatement') {
                const labels = [];
                let target = statement;
                while (target && target.type === 'LabeledStatement' && target.body) {
                    if (target.label && target.label.name) labels.push(target.label.name);
                    target = target.body;
                }
                if (target && ['WhileStatement', 'DoWhileStatement', 'ForStatement',
                    'ForInStatement', 'ForOfStatement'].includes(target.type)) {
                    const previousLabels = helperLoopLabels.get(target);
                    helperLoopLabels.set(target, new Set([...(previousLabels || []), ...labels]));
                    try {
                        return walkStatement(target);
                    } finally {
                        if (previousLabels) helperLoopLabels.set(target, previousLabels);
                        else helperLoopLabels.delete(target);
                    }
                }
                const boundaryStart = pendingAbruptStates.length;
                const control = walkStatement(target);
                consumePendingAbrupt(boundaryStart,
                    outcome => labels.some(label => outcome === 'break:' + label));
                if (control === 'break' || control === 'continue') return null;
                if (typeof control === 'string') {
                    for (const label of labels) {
                        if (control === 'break:' + label || control === 'continue:' + label) return null;
                    }
                }
                return control;
            }
            if (statement.type === 'FunctionDeclaration') {
                if (statement.id && statement.id.name) {
                    helperFunctionOverrides.set(statement.id.name, statement);
                }
                return null;
            }
            return null;
        };
        const walkStatement = statement => {
            if (!statement || typeof statement !== 'object') return null;
            if (statement.type === 'WhileStatement' || statement.type === 'DoWhileStatement' ||
                statement.type === 'ForStatement' || statement.type === 'ForInStatement' ||
                statement.type === 'ForOfStatement') {
                return withLoopBoundary(statement, () => walkStatementInner(statement));
            }
            if (statement.type === 'SwitchStatement') {
                return runWithAbruptBoundary(outcome => outcome === 'break',
                    () => walkStatementInner(statement));
            }
            return walkStatementInner(statement);
        };
        walkStatement(node);
    }

    function processStatement(statement, shadowed = new Set()) {
        try {
            if (statement.type === 'ClassDeclaration' && statement.id && statement.id.name &&
                GLOBAL_OBJECT_NAMES.has(statement.id.name)) {
                updateGlobalAliasBinding(statement.id.name, false, 'block');
                return;
            }
            if (statement.type === 'FunctionDeclaration' && statement.id && statement.id.name) {
                const name = statement.id.name;
                if (GLOBAL_OBJECT_NAMES.has(name)) updateGlobalAliasBinding(name, false, 'var');
                if (isTracked(name)) {
                    for (const scope of localScopes) {
                        if (scope.kind === 'function') {
                            if (!scope.blockedTracked) scope.blockedTracked = new Set();
                            scope.blockedTracked.add(name);
                        }
                    }
                }
                for (let index = localFunctionScopes.length - 1; index >= 0; index -= 1) {
                    const frame = localFunctionScopes[index];
                    if (frame.has(name)) {
                        frame.set(name, statement);
                        return;
                    }
                }
                const frame = localFunctionScopes[localFunctionScopes.length - 1];
                if (frame) frame.set(name, statement);
                return;
            }
            if (statement.type === 'VariableDeclaration') {
                for (const declaration of statement.declarations) {
                    const patternNames = collectPatternNames(declaration.id);
                    for (const bindingName of patternNames) {
                        if (!GLOBAL_OBJECT_NAMES.has(bindingName)) continue;
                        if (statement.kind === 'var' && !declaration.init &&
                            declaration.id && declaration.id.type === 'Identifier') {
                            const functionScope = [...localScopes].reverse()
                                .find(scope => scope.kind === 'function');
                            if (!functionScope) continue;
                            const hasBinding = (functionScope.params && functionScope.params.has(bindingName)) ||
                                (functionScope.globalObjectAliases && functionScope.globalObjectAliases.has(bindingName)) ||
                                (functionScope.shadowedGlobalNames && functionScope.shadowedGlobalNames.has(bindingName)) ||
                                (functionScope.shadows && functionScope.shadows.has(bindingName)) ||
                                (functionScope.values && functionScope.values.has(bindingName));
                            if (hasBinding) continue;
                        }
                        const isGlobalInit = declaration.id && declaration.id.type === 'Identifier' &&
                            Boolean(declaration.init) && expressionIsGlobalObject(declaration.init);
                        updateGlobalAliasBinding(
                            bindingName,
                            isGlobalInit,
                            statement.kind === 'var' ? 'var' : 'block'
                        );
                    }
                    if (declaration.init) processIIFE(declaration.init, shadowed);
                    const names = collectPatternNames(declaration.id);
                    if (declaration.id && declaration.id.type === 'Identifier' && declaration.init &&
                        isTracked(declaration.id.name)) {
                        const functionScope = [...localScopes].reverse().find(scope => scope.kind === 'function');
                        if (functionScope && functionScope.pendingTracked &&
                            !(functionScope.blockedTracked && functionScope.blockedTracked.has(declaration.id.name))) {
                            functionScope.pendingTracked.delete(declaration.id.name);
                        }
                    }
                    if (statement.kind === 'var' && localScopes.length > 0) {
                        const funcScope = [...localScopes].reverse().find(scope => scope.kind === 'function');
                        const selfInit = declaration.id.type === 'Identifier' && declaration.init &&
                            (declaration.init.type === 'LogicalExpression' &&
                             declaration.init.left.type === 'Identifier' &&
                             declaration.init.left.name === declaration.id.name);
                        if (funcScope && !selfInit) {
                            if (!funcScope.shadows) funcScope.shadows = new Set();
                            for (const bindingName of names) {
                                if (!isTracked(bindingName)) continue;
                                const tableBinding = bindingName === '_C' || bindingName === '__COMMON_STYLESHEETS__';
                                if (
                                    declaration.id.type !== 'Identifier' ||
                                    !declaration.init ||
                                    (bindingName === '_C' && hasOwn(env, '_C')) ||
                                    (!tableBinding && hasOwn(env, bindingName))
                                ) {
                                    funcScope.shadows.add(bindingName);
                                }
                            }
                        }
                    }
                    if (localScopes.length > 0 && statement.kind !== 'var') {
                        const scope = localScopes[localScopes.length - 1];
                        if (!scope.shadows) scope.shadows = new Set();
                        for (const bindingName of names) {
                            if (isTracked(bindingName)) {
                                scope.shadows.add(bindingName);
                                continue;
                            }
                            scope.shadows.add(bindingName);
                        }
                    }
                    if (localFunctionScopes.length > 0) {
                        let frame = localFunctionScopes[localFunctionScopes.length - 1];
                        if (statement.kind === 'var') {
                            for (let frameIndex = localFunctionScopes.length - 1; frameIndex >= 0; frameIndex -= 1) {
                                if (!localFunctionScopes[frameIndex].__block) { frame = localFunctionScopes[frameIndex]; break; }
                            }
                        }
                        for (const bindingName of names) {
                            if (trackedKind(bindingName) !== 'none') continue;
                            if (declaration.id.type === 'Identifier' && declaration.init && isInlineFunction(declaration.init)) {
                                frame.set(bindingName, declaration.init);
                            } else if (declaration.id.type === 'Identifier' && !declaration.init) {
                                // `var x;` does not overwrite an existing function binding.
                                continue;
                            } else if (declaration.init &&
                                (frame.has(bindingName) || localFunctionScopes.some(other => other !== frame && other.has(bindingName)))) {
                                frame.set(bindingName, null);
                            }
                        }
                    }
                    if (!declaration.init) {
                        for (const bindingName of names) {
                            if (trackedKind(bindingName) === 'none') {
                                if (statement.kind === 'var' && GLOBAL_OBJECT_NAMES.has(bindingName) &&
                                    !localScopes.some(scope => scope.kind === 'function')) continue;
                                declareUninitializedLocal(bindingName, statement.kind === 'var' ? 'var' : 'block');
                            }
                        }
                        continue;
                    }
                    if (declaration.id.type !== 'Identifier') continue;
                    if (shadowed.has(declaration.id.name) && trackedKind(declaration.id.name) === 'none') continue;
                    const name = declaration.id.name;
                    if (
                        declaration.init && tracked.has(name) && hasOwn(env, name) &&
                        trackedKind(name) === 'base' && topLevelBoundNames.has(name) &&
                        localScopes.some(scope => scope.kind === 'function') &&
                        !currentFunctionParameterIsShared(name) &&
                        aliasIdentifiers(declaration.init).includes(name)
                    ) {
                        try {
                            const value = evaluateStylesheetInitializer(
                                declaration.init,
                                name,
                                envWithoutBinding(env, name)
                            );
                            if (Array.isArray(value) || (value && typeof value === 'object')) {
                                markAlias(name, value, statement.kind || 'var');
                                continue;
                            }
                        } catch (error) {
                            // A dynamic shadowed initializer must not touch the outer table.
                        }
                        markLocalShadow(name);
                        continue;
                    }
                    if (trackedKind(name) !== 'base') {
                        const aliases = aliasIdentifiers(declaration.init);
                        if (aliases.some(alias => alias !== name && isTracked(alias) && hasOwn(env, alias))) {
                            try {
                                const value = evaluateStylesheetInitializer(declaration.init, name, env);
                                if (Array.isArray(value) || (value && typeof value === 'object')) {
                                    markAlias(name, value, statement.kind || 'var');
                                }
                            } catch (error) {
                                // A dynamic alias cannot expand the static table safely.
                            }
                            continue;
                        }
                        const valueLocation = statement.kind === 'var' ? 'var' : 'block';
                        try {
                            const value = staticEvaluate(declaration.init, localValueEnv());
                            if (value !== undefined) setLocalValue(name, value, valueLocation);
                            else setUnknownLocal(name, valueLocation);
                        } catch (error) {
                            setUnknownLocal(name, valueLocation);
                        }
                        markLocalShadow(name);
                        continue;
                    }
                    const functionScope = [...localScopes].reverse().find(scope => scope.kind === 'function');
                    if (name !== '_C' && functionScope && functionScope.body &&
                        countIdentifierOccurrences(functionScope.body, name) <= 1) {
                        markLocalShadow(name);
                        continue;
                    }
                    const value = evaluateStylesheetInitializer(declaration.init, name, localValueEnv());
                    mergeTrackedValue(name, value);
                }
            } else if (statement.type === 'ExpressionStatement') {
                processExpression(statement.expression, shadowed);
                processIIFE(statement.expression, shadowed);
                if (statement.expression.type === 'CallExpression') {
                    const call = statement.expression;
                    const callee = call.callee;
                    let frame = localFunctionScopes[localFunctionScopes.length - 1] || null;
                    if (callee && callee.type === 'Identifier') {
                        frame = null;
                        for (let frameIndex = localFunctionScopes.length - 1; frameIndex >= 0; frameIndex -= 1) {
                            const candidate = localFunctionScopes[frameIndex];
                            if (candidate && candidate.has(callee.name)) { frame = candidate; break; }
                        }
                    } else if (callee && callee.type === 'MemberExpression' && callee.object && callee.object.type === 'Identifier') {
                        frame = null;
                        for (let frameIndex = localFunctionScopes.length - 1; frameIndex >= 0; frameIndex -= 1) {
                            const candidate = localFunctionScopes[frameIndex];
                            if (candidate && candidate.has(callee.object.name)) { frame = candidate; break; }
                        }
                    }
                    if (callee && callee.type === 'Identifier' && frame && frame.has(callee.name)) {
                        const resolved = frame.get(callee.name);
                        if (resolved) processFunctionExpression(resolved, shadowed, call.arguments || []);
                    } else if (
                        callee && callee.type === 'MemberExpression' &&
                        callee.object && callee.object.type === 'Identifier' &&
                        callee.property && callee.property.type === 'Identifier' &&
                        (callee.property.name === 'call' || callee.property.name === 'apply') &&
                        frame && frame.has(callee.object.name)
                    ) {
                        const resolved = frame.get(callee.object.name);
                        if (resolved) processFunctionExpression(resolved, shadowed, callArguments(call));
                    }
                }
            } else if (statement.type === 'ReturnStatement') {
                if (statement.argument && isInlineFunction(statement.argument)) {
                    processFunctionExpression(statement.argument, shadowed);
                } else if (statement.argument) {
                    processIIFE(statement.argument, shadowed);
                }
                return true;
            } else if (statement.type === 'ThrowStatement') {
                if (statement.argument) processIIFE(statement.argument, shadowed);
                return true;
            } else if (statement.type === 'IfStatement') {
                const condition = evaluateKnownCondition(statement.test, localValueEnv());
                if (!condition.known) {
                    invalidateLocalAssignments(statement.consequent);
                    if (statement.alternate) invalidateLocalAssignments(statement.alternate);
                    return;
                }
                const selected = condition.value ? statement.consequent : statement.alternate;
                if (selected) return processStatement(selected, shadowed);
            } else if (statement.type === 'SwitchStatement') {
                const cases = statement.cases || [];
                let discriminant;
                try {
                    discriminant = staticEvaluate(statement.discriminant, localValueEnv());
                } catch (error) {
                    invalidateLocalAssignments(statement);
                    return;
                }
                let startIndex = -1;
                let dynamicBeforeMatch = false;
                for (let index = 0; index < cases.length; index += 1) {
                    const test = cases[index].test;
                    if (!test) continue;
                    try {
                        if (staticEvaluate(test, localValueEnv()) === discriminant) {
                            startIndex = index;
                            break;
                        }
                    } catch (error) {
                        dynamicBeforeMatch = true;
                    }
                }
                if (dynamicBeforeMatch) {
                    invalidateLocalAssignments(statement);
                    return;
                }
                if (startIndex === -1) {
                    startIndex = cases.findIndex(item => !item.test);
                }
                if (startIndex === -1) return;
                for (let index = startIndex; index < cases.length; index += 1) {
                    for (const child of cases[index].consequent || []) {
                        if (child.type === 'BreakStatement') return;
                        if (processStatement(child, shadowed)) return true;
                    }
                }
            } else if (statement.type === 'BlockStatement') {
                const nestedShadowed = new Set(shadowed);
                const blockShadows = new Set();
                const blockFunctions = new Map();
                const enclosingFrame = localFunctionScopes[localFunctionScopes.length - 1];
                for (const child of statement.body) {
                    if (child.type === 'FunctionDeclaration' && child.id && child.id.name) {
                        blockFunctions.set(child.id.name, child);
                        if (enclosingFrame) enclosingFrame.set(child.id.name, child);
                        continue;
                    }
                    if (child.type === 'VariableDeclaration' && child.kind === 'var' && enclosingFrame) {
                        for (const declaration of child.declarations || []) {
                            for (const name of collectPatternNames(declaration.id)) {
                                if (!enclosingFrame.has(name)) enclosingFrame.set(name, null);
                            }
                        }
                    }
                    if (child.type !== 'VariableDeclaration' || child.kind === 'var') continue;
                    for (const declaration of child.declarations) {
                        const names = collectPatternNames(declaration.id);
                        for (const name of names) {
                            if (isTracked(name)) {
                                nestedShadowed.add(name);
                                blockShadows.add(name);
                            }
                            if (GLOBAL_OBJECT_NAMES.has(name)) blockShadows.add(name);
                            if (declaration.id.type === 'Identifier' && declaration.init && isInlineFunction(declaration.init)) {
                                blockFunctions.set(name, declaration.init);
                            } else {
                                blockFunctions.set(name, null);
                            }
                        }
                    }
                }
                blockFunctions.__block = true;
                localScopes.push({kind: 'block', aliases: new Set(), shadows: blockShadows, values: new Map()});
                localFunctionScopes.push(blockFunctions);
                try {
                    for (const child of statement.body) {
                        if (processStatement(child, nestedShadowed)) return true;
                    }
                } finally {
                    restoreScopeEnv(localScopes[localScopes.length - 1]);
                    localFunctionScopes.pop();
                    localScopes.pop();
                }
            } else if (
                statement.type === 'ForStatement' || statement.type === 'ForInStatement' ||
                statement.type === 'ForOfStatement' || statement.type === 'WhileStatement' ||
                statement.type === 'DoWhileStatement' || statement.type === 'TryStatement' ||
                statement.type === 'LabeledStatement'
            ) {
                shadowGlobalBindingsInIgnoredStatement(statement);
                invalidateLocalAssignments(statement);
            }
            // Functions, loops, try/catch and unknown control flow are ignored.
        } catch (error) {
            invalidateLocalAssignments(statement);
            // A dynamic statement cannot expand the static interpreter's scope.
        }
    }

    localFunctionScopes.push(rootFunctionScope);
    for (const statement of program.body) {
        if (
            statement.type === 'FunctionDeclaration' && statement.id && statement.id.name
        ) rootFunctionScope.set(statement.id.name, statement);
    }
    for (const statement of program.body) processStatement(statement);
    localFunctionScopes.pop();
    // `_C` is initialized when setCssToHead runs, after the top-level table has
    // been populated. Only its direct declarations are interpreted here.
    for (const binding of setCssBindings) {
        try {
            const value = evaluateStylesheetInitializer(binding.value, binding.name, env);
            if (Array.isArray(value) || (value && typeof value === 'object')) env._C = value;
        } catch (error) {
            // Keep searching direct declarations; never run the function body.
        }
    }

    if (
        !hasOwn(env, '_C') &&
        !hasOwn(env, '__COMMON_STYLESHEETS__') &&
        programDeclaresCommonStylesheets(program, env)
    ) {
        // WeChat 4.x may declare the shared table inside a page module wrapper
        // even when it is empty. Any real references to omitted shared styles
        // are still reported individually as unresolved imports below.
        env.__COMMON_STYLESHEETS__ = {};
    }
    if (hasOwn(env, '__COMMON_STYLESHEETS__')) {
        const common = env.__COMMON_STYLESHEETS__;
        const isPlainTable = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
        if (!hasOwn(env, '_C')) {
            env._C = common;
        } else if (isPlainTable(common) && isPlainTable(env._C) && env._C !== common) {
            for (const key of Object.keys(common)) {
                if (!hasOwn(env._C, key)) env._C[key] = common[key];
            }
        }
    }
    if (!hasOwn(env, '_C') || (!Array.isArray(env._C) && (!env._C || typeof env._C !== 'object'))) {
        throw new Error('No statically recoverable _C stylesheet table was found');
    }
    return env._C;
}

function scanStaticStyleCalls(code, options = {}) {
    const program = options.program || parseScript(code);
    const rootScope = { parent: null, vars: Object.create(null), functions: new Map() };
    for (const key of Object.keys(options.initialEnv || {})) rootScope.vars[key] = options.initialEnv[key];
    const defaultCssFile = options.defaultCssFile || '';
    const resolveCssFile = options.resolveCssFile || (entry => entry);
    const onCall = options.onCall || null;
    const onInvalidEntry = options.onInvalidEntry || null;
    const warnDynamic = Boolean(options.warnDynamic);
    const UNKNOWN = Symbol('unknown-wxss-value');
    const invocationCache = new WeakMap();
    const speculativeInvocationCache = new WeakMap();
    const scanFunctionIds = new WeakMap();
    let nextScanFunctionId = 1;
    const scanFunctionId = fn => {
        if (!fn || typeof fn !== 'object') return 0;
        if (!scanFunctionIds.has(fn)) scanFunctionIds.set(fn, nextScanFunctionId++);
        return scanFunctionIds.get(fn);
    };
    const NON_ITERABLE_NEW_BUILTINS = new Set([
        'Date', 'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError',
        'EvalError', 'URIError', 'Number', 'Boolean', 'Object', 'Function', 'WeakMap', 'WeakSet',
    ]);
    const NON_ITERABLE_CALL_BUILTINS = new Set([
        'Number', 'Boolean', 'BigInt', 'Symbol', 'RegExp', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
    ]);
    const MAX_STATIC_CALL_DEPTH = 128;
    const MAX_SCAN_INVOCATIONS_PER_FUNCTION = 1024;
    const MAX_STATIC_LOOP_ITERATIONS = 4096;
    const MAX_TOTAL_LOOP_ITERATIONS = 10000;
    let totalLoopIterations = 0;
    const consumeLoopIteration = () => {
        if (totalLoopIterations >= MAX_TOTAL_LOOP_ITERATIONS) return false;
        totalLoopIterations += 1;
        return true;
    };
    let activeCallDepth = 0;
    let speculativeCallDepth = 0;
    const labeledLoops = new Map();
    const activeBreakLabels = [];
    const combinedBreakLabels = loopLabels => {
        const labels = new Set(loopLabels || []);
        for (const active of activeBreakLabels) {
            for (const label of active) labels.add(label);
        }
        return labels;
    };
    let markerInvalidated = false;
    const uncertainValueNames = new Set();
    const markBindingCertain = name => {
        if (speculativeCallDepth === 0) uncertainValueNames.delete(name);
    };
    let found = false;
    const tryThrowStack = [];
    const loopContextStack = [];
    const bindingScopeFor = (scope, name) => {
        for (let current = scope; current; current = current.parent) {
            if (Object.prototype.hasOwnProperty.call(current.vars, name) || current.functions.has(name)) {
                return current;
            }
        }
        return null;
    };
    const isImmutableScopeBinding = (scope, name) => {
        for (let current = scope; current; current = current.parent) {
            if (current.immutableBindings && current.immutableBindings.has(name)) return true;
            if (Object.prototype.hasOwnProperty.call(current.vars, name) ||
                current.functions.has(name)) return false;
        }
        return false;
    };
    const isIteratorAugmented = (scope, name) => {
        const owner = bindingScopeFor(scope, name);
        return Boolean(owner && owner.iteratorAugmented && owner.iteratorAugmented.has(name));
    };
    const markIteratorAugmented = (scope, name, kind) => {
        const owner = bindingScopeFor(scope, name);
        if (!owner) return;
        if (!owner.iteratorAugmented) owner.iteratorAugmented = new Set();
        owner.iteratorAugmented.add(name);
        if (!owner.iteratorKinds) owner.iteratorKinds = new Map();
        owner.iteratorKinds.set(name, normalizeIteratorKind(kind));
        if (owner.iteratorMemberValues) owner.iteratorMemberValues.delete(name);
    };
    const clearIteratorAugmented = (scope, name) => {
        const owner = bindingScopeFor(scope, name);
        if (owner && owner.iteratorAugmented) owner.iteratorAugmented.delete(name);
        if (owner && owner.iteratorKinds) owner.iteratorKinds.delete(name);
        if (owner && owner.iteratorMemberValues) owner.iteratorMemberValues.delete(name);
        if (owner && owner.generatorCallInfo) owner.generatorCallInfo.delete(name);
    };
    const setIteratorMemberValueStatus = (scope, name, status) => {
        const owner = bindingScopeFor(scope, name);
        if (!owner) return;
        if (!owner.iteratorMemberValues) owner.iteratorMemberValues = new Map();
        owner.iteratorMemberValues.set(name, status);
    };
    const getIteratorKind = (scope, name) => {
        const owner = bindingScopeFor(scope, name);
        return owner && owner.iteratorKinds ? owner.iteratorKinds.get(name) || null : null;
    };
    const ITERABLE_PROTOTYPE_OWNERS = new Set([
        'Array', 'String', 'Map', 'Set',
        'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
        'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
    ]);
    const INCOMPATIBLE_ITERATOR_PROTOTYPE_OWNERS = new Set([
        'Map', 'Set',
        'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
        'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
    ]);
    const normalizeIteratorKind = kind =>
        kind === 'arrayLike' || kind === 'incompatible' || kind === 'empty' || kind === 'yieldThenThrow'
            ? kind : 'custom';
    const isIteratorPrototypeMemberKey = key =>
        Boolean(key && key.endsWith('.prototype') &&
            ITERABLE_PROTOTYPE_OWNERS.has(key.slice(0, -'.prototype'.length)));
    const knownCallableIteratorMembers = new Set();
    const maybeCallableIteratorPrototypeMembers = new Set();
    const modifiedIteratorPrototypeMembers = new Set();
    const knownIteratorMemberValues = new Map();
    const iteratorMemberObjectName = node => {
        if (!node || node.type !== 'MemberExpression' || !node.computed) return null;
        if (!node.object || node.object.type !== 'Identifier') return null;
        if (!node.property || node.property.type !== 'MemberExpression') return null;
        if (!node.property.object || node.property.object.type !== 'Identifier' ||
            node.property.object.name !== 'Symbol') return null;
        if (!node.property.property || node.property.property.type !== 'Identifier' ||
            node.property.property.name !== 'iterator') return null;
        return node.object.name;
    };
    const iteratorMemberObjectKey = node => {
        if (!node || node.type !== 'MemberExpression' || !node.computed) return null;
        if (!node.property || node.property.type !== 'MemberExpression') return null;
        if (!node.property.object || node.property.object.type !== 'Identifier' ||
            node.property.object.name !== 'Symbol') return null;
        if (!node.property.property || node.property.property.type !== 'Identifier' ||
            node.property.property.name !== 'iterator') return null;
        if (node.object && node.object.type === 'Identifier') return node.object.name;
        if (node.object && node.object.type === 'MemberExpression' && !node.object.computed &&
            node.object.object && node.object.object.type === 'Identifier' &&
            node.object.property && node.object.property.type === 'Identifier') {
            return node.object.object.name + '.' + node.object.property.name;
        }
        return null;
    };
    const sameIteratorMember = (left, right) => {
        const leftName = iteratorMemberObjectName(left);
        if (leftName) return leftName === iteratorMemberObjectName(right);
        const leftKey = iteratorMemberObjectKey(left);
        return Boolean(leftKey && leftKey === iteratorMemberObjectKey(right));
    };
    const callableIteratorMarker = function() {};
    const makeIteratorStatus = (known, truthy, nullish, callable, native, value) =>
        ({known, truthy, nullish, callable, native, valueKnown: value !== undefined, value});
    const knownCallableIteratorStatus = () =>
        makeIteratorStatus(true, true, false, true, false, undefined);
    const nativeIteratorStatus = () =>
        makeIteratorStatus(true, true, false, true, true, undefined);
    const unknownIteratorStatus = () =>
        makeIteratorStatus(false, false, false, false, false, undefined);
    const iteratorValueDescriptor = (expression, scope) => {
        if (!expression) return null;
        try {
            const evaluated = tryEvaluate(expression, scope);
            if (!evaluated.known) return null;
            const value = evaluated.value;
            const nullish = value === null || value === undefined;
            return {value, truthy: Boolean(value), nullish};
        } catch (error) {
            return null;
        }
    };
    const iteratorKeyStatus = key => {
        if (!key) return null;
        if (knownCallableIteratorMembers.has(key)) return knownCallableIteratorStatus();
        if (maybeCallableIteratorPrototypeMembers.has(key)) return unknownIteratorStatus();
        if (knownIteratorMemberValues.has(key)) {
            const descriptor = knownIteratorMemberValues.get(key);
            return makeIteratorStatus(true, descriptor.truthy, descriptor.nullish, false, false, descriptor.value);
        }
        if (isIteratorPrototypeMemberKey(key) && !modifiedIteratorPrototypeMembers.has(key)) {
            return nativeIteratorStatus();
        }
        if (modifiedIteratorPrototypeMembers.has(key)) return unknownIteratorStatus();
        return null;
    };
    const iteratorNameStatus = (scope, name) => {
        if (isIteratorAugmented(scope, name)) return knownCallableIteratorStatus();
        const owner = bindingScopeFor(scope, name);
        const stored = owner && owner.iteratorMemberValues ? owner.iteratorMemberValues.get(name) : null;
        if (stored) {
            if (stored.unknown) return unknownIteratorStatus();
            return makeIteratorStatus(true, stored.truthy, stored.nullish, false, false, stored.value);
        }
        return makeIteratorStatus(true, false, true, false, false, undefined);
    };
    const iteratorOperandFromStatus = status => {
        if (!status) return {known: false};
        if (!status.known) return {known: false};
        if (status.callable || status.native) return {known: true, value: callableIteratorMarker};
        if (status.valueKnown) return {known: true, value: status.value};
        if (status.nullish) return {known: true, value: undefined};
        return {known: true, value: callableIteratorMarker};
    };
    const iteratorOperandValue = (expression, scope) => {
        const iteratorName = iteratorMemberObjectName(expression);
        if (iteratorName) return iteratorOperandFromStatus(iteratorNameStatus(scope, iteratorName));
        const iteratorKey = iteratorMemberObjectKey(expression);
        if (iteratorKey) {
            const status = iteratorKeyStatus(iteratorKey);
            if (status) return iteratorOperandFromStatus(status);
        }
        if (expression && expression.type === 'Identifier' && expression.name === 'undefined') {
            return {known: true, value: undefined};
        }
        if (expression && expression.type === 'UnaryExpression' && expression.operator === 'void') {
            return {known: true, value: undefined};
        }
        return tryEvaluate(expression, scope);
    };
    const iteratorTestResult = (expression, scope) => {
        if (!expression) return false;
        const evaluated = tryEvaluate(expression, scope);
        if (evaluated.known) return Boolean(evaluated.value);
        if (expression.type === 'UnaryExpression' && expression.operator === '!') {
            const inner = iteratorTestResult(expression.argument, scope);
            return inner === null ? null : !inner;
        }
        if (expression.type === 'LogicalExpression') {
            if (expression.operator === '&&') {
                const left = iteratorTestResult(expression.left, scope);
                if (left === false) return false;
                const right = iteratorTestResult(expression.right, scope);
                if (right === false) return false;
                if (left === true) return right;
                return null;
            }
            if (expression.operator === '||') {
                const left = iteratorTestResult(expression.left, scope);
                if (left === true) return true;
                const right = iteratorTestResult(expression.right, scope);
                if (right === true) return true;
                if (left === false) return right;
                return null;
            }
        }
        if (['===', '!==', '==', '!='].includes(expression.operator) &&
            expression.type === 'BinaryExpression') {
            const left = iteratorOperandValue(expression.left, scope);
            const right = iteratorOperandValue(expression.right, scope);
            if (left.known && right.known) {
                switch (expression.operator) {
                    case '===': return left.value === right.value;
                    case '!==': return left.value !== right.value;
                    case '==': return left.value == right.value;
                    case '!=': return left.value != right.value;
                    default: break;
                }
            }
            return null;
        }
        if (expression.type === 'ConditionalExpression') {
            const test = iteratorTestResult(expression.test, scope);
            if (test === true) return iteratorTestResult(expression.consequent, scope);
            if (test === false) return iteratorTestResult(expression.alternate, scope);
            return null;
        }
        return null;
    };
    const iteratorExpressionStatus = (expression, scope) => {
        if (!expression) return {known: false, truthy: false, nullish: false};
        const iteratorName = iteratorMemberObjectName(expression);
        if (iteratorName) {
            const status = iteratorNameStatus(scope, iteratorName);
            return {known: status.known, truthy: status.truthy, nullish: status.nullish};
        }
        const key = iteratorMemberObjectKey(expression);
        if (key) {
            const status = iteratorKeyStatus(key);
            if (status) return {known: status.known, truthy: status.truthy, nullish: status.nullish};
        }
        const evaluated = tryEvaluate(expression, scope);
        if (evaluated.known) {
            const value = evaluated.value;
            return {known: true, truthy: Boolean(value), nullish: value === null || value === undefined};
        }
        if (expression.type === 'LogicalExpression') {
            const left = iteratorExpressionStatus(expression.left, scope);
            if (left.known) {
                if (expression.operator === '&&') {
                    return left.truthy ? iteratorExpressionStatus(expression.right, scope) : left;
                }
                if (expression.operator === '||') {
                    return left.truthy ? left : iteratorExpressionStatus(expression.right, scope);
                }
                if (expression.operator === '??') {
                    return left.nullish ? iteratorExpressionStatus(expression.right, scope) : left;
                }
            }
        }
        if (expression.type === 'ConditionalExpression') {
            const test = iteratorTestResult(expression.test, scope);
            if (test === true) return iteratorExpressionStatus(expression.consequent, scope);
            if (test === false) return iteratorExpressionStatus(expression.alternate, scope);
        }
        return {known: false, truthy: false, nullish: false};
    };
    const iteratorMemberSourceOwner = expression => {
        if (!expression || expression.type !== 'MemberExpression' || !expression.computed) return null;
        const property = expression.property;
        if (!property || property.type !== 'MemberExpression' || property.computed) return null;
        if (!property.object || property.object.type !== 'Identifier' || property.object.name !== 'Symbol') return null;
        if (!property.property || property.property.type !== 'Identifier' || property.property.name !== 'iterator') return null;
        const object = expression.object;
        if (!object) return null;
        if (object.type === 'MemberExpression' && !object.computed && object.object &&
            object.object.type === 'Identifier' && object.property &&
            object.property.type === 'Identifier' && object.property.name === 'prototype') {
            return object.object.name;
        }
        if (object.type === 'NewExpression' && object.callee && object.callee.type === 'Identifier') {
            return object.callee.name;
        }
        return null;
    };
    const isArrayLikeIteratorMember = (expression, scope) => {
        if (!expression || expression.type !== 'MemberExpression' || !expression.computed) return false;
        const object = expression.object;
        if (!object) return false;
        if (object.type === 'ArrayExpression') {
            return !modifiedIteratorPrototypeMembers.has('Array.prototype');
        }
        const owner = iteratorMemberSourceOwner(expression);
        if (owner && owner === 'Array') return !modifiedIteratorPrototypeMembers.has('Array.prototype');
        if (scope) {
            try {
                const evaluated = tryEvaluate(object, scope);
                if (evaluated.known && Array.isArray(evaluated.value) &&
                    !modifiedIteratorPrototypeMembers.has('Array.prototype')) return true;
            } catch (error) {
                // Dynamic object sources fall back to custom iterator behavior.
            }
        }
        return false;
    };
    const isIncompatibleIteratorMember = expression => {
        const owner = iteratorMemberSourceOwner(expression);
        return Boolean(owner && INCOMPATIBLE_ITERATOR_PROTOTYPE_OWNERS.has(owner) &&
            !modifiedIteratorPrototypeMembers.has(owner + '.prototype'));
    };
    const functionVarShadowsUndefined = fn => {
        if (!fn) return false;
        if (fn.id && fn.id.name === 'undefined') return true;
        for (const param of fn.params || []) {
            if (collectPatternNames(param).includes('undefined')) return true;
        }
        const declarationBindsUndefined = declaration => Boolean(declaration && declaration.id &&
            collectPatternNames(declaration.id).includes('undefined'));
        const visit = node => {
            if (!node || typeof node !== 'object') return false;
            if (Array.isArray(node)) return node.some(visit);
            if (node.type === 'FunctionDeclaration') {
                return Boolean(node.id && node.id.name === 'undefined');
            }
            if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') return false;
            if (node.type === 'VariableDeclaration') {
                if (node.kind === 'var' && (node.declarations || []).some(declarationBindsUndefined)) return true;
                return false;
            }
            for (const key of Object.keys(node)) {
                if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
                if (visit(node[key])) return true;
            }
            return false;
        };
        return visit(fn.body);
    };
    const functionTopLevelLexicalUndefined = fn => {
        if (!fn || !fn.body || fn.body.type !== 'BlockStatement') return false;
        for (const statement of fn.body.body || []) {
            if (!statement) continue;
            if (statement.type === 'VariableDeclaration' && statement.kind !== 'var' &&
                (statement.declarations || []).some(declaration => declaration && declaration.id &&
                    collectPatternNames(declaration.id).includes('undefined'))) return true;
            if (statement.type === 'ClassDeclaration' && statement.id &&
                statement.id.name === 'undefined') return true;
        }
        return false;
    };
    const collectHoistedNames = fn => {
        const varNames = new Set();
        const functionNames = new Set();
        const visit = (node, nested) => {
            if (!node || typeof node !== 'object') return;
            if (Array.isArray(node)) {
                for (const item of node) visit(item, nested);
                return;
            }
            if (node.type === 'FunctionDeclaration') {
                if (node.id && node.id.type === 'Identifier') {
                    if (nested) varNames.add(node.id.name);
                    else functionNames.add(node.id.name);
                }
                return;
            }
            if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' ||
                node.type === 'ClassDeclaration' || node.type === 'ClassExpression') return;
            if (node.type === 'VariableDeclaration' && node.kind === 'var') {
                for (const declaration of node.declarations || []) {
                    if (!declaration || !declaration.id) continue;
                    for (const name of collectPatternNames(declaration.id, [])) varNames.add(name);
                }
            }
            for (const key of Object.keys(node)) {
                if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' ||
                    key === 'type' || key === 'id' || key === 'params') continue;
                visit(node[key], true);
            }
        };
        if (fn && fn.body) {
            if (fn.body.type === 'BlockStatement') {
                for (const statement of fn.body.body || []) visit(statement, false);
            } else {
                visit(fn.body, false);
            }
        }
        return {varNames, functionNames};
    };
    const functionBodyHasUseStrict = fn => {
        const body = fn && fn.body;
        if (!body) return false;
        if (Array.isArray(body.directives) && body.directives.some(directive =>
            directive && directive.value && directive.value.value === 'use strict')) {
            return true;
        }
        if (body.type !== 'BlockStatement') return false;
        for (const statement of body.body || []) {
            if (!statement || statement.directive === undefined) return false;
            if (statement.directive === 'use strict') return true;
        }
        return false;
    };
    const functionValueWithName = name => {
        const fn = function(){};
        try {
            Object.defineProperty(fn, 'name', {value: name, configurable: true});
        } catch (error) {
            // Name metadata is best-effort for static analysis.
        }
        return fn;
    };
    const functionContext = (fn, inherited) => {
        const lexical = functionTopLevelLexicalUndefined(fn);
        const parameterNames = new Set();
        const localValues = new Map();
        for (const param of fn.params || []) {
            for (const name of collectPatternNames(param, [])) parameterNames.add(name);
            if (param && param.type === 'Identifier') {
                localValues.set(param.name, makeConstantInfo(true, undefined, false, true));
            } else if (param && param.type === 'RestElement' && param.argument &&
                param.argument.type === 'Identifier') {
                localValues.set(param.argument.name, makeConstantInfo(true, [], true, false));
            }
        }
        const hoisted = collectHoistedNames(fn);
        for (const name of hoisted.varNames) {
            if (!localValues.has(name)) localValues.set(name, infoFromConstantValue(undefined));
        }
        for (const name of hoisted.functionNames) {
            localValues.set(name, makeConstantInfo(true, function(){}, true, false));
        }
        const hoistedNames = new Set([...hoisted.varNames, ...hoisted.functionNames]);
        const localBindingNames = new Set([...parameterNames, ...hoistedNames]);
        return {
            strict: Boolean((inherited && inherited.strict) || functionBodyHasUseStrict(fn)),
            immutableNames: new Set(inherited && inherited.immutableNames
                ? inherited.immutableNames : []),
            undefinedShadowed: Boolean((inherited && inherited.undefinedShadowed) ||
                functionVarShadowsUndefined(fn)),
            undefinedLexical: lexical,
            undefinedLexicalInitialized: false,
            parameterNames,
            hoistedNames,
            localBindingNames,
            localValues,
        };
    };
    const isImmutableBinding = (context, name) => Boolean(context &&
        context.immutableNames && context.immutableNames.has(name));
    const isDefinitelyNullishExpression = (expression, context = {}) => {
        if (!expression) return false;
        if (expression.type === 'Identifier') {
            if (context.localValues && context.localValues.has(expression.name)) {
                return Boolean(context.localValues.get(expression.name).nullish);
            }
            if (expression.name !== 'undefined') return false;
            if (context.undefinedShadowed) return false;
            if (context.undefinedLexical) return false;
            return true;
        }
        return (expression.type === 'Literal' &&
            (expression.value === null || expression.value === undefined)) ||
            (expression.type === 'UnaryExpression' && expression.operator === 'void');
    };
    const expressionCertainlyThrows = (expression, context = {}) => {
        if (!expression || typeof expression !== 'object') return false;
        if (Array.isArray(expression)) return expression.some(item => expressionCertainlyThrows(item, context));
        if (expression.type === 'Identifier' && expression.name === 'undefined' &&
            context.undefinedLexical && !context.undefinedLexicalInitialized) return true;
        switch (expression.type) {
            case 'MemberExpression':
                return isDefinitelyNullishExpression(expression.object, context) ||
                    expressionCertainlyThrows(expression.object, context) ||
                    (expression.computed && expressionCertainlyThrows(expression.property, context));
            case 'CallExpression':
            case 'NewExpression':
                return expressionCertainlyThrows(expression.callee, context) ||
                    (expression.arguments || []).some(argument => expressionCertainlyThrows(argument, context));
            case 'ObjectExpression':
                return (expression.properties || []).some(property => {
                    if (!property) return false;
                    if (['SpreadElement', 'SpreadProperty', 'ExperimentalSpreadProperty'].includes(property.type)) {
                        return expressionCertainlyThrows(property.argument || property.value, context);
                    }
                    return (property.computed && expressionCertainlyThrows(property.key, context)) ||
                        expressionCertainlyThrows(property.value, context);
                });
            case 'ArrayExpression':
                return (expression.elements || []).some(element => expressionCertainlyThrows(element, context));
            case 'TemplateLiteral':
                return (expression.expressions || []).some(item => expressionCertainlyThrows(item, context));
            case 'TaggedTemplateExpression':
                return expressionCertainlyThrows(expression.tag, context) ||
                    Boolean(expression.quasi && expression.quasi.type === 'TemplateLiteral' &&
                        (expression.quasi.expressions || []).some(item =>
                            expressionCertainlyThrows(item, context)));
            case 'UnaryExpression':
            case 'UpdateExpression':
            case 'SpreadElement':
            case 'YieldExpression':
                return expressionCertainlyThrows(expression.argument, context);
            case 'BinaryExpression': {
                if (expressionCertainlyThrows(expression.left, context) ||
                    expressionCertainlyThrows(expression.right, context)) return true;
                if (expression.operator === 'in' || expression.operator === 'instanceof') {
                    if (isDefinitelyNullishExpression(expression.right, context)) return true;
                    const right = expression.right;
                    if (right && right.type === 'Literal') {
                        const value = right.value;
                        if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
                            return true;
                        }
                        if (expression.operator === 'instanceof' &&
                            typeof value[Symbol.hasInstance] !== 'function') return true;
                    }
                }
                return false;
            }
            case 'AssignmentExpression':
                return expressionCertainlyThrows(expression.left, context) ||
                    expressionCertainlyThrows(expression.right, context);
            case 'LogicalExpression':
                return expressionCertainlyThrows(expression.left, context);
            case 'ConditionalExpression':
                return expressionCertainlyThrows(expression.test, context);
            case 'SequenceExpression':
                return (expression.expressions || []).some(item => expressionCertainlyThrows(item, context));
            default:
                return false;
        }
    };
    const expressionContainsYield = node => {
        if (!node || typeof node !== 'object') return false;
        if (Array.isArray(node)) return node.some(expressionContainsYield);
        if (node.type === 'YieldExpression') return true;
        if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' ||
            node.type === 'ArrowFunctionExpression') return false;
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
            if (expressionContainsYield(node[key])) return true;
        }
        return false;
    };
    const makeConstantInfo = (valueKnown, value, truthiness, nullish) => ({
        valueKnown, value, truthiness, nullish,
    });
    const infoFromConstantValue = value => makeConstantInfo(true, value, Boolean(value),
        value === null || value === undefined);
    const normalizeConstantPropertyKey = info => {
        if (!info || !info.valueKnown) return null;
        const value = info.value;
        if (typeof value === 'symbol' || typeof value === 'string') return value;
        if (value === null) return 'null';
        if (value === undefined) return 'undefined';
        if (['number', 'boolean', 'bigint'].includes(typeof value)) return String(value);
        return null;
    };
    const invalidateObjectLocals = (context, objectValue, fallbackName) => {
        if (!context.localValues) return;
        for (const [name, info] of Array.from(context.localValues.entries())) {
            if (info && info.valueKnown && info.value === objectValue &&
                (objectValue !== null && (typeof objectValue === 'object' ||
                    typeof objectValue === 'function'))) {
                context.localValues.delete(name);
            }
        }
    };
    const normalizeMemberReference = ref => {
        if (!ref || !ref.objectInfo || !ref.objectInfo.valueKnown) return null;
        const objectValue = ref.objectInfo.value;
        const keyInfo = ref.keyInfo;
        let key = null;
        let keyKnown = false;
        if (keyInfo && keyInfo.valueKnown && keyInfo.value !== null &&
            ['string', 'number', 'symbol'].includes(typeof keyInfo.value)) {
            key = keyInfo.value;
            keyKnown = true;
        }
        if (objectValue === null || objectValue === undefined ||
            (typeof objectValue !== 'object' && typeof objectValue !== 'function')) {
            return {
                kind: 'immutable',
                objectInfo: ref.objectInfo,
                objectValue,
                key,
                keyKnown,
            };
        }
        if (!keyKnown) {
            return {kind: 'unknownKey', baseName: ref.baseName, objectInfo: ref.objectInfo, objectValue};
        }
        return {
            kind: 'target',
            baseName: ref.baseName,
            objectInfo: ref.objectInfo,
            objectValue,
            key,
        };
    };
    const mutateMemberReference = (ref, valueInfo, context) => {
        const target = normalizeMemberReference(ref);
        if (!target || target.kind === 'immutable') return;
        if (target.kind === 'unknownKey') {
            invalidateObjectLocals(context, target.objectValue, target.baseName);
            return;
        }
        if (!valueInfo || !valueInfo.valueKnown) {
            invalidateObjectLocals(context, target.objectValue, target.baseName);
            return;
        }
        try {
            target.objectValue[target.key] = valueInfo.value;
        } catch (error) {
            invalidateObjectLocals(context, target.objectValue, target.baseName);
        }
    };
    const deleteMemberReference = (ref, context) => {
        const target = normalizeMemberReference(ref);
        if (!target || target.kind === 'immutable') return;
        if (target.kind === 'unknownKey') {
            invalidateObjectLocals(context, target.objectValue, target.baseName);
            return;
        }
        try {
            delete target.objectValue[target.key];
        } catch (error) {
            invalidateObjectLocals(context, target.objectValue, target.baseName);
        }
    };
    const memberDeleteResult = ref => {
        const target = normalizeMemberReference(ref);
        if (!target) return null;
        if (target.kind === 'immutable') {
            if (typeof target.objectValue === 'string') {
                if (!target.keyKnown) return null;
                const descriptor = Object.getOwnPropertyDescriptor(
                    Object(target.objectValue), target.key);
                if (descriptor) {
                    return infoFromConstantValue(Boolean(descriptor.configurable));
                }
            }
            return infoFromConstantValue(true);
        }
        if (target.kind === 'unknownKey') return null;
        const descriptor = Object.getOwnPropertyDescriptor(target.objectValue, target.key);
        if (descriptor) return infoFromConstantValue(Boolean(descriptor.configurable));
        return infoFromConstantValue(true);
    };
    const applyMemberCallMutation = (ref, argumentInfos, context) => {
        const target = normalizeMemberReference(ref);
        if (!target) return null;
        if (target.kind === 'unknownKey') {
            invalidateObjectLocals(context, target.objectValue, target.baseName);
            return null;
        }
        if (target.kind !== 'target') return null;
        const objectValue = target.objectValue;
        const key = target.key;
        if (typeof key !== 'string') return null;
        const args = argumentInfos.map(info => info && info.valueKnown ? info.value : undefined);
        const argsKnown = argumentInfos.every(info => info && info.valueKnown);
        if (Array.isArray(objectValue)) {
            if (key === 'push' || key === 'unshift') {
                if (!argsKnown) {
                    invalidateObjectLocals(context, objectValue, target.baseName);
                    return null;
                }
                try {
                    const length = objectValue[key](...args);
                    return infoFromConstantValue(length);
                } catch (error) {
                    invalidateObjectLocals(context, objectValue, target.baseName);
                    return null;
                }
            }
            if (key === 'pop' || key === 'shift') {
                try {
                    return infoFromConstantValue(objectValue[key]());
                } catch (error) {
                    invalidateObjectLocals(context, objectValue, target.baseName);
                    return null;
                }
            }
            if (['splice', 'fill', 'copyWithin'].includes(key)) {
                if (!argsKnown) {
                    invalidateObjectLocals(context, objectValue, target.baseName);
                    return null;
                }
                try {
                    const result = objectValue[key](...args);
                    if (key === 'splice') return infoFromConstantValue(result);
                    return target.objectInfo;
                } catch (error) {
                    invalidateObjectLocals(context, objectValue, target.baseName);
                    return null;
                }
            }
            if (key === 'reverse' || (key === 'sort' && argumentInfos.length === 0)) {
                try {
                    objectValue[key]();
                    return target.objectInfo;
                } catch (error) {
                    invalidateObjectLocals(context, objectValue, target.baseName);
                    return null;
                }
            }
            if (['concat', 'slice', 'map', 'filter', 'reduce', 'reduceRight', 'forEach',
                'find', 'findIndex', 'findLast', 'findLastIndex', 'includes', 'indexOf',
                'lastIndexOf', 'join', 'toString', 'at', 'every', 'some', 'flat',
                'flatMap', 'keys', 'values', 'entries', 'toSorted', 'toSpliced', 'with'].includes(key)) {
                return null;
            }
        }
        invalidateObjectLocals(context, objectValue, target.baseName);
        return null;
    };
    const processPattern = (pattern, initInfo, context, state, options = {}) => {
        if (!pattern || !context || !state) return;
        if (pattern.type === 'Identifier') {
            if (options.assignment && pattern.name === 'undefined' &&
                context.undefinedLexical && !context.undefinedLexicalInitialized) {
                state.throws = true;
                return;
            }
            if (isImmutableBinding(context, pattern.name)) {
                if (options.assignment && context.strict) state.throws = true;
                return;
            }
            if (initInfo) context.localValues.set(pattern.name, initInfo);
            else context.localValues.delete(pattern.name);
            if (pattern.name === 'undefined' && context.undefinedLexical) {
                context.undefinedLexicalInitialized = true;
            }
            return;
        }
        if (pattern.type === 'MemberExpression') {
            if (!options.assignment) return;
            scanGeneratorExpression(pattern, context, state);
            if (state.throws) return;
            mutateMemberReference(state.lastMemberReference, initInfo, context);
            return;
        }
        if (pattern.type === 'AssignmentPattern') {
            let info = initInfo;
            const assignmentMember = options.assignment && pattern.left &&
                pattern.left.type === 'MemberExpression';
            let memberReference = null;
            if (assignmentMember) {
                scanGeneratorExpression(pattern.left, context, state);
                if (state.throws) return;
                memberReference = state.lastMemberReference;
            }
            if (info && info.valueKnown && info.value === undefined) {
                const fallback = scanGeneratorExpression(pattern.right, context, state);
                if (state.throws) return;
                info = fallback || null;
            }
            if (assignmentMember) {
                mutateMemberReference(memberReference, info, context);
                return;
            }
            processPattern(pattern.left, info, context, state, options);
            return;
        }
        if (pattern.type === 'ObjectPattern') {
            if (initInfo && initInfo.valueKnown && initInfo.nullish) {
                state.throws = true;
                return;
            }
            const explicitKeys = new Set();
            let explicitKeysComplete = true;
            for (const property of pattern.properties || []) {
                if (!property) continue;
                if (property.type === 'RestElement') {
                    let restInfo = null;
                    if (explicitKeysComplete && initInfo && initInfo.valueKnown &&
                        initInfo.value !== null && initInfo.value !== undefined) {
                        const source = Object(initInfo.value);
                        const rest = {};
                        for (const key of Object.keys(source)) {
                            if (!explicitKeys.has(key)) rest[key] = source[key];
                        }
                        restInfo = infoFromConstantValue(rest);
                    }
                    processPattern(property.argument, restInfo, context, state, options);
                    if (state.throws) return;
                    continue;
                }
                let key = null;
                if (property.computed) {
                    const keyInfo = scanGeneratorExpression(property.key, context, state);
                    if (state.throws) return;
                    key = normalizeConstantPropertyKey(keyInfo);
                    if (key === null) explicitKeysComplete = false;
                    else explicitKeys.add(key);
                } else if (property.key) {
                    if (property.key.type === 'Identifier') key = property.key.name;
                    else if (property.key.type === 'Literal') key = String(property.key.value);
                    if (key === null) explicitKeysComplete = false;
                    else explicitKeys.add(key);
                } else {
                    explicitKeysComplete = false;
                }
                let valueInfo = null;
                if (initInfo && initInfo.valueKnown) {
                    const source = initInfo.value;
                    if (source !== null && source !== undefined) {
                        const boxed = Object(source);
                        if (key !== null) {
                            valueInfo = key in boxed
                                ? infoFromConstantValue(boxed[key])
                                : infoFromConstantValue(undefined);
                        }
                    }
                }
                processPattern(property.value, valueInfo, context, state, options);
                if (state.throws) return;
            }
            return;
        }
        if (pattern.type === 'ArrayPattern') {
            let sequence = null;
            if (initInfo && initInfo.valueKnown) {
                const source = initInfo.value;
                if (source === null || source === undefined) {
                    state.throws = true;
                    return;
                }
                if (typeof source === 'string' || Array.isArray(source)) {
                    sequence = Array.from(source);
                } else if (['object', 'function', 'number', 'boolean', 'symbol', 'bigint']
                    .includes(typeof source)) {
                    state.throws = true;
                    return;
                }
            }
            for (let index = 0; index < (pattern.elements || []).length; index += 1) {
                const element = pattern.elements[index];
                if (!element) continue;
                if (element.type === 'RestElement') {
                    const restInfo = sequence
                        ? infoFromConstantValue(sequence.slice(index)) : null;
                    processPattern(element.argument, restInfo, context, state, options);
                    if (state.throws) return;
                    continue;
                }
                const valueInfo = sequence ? infoFromConstantValue(sequence[index]) : null;
                processPattern(element, valueInfo, context, state, options);
                if (state.throws) return;
            }
            return;
        }
        for (const name of collectPatternNames(pattern)) {
            if (isImmutableBinding(context, name)) {
                if (options.assignment && context.strict) state.throws = true;
            } else {
                context.localValues.delete(name);
            }
        }
    };
    const constantLocalInfo = (expression, context = {}) => {
        if (!expression) return null;
        if (expression.type === 'SpreadElement') {
            return constantLocalInfo(expression.argument, context);
        }
        if (expression.type === 'Literal') {
            const value = expression.value;
            return makeConstantInfo(true, value, Boolean(value), value === null || value === undefined);
        }
        if (expression.type === 'ArrayExpression') {
            const elements = expression.elements || [];
            let known = true;
            const values = [];
            for (const element of elements) {
                if (!element || element.type === 'SpreadElement') {
                    known = false;
                    break;
                }
                const info = constantLocalInfo(element, context);
                if (!info || !info.valueKnown) {
                    known = false;
                    break;
                }
                values.push(info.value);
            }
            if (known) return makeConstantInfo(true, values, true, false);
            return makeConstantInfo(false, undefined, true, false);
        }
        if (expression.type === 'ObjectExpression') {
            let known = true;
            const value = {};
            for (const property of expression.properties || []) {
                if (!property || property.computed ||
                    !['ObjectProperty', 'Property'].includes(property.type)) {
                    known = false;
                    break;
                }
                const key = property.key && property.key.type === 'Identifier'
                    ? property.key.name
                    : (property.key && property.key.type === 'Literal' &&
                        property.key.value !== undefined
                        ? String(property.key.value) : null);
                if (key === null) {
                    known = false;
                    break;
                }
                const info = constantLocalInfo(property.value, context);
                if (!info || !info.valueKnown) {
                    known = false;
                    break;
                }
                value[key] = info.value;
            }
            if (known) return makeConstantInfo(true, value, true, false);
            return makeConstantInfo(false, undefined, true, false);
        }
        if (['FunctionExpression', 'ArrowFunctionExpression', 'ClassExpression'].includes(expression.type)) {
            const info = makeConstantInfo(false, undefined, true, false);
            if (expression.type !== 'ClassExpression') {
                info.fn = expression;
                attachExpressionClosure(info, context);
            }
            return info;
        }
        if (expression.type === 'UnaryExpression' && expression.operator === 'void') {
            return makeConstantInfo(true, undefined, false, true);
        }
        if (expression.type === 'UnaryExpression' && expression.operator === 'typeof') {
            return makeConstantInfo(false, undefined, true, false);
        }
        if (expression.type === 'UnaryExpression' && expression.operator === '!' &&
            expression.argument) {
            const inner = constantTruthiness(expression.argument, context);
            return inner === null ? null : makeConstantInfo(true, !inner, !inner, false);
        }
        if (expression.type === 'UnaryExpression' &&
            ['+', '-', '~'].includes(expression.operator) && expression.argument) {
            const inner = constantLocalInfo(expression.argument, context);
            if (inner && inner.valueKnown) {
                let value;
                try {
                    value = expression.operator === '+' ? +inner.value
                        : (expression.operator === '-' ? -inner.value : ~inner.value);
                } catch (error) {
                    return null;
                }
                return makeConstantInfo(true, value, Boolean(value),
                    value === null || value === undefined);
            }
            return null;
        }
        if (expression.type === 'SequenceExpression' && (expression.expressions || []).length > 0) {
            const list = expression.expressions;
            return constantLocalInfo(list[list.length - 1], context);
        }
        if (expression.type === 'Identifier') {
            if (context.localValues && context.localValues.has(expression.name)) {
                return context.localValues.get(expression.name);
            }
            if (expression.name === 'undefined' && !context.undefinedShadowed &&
                !context.undefinedLexical) {
                return makeConstantInfo(true, undefined, false, true);
            }
            return null;
        }
        if (expression.type === 'MemberExpression' && expression.object) {
            const objectInfo = constantLocalInfo(expression.object, context);
            if (!objectInfo || !objectInfo.valueKnown || objectInfo.nullish) return null;
            let keyInfo;
            if (expression.computed) {
                keyInfo = constantLocalInfo(expression.property, context);
            } else if (expression.property && expression.property.type === 'Identifier') {
                keyInfo = makeConstantInfo(true, expression.property.name, true, false);
            }
            if (!keyInfo || !keyInfo.valueKnown) return null;
            const objectValue = objectInfo.value;
            const key = keyInfo.value;
            if (objectValue === null || objectValue === undefined ||
                (typeof key !== 'string' && typeof key !== 'number' && typeof key !== 'symbol')) {
                return null;
            }
            const boxed = Object(objectValue);
            if (!(key in boxed)) return infoFromConstantValue(undefined);
            const value = boxed[key];
            return makeConstantInfo(true, value, Boolean(value),
                value === null || value === undefined);
        }
        if (expression.type === 'TemplateLiteral' && (expression.expressions || []).length === 0) {
            const quasi = expression.quasis && expression.quasis[0];
            const value = quasi && quasi.value !== undefined
                ? (quasi.value.cooked !== undefined ? quasi.value.cooked : quasi.value.raw) : '';
            return makeConstantInfo(true, value, Boolean(value), false);
        }
        if (expression.type === 'BinaryExpression') {
            const left = constantLocalInfo(expression.left, context);
            const right = constantLocalInfo(expression.right, context);
            if (left && right && left.valueKnown && right.valueKnown &&
                !['in', 'instanceof'].includes(expression.operator)) {
                let value;
                try {
                    switch (expression.operator) {
                        case '===': value = left.value === right.value; break;
                        case '!==': value = left.value !== right.value; break;
                        case '==': value = left.value == right.value; break;
                        case '!=': value = left.value != right.value; break;
                        case '<': value = left.value < right.value; break;
                        case '<=': value = left.value <= right.value; break;
                        case '>': value = left.value > right.value; break;
                        case '>=': value = left.value >= right.value; break;
                        case '+': value = left.value + right.value; break;
                        case '-': value = left.value - right.value; break;
                        case '*': value = left.value * right.value; break;
                        case '/': value = left.value / right.value; break;
                        case '%': value = left.value % right.value; break;
                        case '**': value = left.value ** right.value; break;
                        default: return null;
                    }
                } catch (error) {
                    return null;
                }
                return makeConstantInfo(true, value, Boolean(value),
                    value === null || value === undefined);
            }
            return null;
        }
        if (expression.type === 'LogicalExpression') {
            const left = constantLocalInfo(expression.left, context);
            if (!left) return null;
            if (expression.operator === '||') {
                if (left.truthiness) return left;
                return constantLocalInfo(expression.right, context);
            }
            if (expression.operator === '&&') {
                if (!left.truthiness) return left;
                return constantLocalInfo(expression.right, context);
            }
            if (expression.operator === '??') {
                if (!left.nullish) return left;
                return constantLocalInfo(expression.right, context);
            }
            return null;
        }
        if (expression.type === 'ConditionalExpression') {
            const test = constantTruthiness(expression.test, context);
            if (test === null) return null;
            return constantLocalInfo(test ? expression.consequent : expression.alternate, context);
        }
        if (expression.type === 'UpdateExpression' && expression.argument &&
            expression.argument.type === 'Identifier') {
            const info = context.localValues && context.localValues.get(expression.argument.name);
            if (info && info.valueKnown && typeof info.value === 'number') {
                let value;
                if (expression.operator === '++') value = expression.prefix ? info.value + 1 : info.value;
                else value = expression.prefix ? info.value - 1 : info.value;
                return infoFromConstantValue(value);
            }
            return null;
        }
        if (expression.type === 'AssignmentExpression' && expression.operator === '=' &&
            expression.left && expression.left.type === 'Identifier') {
            return constantLocalInfo(expression.right, context);
        }
        if (expression.type === 'CallExpression') {
            if (expression.callee && expression.callee.type === 'Identifier' &&
                expression.callee.name === 'BigInt' &&
                !(context && ((context.localValues && context.localValues.has('BigInt')) ||
                    (context.parameterNames && context.parameterNames.has('BigInt')) ||
                    (context.hoistedNames && context.hoistedNames.has('BigInt')))) &&
                (expression.arguments || []).length === 1 &&
                expression.arguments[0] && expression.arguments[0].type !== 'SpreadElement') {
                const argumentInfo = constantLocalInfo(expression.arguments[0], context);
                if (argumentInfo && argumentInfo.valueKnown) {
                    try {
                        const value = BigInt(argumentInfo.value);
                        return makeConstantInfo(true, value, Boolean(value), false);
                    } catch (error) {
                        return null;
                    }
                }
            }
            const result = evaluateIifeCall(expression, context);
            if (result) return result.throws ? null : result.info;
            const argumentInfos = (expression.arguments || []).map(argument =>
                constantLocalInfo(argument, context));
            const expanded = expandCallArguments(expression.arguments || [], argumentInfos);
            if (expanded === null) return null;
            const builtin = evaluateBuiltinCallValue(expression.callee, expanded, context);
            return builtin ? (builtin.throws ? null : builtin.info) : null;
        }
        return null;
    };
    const constantTruthiness = (expression, context = {}) => {
        const info = constantLocalInfo(expression, context);
        return info ? info.truthiness : null;
    };
    const constantNullish = (expression, context = {}) => {
        const info = constantLocalInfo(expression, context);
        return info ? info.nullish : null;
    };
    const binaryConstantInfo = (operator, left, right) => {
        if (!left || !right || !left.valueKnown || !right.valueKnown) return null;
        let value;
        try {
            if (operator === 'in') {
                const rightValue = right.value;
                if (rightValue === null ||
                    (typeof rightValue !== 'object' && typeof rightValue !== 'function')) {
                    return null;
                }
                value = left.value in Object(rightValue);
                return makeConstantInfo(true, value, Boolean(value),
                    value === null || value === undefined);
            }
            if (operator === 'instanceof') return null;
            switch (operator) {
                case '===': value = left.value === right.value; break;
                case '!==': value = left.value !== right.value; break;
                case '==': value = left.value == right.value; break;
                case '!=': value = left.value != right.value; break;
                case '<': value = left.value < right.value; break;
                case '<=': value = left.value <= right.value; break;
                case '>': value = left.value > right.value; break;
                case '>=': value = left.value >= right.value; break;
                case '+': value = left.value + right.value; break;
                case '-': value = left.value - right.value; break;
                case '*': value = left.value * right.value; break;
                case '/': value = left.value / right.value; break;
                case '%': value = left.value % right.value; break;
                case '**': value = left.value ** right.value; break;
                default: return null;
            }
        } catch (error) {
            return null;
        }
        return makeConstantInfo(true, value, Boolean(value),
            value === null || value === undefined);
    };
    const evaluateBuiltinCallValue = (callee, argumentInfos, context) => {
        if (!callee || callee.type !== 'MemberExpression' || callee.computed ||
            !callee.object || callee.object.type !== 'Identifier' ||
            !callee.property || callee.property.type !== 'Identifier') return null;
        if (context && ((context.localValues && context.localValues.has(callee.object.name)) ||
            (context.parameterNames && context.parameterNames.has(callee.object.name)) ||
            (context.hoistedNames && context.hoistedNames.has(callee.object.name)))) {
            return null;
        }
        if (callee.object.name !== 'String') return null;
        const name = callee.property.name;
        if (name !== 'fromCharCode' && name !== 'fromCodePoint') return null;
        if (!argumentInfos || argumentInfos.some(info => !info || !info.valueKnown)) return null;
        try {
            const value = String[name](...argumentInfos.map(info => info.value));
            return {throws: false, info: infoFromConstantValue(value)};
        } catch (error) {
            return {throws: true, info: null};
        }
    };
    const expandCallArguments = (argumentNodes, argumentInfos) => {
        if (!Array.isArray(argumentNodes) || !Array.isArray(argumentInfos)) return [];
        const expanded = [];
        for (let index = 0; index < argumentNodes.length; index += 1) {
            const node = argumentNodes[index];
            const info = argumentInfos[index];
            if (node && node.type === 'SpreadElement') {
                if (!info || !info.valueKnown) return null;
                if (Array.isArray(info.value)) {
                    for (const value of info.value) expanded.push(infoFromConstantValue(value));
                } else if (typeof info.value === 'string') {
                    for (const value of Array.from(info.value)) {
                        expanded.push(infoFromConstantValue(value));
                    }
                } else {
                    return null;
                }
            } else {
                expanded.push(info);
            }
        }
        return expanded;
    };
    const activeIifeCalls = new Set();
    const attachExpressionClosure = (info, context) => {
        if (!info || !info.fn || info.closure) return info;
        const localValues = context && context.localValues ? context.localValues : null;
        info.closure = new Map(localValues || []);
        if (context && context.immutableNames && context.immutableNames.size > 0) {
            info.closureImmutable = new Set(context.immutableNames);
        }
        info.closureStrict = Boolean(context && context.strict);
        info.closureLayers = context && context.isIifeScope && context.iifeScopes
            ? context.iifeScopes.slice() : [];
        const shared = new Set();
        const base = context && context.isIifeScope ? context.baseOuterValues : localValues;
        if (base) {
            const scopedNames = new Set();
            for (const layer of info.closureLayers) {
                if (!layer || !layer.locals) continue;
                for (const name of layer.locals) scopedNames.add(name);
            }
            for (const name of base.keys()) {
                if (!scopedNames.has(name)) shared.add(name);
            }
        }
        info.closureShared = shared;
        return info;
    };
    const flushFrameInherited = frame => {
        if (!frame || !frame.isIifeScope || !Array.isArray(frame.iifeScopes)) return;
        const ownLocals = frame.localBindingNames || new Set();
        const handled = new Set();
        for (let index = 1; index < frame.iifeScopes.length; index += 1) {
            const layer = frame.iifeScopes[index];
            if (!layer || !layer.map || !layer.locals) continue;
            for (const name of layer.locals) {
                if (handled.has(name)) continue;
                handled.add(name);
                if (ownLocals.has(name)) continue;
                if (frame.localValues.has(name)) layer.map.set(name, frame.localValues.get(name));
                else layer.map.delete(name);
            }
        }
        const base = frame.baseOuterValues;
        if (base) {
            const baseNames = new Set(frame.baseBindingNames || []);
            for (const name of base.keys()) baseNames.add(name);
            for (const name of baseNames) {
                if (ownLocals.has(name) || handled.has(name)) continue;
                if (frame.localValues.has(name)) base.set(name, frame.localValues.get(name));
                else base.delete(name);
            }
        }
    };
    const refreshFrameInherited = frame => {
        if (!frame || !frame.isIifeScope || !Array.isArray(frame.iifeScopes)) return;
        const ownLocals = frame.localBindingNames || new Set();
        const handled = new Set();
        for (let index = 1; index < frame.iifeScopes.length; index += 1) {
            const layer = frame.iifeScopes[index];
            if (!layer || !layer.map || !layer.locals) continue;
            for (const name of layer.locals) {
                if (handled.has(name)) continue;
                handled.add(name);
                if (ownLocals.has(name)) continue;
                if (layer.map.has(name)) frame.localValues.set(name, layer.map.get(name));
                else frame.localValues.delete(name);
            }
        }
        const base = frame.baseOuterValues;
        const baseNames = new Set(frame.baseBindingNames || []);
        if (base) {
            for (const name of base.keys()) baseNames.add(name);
        }
        for (const name of baseNames) {
            if (ownLocals.has(name) || handled.has(name)) continue;
            if (base && base.has(name)) frame.localValues.set(name, base.get(name));
            else frame.localValues.delete(name);
        }
    };
    const evaluateIifeCall = (expression, context) => {
        if (!expression || expression.type !== 'CallExpression') return null;
        let callee = expression.callee;
        let calleeClosure = null;
        let calleeClosureShared = null;
        let calleeClosureLayers = null;
        let calleeClosureImmutable = null;
        let calleeClosureStrict = null;
        if (!callee) return null;
        if (callee.type === 'Identifier' && context.localValues) {
            const calleeInfo = context.localValues.get(callee.name);
            callee = calleeInfo && calleeInfo.fn ? calleeInfo.fn : null;
            calleeClosure = calleeInfo && calleeInfo.closure ? calleeInfo.closure : null;
            calleeClosureShared = calleeInfo && calleeInfo.closureShared
                ? calleeInfo.closureShared : null;
            calleeClosureLayers = calleeInfo && calleeInfo.closureLayers
                ? calleeInfo.closureLayers : null;
            calleeClosureImmutable = calleeInfo && calleeInfo.closureImmutable
                ? calleeInfo.closureImmutable : null;
            if (calleeInfo && typeof calleeInfo.closureStrict === 'boolean') {
                calleeClosureStrict = calleeInfo.closureStrict;
            }
        }
        if (!callee || !['FunctionExpression', 'ArrowFunctionExpression'].includes(callee.type)) {
            return null;
        }
        if (callee.async || callee.generator) return null;
        if ((callee.params || []).length > 0) return null;
        if ((expression.arguments || []).length > 0) return null;
        if (activeIifeCalls.has(callee)) return null;
        activeIifeCalls.add(callee);
        try {
            flushFrameInherited(context);
            const outerValues = context && context.localValues ? context.localValues : null;
            const baseOuterValues = context && context.isIifeScope
                ? (context.baseOuterValues || null) : outerValues;
            const ambientBaseNames = new Set();
            if (context) {
                const sourceBaseNames = context.isIifeScope
                    ? context.baseBindingNames : context.localBindingNames;
                if (sourceBaseNames) {
                    for (const name of sourceBaseNames) ambientBaseNames.add(name);
                }
            }
            const layerOwnsName = name => Boolean(calleeClosureLayers &&
                calleeClosureLayers.some(layer => layer && layer.locals &&
                    layer.locals.has(name)));
            const capturedKeys = calleeClosure ? new Set(calleeClosureShared || []) : null;
            if (capturedKeys && baseOuterValues) {
                for (const name of baseOuterValues.keys()) {
                    if (!layerOwnsName(name)) capturedKeys.add(name);
                }
            }
            if (capturedKeys) {
                for (const name of ambientBaseNames) {
                    if (!layerOwnsName(name)) capturedKeys.add(name);
                }
            }
            const fnContext = functionContext(callee, context);
            if (calleeClosureStrict !== null) {
                fnContext.strict = calleeClosureStrict || functionBodyHasUseStrict(callee);
            }
            if (calleeClosureImmutable) {
                for (const name of calleeClosureImmutable) fnContext.immutableNames.add(name);
            }
            const hoistedLocalValues = new Map(fnContext.localValues);
            const localNames = new Set();
            const ownFnName = callee.type === 'FunctionExpression' && callee.id &&
                callee.id.type === 'Identifier' ? callee.id.name : null;
            let ownFnNameShadowed = Boolean(ownFnName &&
                fnContext.localBindingNames && fnContext.localBindingNames.has(ownFnName));
            if (ownFnName) localNames.add(ownFnName);
            if (callee.body && callee.body.type === 'BlockStatement') {
                for (const statement of callee.body.body || []) {
                    if (!statement) continue;
                    if (statement.type === 'FunctionDeclaration' && statement.id &&
                        statement.id.type === 'Identifier') {
                        localNames.add(statement.id.name);
                        if (ownFnName && statement.id.name === ownFnName) ownFnNameShadowed = true;
                    }
                    if (statement.type === 'VariableDeclaration') {
                        for (const declaration of statement.declarations || []) {
                            if (declaration && declaration.id) {
                                for (const name of collectPatternNames(declaration.id, [])) {
                                    localNames.add(name);
                                    if (ownFnName && name === ownFnName) ownFnNameShadowed = true;
                                }
                            }
                        }
                    }
                }
            }
            fnContext.localBindingNames = new Set([
                ...(fnContext.localBindingNames || []),
                ...localNames,
            ]);
            fnContext.isIifeScope = true;
            fnContext.baseOuterValues = baseOuterValues;
            fnContext.localValues = new Map(calleeClosure || outerValues || []);
            if (calleeClosureLayers && calleeClosureLayers.length > 0) {
                const allKeys = new Set();
                for (const layer of calleeClosureLayers) {
                    if (layer && layer.map) {
                        for (const key of layer.map.keys()) allKeys.add(key);
                    }
                    if (layer && layer.locals) {
                        for (const key of layer.locals) allKeys.add(key);
                    }
                }
                for (const key of allKeys) {
                    let assigned = false;
                    for (const layer of calleeClosureLayers) {
                        if (!layer || !layer.locals || !layer.locals.has(key)) continue;
                        if (layer.map && layer.map.has(key)) {
                            fnContext.localValues.set(key, layer.map.get(key));
                        } else {
                            fnContext.localValues.delete(key);
                        }
                        assigned = true;
                        break;
                    }
                    if (assigned) continue;
                    for (const layer of calleeClosureLayers) {
                        if (layer && layer.map && layer.map.has(key)) {
                            fnContext.localValues.set(key, layer.map.get(key));
                            break;
                        }
                    }
                }
            }
            const overlayBaseValues = calleeClosure
                ? (baseOuterValues || outerValues) : outerValues;
            if (calleeClosure && capturedKeys && overlayBaseValues) {
                for (const name of capturedKeys) {
                    if (overlayBaseValues.has(name)) {
                        fnContext.localValues.set(name, overlayBaseValues.get(name));
                    } else {
                        fnContext.localValues.delete(name);
                    }
                }
            }
            const inheritedIifeScopes = calleeClosureLayers
                ? calleeClosureLayers
                : (context && context.isIifeScope && context.iifeScopes
                    ? context.iifeScopes : []);
            fnContext.iifeScopes = [{
                map: fnContext.localValues,
                locals: fnContext.localBindingNames,
            }, ...inheritedIifeScopes];
            const inheritedOwnedNames = new Set();
            for (const layer of inheritedIifeScopes) {
                if (!layer || !layer.locals) continue;
                for (const name of layer.locals) inheritedOwnedNames.add(name);
            }
            const baseBindingNames = new Set();
            const addBaseBindingName = name => {
                if (!fnContext.localBindingNames.has(name) &&
                    !inheritedOwnedNames.has(name)) baseBindingNames.add(name);
            };
            if (baseOuterValues) {
                for (const name of baseOuterValues.keys()) addBaseBindingName(name);
            }
            for (const name of ambientBaseNames) addBaseBindingName(name);
            if (capturedKeys) {
                for (const name of capturedKeys) addBaseBindingName(name);
            }
            fnContext.baseBindingNames = baseBindingNames;
            for (const name of fnContext.hoistedNames || []) {
                const info = hoistedLocalValues.get(name);
                if (info) fnContext.localValues.set(name, info);
            }
            for (const name of localNames) {
                if (!fnContext.hoistedNames || !fnContext.hoistedNames.has(name)) {
                    fnContext.localValues.set(name, infoFromConstantValue(undefined));
                }
            }
            for (const name of fnContext.localBindingNames || []) {
                if (fnContext.immutableNames) fnContext.immutableNames.delete(name);
            }
            if (ownFnName && !ownFnNameShadowed) {
                fnContext.localValues.set(ownFnName,
                    makeConstantInfo(true, functionValueWithName(ownFnName), true, false));
                fnContext.immutableNames = fnContext.immutableNames || new Set();
                fnContext.immutableNames.add(ownFnName);
            }
            const isLocalName = name => localNames.has(name) ||
                Boolean(fnContext.hoistedNames && fnContext.hoistedNames.has(name));
            const mergeOuterValues = () => {
                const targetValues = calleeClosure ? (baseOuterValues || outerValues) : outerValues;
                if (!targetValues) return;
                const mergeNames = new Set(targetValues.keys());
                for (const name of fnContext.baseBindingNames || []) mergeNames.add(name);
                for (const name of fnContext.localValues.keys()) mergeNames.add(name);
                for (const name of mergeNames) {
                    if (isLocalName(name)) continue;
                    if (capturedKeys && !capturedKeys.has(name)) continue;
                    const after = fnContext.localValues.get(name);
                    if (after) targetValues.set(name, after);
                    else targetValues.delete(name);
                }
            };
            const mergeCapturedLayers = () => {
                const scopes = fnContext.iifeScopes || [];
                if (scopes.length <= 1) return;
                const handledNames = new Set();
                for (let index = 1; index < scopes.length; index += 1) {
                    const layer = scopes[index];
                    if (!layer || !layer.map || !layer.locals) continue;
                    for (const name of layer.locals) {
                        if (handledNames.has(name)) continue;
                        handledNames.add(name);
                        if (isLocalName(name)) continue;
                        if (fnContext.localValues.has(name)) {
                            layer.map.set(name, fnContext.localValues.get(name));
                        } else {
                            layer.map.delete(name);
                        }
                    }
                }
            };
            const mergeAll = () => {
                mergeCapturedLayers();
                mergeOuterValues();
                if (!calleeClosure) flushFrameInherited(context);
                refreshFrameInherited(context);
            };
            const attachClosure = info => {
                if (info && info.fn && !info.closure) {
                    info.closure = new Map(fnContext.localValues);
                    if (fnContext.immutableNames && fnContext.immutableNames.size > 0) {
                        info.closureImmutable = new Set(fnContext.immutableNames);
                    }
                    info.closureStrict = Boolean(fnContext.strict);
                    const shared = new Set();
                    const scopes = fnContext.iifeScopes || [];
                    const scopedNames = new Set();
                    for (const layer of scopes) {
                        if (!layer || !layer.locals) continue;
                        for (const name of layer.locals) scopedNames.add(name);
                    }
                    if (baseOuterValues) {
                        for (const name of baseOuterValues.keys()) {
                            if (!scopedNames.has(name) && fnContext.localValues.has(name)) {
                                shared.add(name);
                            }
                        }
                    }
                    info.closureShared = shared;
                    info.closureLayers = scopes.slice();
                }
                return info;
            };
            const state = {yielded: false, throws: false};
            if (!callee.body) return null;
            if (callee.body.type !== 'BlockStatement') {
                const info = scanGeneratorExpression(callee.body, fnContext, state);
                attachClosure(info);
                mergeAll();
                if (state.throws) return {throws: true, info: null};
                return {throws: false, info};
            }
            for (const statement of callee.body.body || []) {
                if (!statement || statement.type === 'EmptyStatement') continue;
                if (statement.type === 'ThrowStatement') {
                    if (statement.argument) {
                        scanGeneratorExpression(statement.argument, fnContext, state);
                    }
                    mergeAll();
                    return {throws: true, info: null};
                }
                if (statement.type === 'ReturnStatement') {
                    let info;
                    if (!statement.argument) info = infoFromConstantValue(undefined);
                    else info = scanGeneratorExpression(statement.argument, fnContext, state);
                    attachClosure(info);
                    mergeAll();
                    if (state.throws) return {throws: true, info: null};
                    return {throws: false, info};
                }
                if (statement.type === 'ExpressionStatement') {
                    scanGeneratorExpression(statement.expression, fnContext, state);
                    if (state.throws) {
                        mergeAll();
                        return {throws: true, info: null};
                    }
                    continue;
                }
                if (statement.type === 'VariableDeclaration') {
                    for (const declaration of statement.declarations || []) {
                        if (!declaration) continue;
                        const initInfo = declaration.init
                            ? scanGeneratorExpression(declaration.init, fnContext, state) : null;
                        if (state.throws) {
                            mergeAll();
                            return {throws: true, info: null};
                        }
                        if (declaration.id && declaration.id.type === 'Identifier') {
                            let info;
                            if (declaration.init) info = initInfo;
                            else if (statement.kind !== 'var' ||
                                !fnContext.localValues.has(declaration.id.name)) {
                                info = infoFromConstantValue(undefined);
                            } else {
                                info = fnContext.localValues.get(declaration.id.name);
                            }
                            if (info) fnContext.localValues.set(declaration.id.name, info);
                            else fnContext.localValues.delete(declaration.id.name);
                        } else if (declaration.id) {
                            const patternState = {yielded: false, throws: false};
                            processPattern(declaration.id, declaration.init ? initInfo : null,
                                fnContext, patternState);
                            if (patternState.throws) {
                                mergeAll();
                                return {throws: true, info: null};
                            }
                        }
                    }
                    continue;
                }
                mergeAll();
                return null;
            }
            mergeAll();
            return {throws: false, info: infoFromConstantValue(undefined)};
        } finally {
            activeIifeCalls.delete(callee);
        }
    };
    const scanGeneratorExpression = (expression, context, state) => {
        if (!expression || typeof expression !== 'object' || state.throws) return null;
        if (Array.isArray(expression)) {
            for (const item of expression) scanGeneratorExpression(item, context, state);
            return null;
        }
        if (expression.type === 'FunctionExpression' || expression.type === 'ArrowFunctionExpression') {
            return attachExpressionClosure(constantLocalInfo(expression, context), context);
        }
        if (expression.type === 'FunctionDeclaration' || expression.type === 'ClassExpression') return null;
        switch (expression.type) {
            case 'Literal':
            case 'Identifier':
            case 'ThisExpression':
                if (expressionCertainlyThrows(expression, context)) {
                    state.throws = true;
                    return null;
                }
                return constantLocalInfo(expression, context);
            case 'YieldExpression':
                scanGeneratorExpression(expression.argument, context, state);
                if (!state.throws) state.yielded = true;
                return null;
            case 'SequenceExpression': {
                let info = null;
                for (const item of expression.expressions || []) {
                    info = scanGeneratorExpression(item, context, state);
                    if (state.throws) return null;
                }
                return info;
            }
            case 'BinaryExpression': {
                const leftInfo = scanGeneratorExpression(expression.left, context, state);
                if (state.throws) return null;
                const rightInfo = scanGeneratorExpression(expression.right, context, state);
                if (state.throws) return null;
                if ((expression.operator === 'in' || expression.operator === 'instanceof') &&
                    rightInfo && rightInfo.valueKnown) {
                    const rightValue = rightInfo.value;
                    if (rightValue === null ||
                        (typeof rightValue !== 'object' && typeof rightValue !== 'function')) {
                        state.throws = true;
                        return null;
                    }
                    if (expression.operator === 'instanceof' &&
                        typeof rightValue !== 'function' &&
                        typeof rightValue[Symbol.hasInstance] !== 'function') {
                        state.throws = true;
                        return null;
                    }
                }
                return binaryConstantInfo(expression.operator, leftInfo, rightInfo);
            }
            case 'AssignmentExpression': {
                if (expression.operator === '=' && expression.left &&
                    ['ObjectPattern', 'ArrayPattern'].includes(expression.left.type)) {
                    const rightInfo = scanGeneratorExpression(expression.right, context, state);
                    if (!state.throws) {
                        processPattern(expression.left, rightInfo, context, state, {assignment: true});
                    }
                    return rightInfo;
                }
                if (expression.operator === '=') {
                    const tdzTarget = expression.left && expression.left.type === 'Identifier' &&
                        expression.left.name === 'undefined' && context.undefinedLexical &&
                        !context.undefinedLexicalInitialized;
                    if (tdzTarget) {
                        scanGeneratorExpression(expression.right, context, state);
                        if (!state.throws) state.throws = true;
                        return null;
                    }
                    let leftReference = null;
                    if (expression.left && expression.left.type !== 'Identifier') {
                        scanGeneratorExpression(expression.left, context, state);
                        if (state.throws) return null;
                        if (expression.left.type === 'MemberExpression') {
                            leftReference = state.lastMemberReference;
                        }
                    }
                    const rightInfo = scanGeneratorExpression(expression.right, context, state);
                    if (state.throws) return null;
                    if (context.localValues && expression.left) {
                        if (expression.left.type === 'Identifier') {
                            if (isImmutableBinding(context, expression.left.name)) {
                                if (context.strict) {
                                    state.throws = true;
                                    return null;
                                }
                            } else if (rightInfo) context.localValues.set(expression.left.name, rightInfo);
                            else context.localValues.delete(expression.left.name);
                        } else if (expression.left.type === 'MemberExpression') {
                            mutateMemberReference(leftReference, rightInfo, context);
                        } else if (['ObjectPattern', 'ArrayPattern'].includes(expression.left.type)) {
                            let immutableStrict = false;
                            for (const name of collectPatternNames(expression.left)) {
                                if (isImmutableBinding(context, name)) {
                                    if (context.strict) immutableStrict = true;
                                } else {
                                    context.localValues.delete(name);
                                }
                            }
                            if (immutableStrict) {
                                state.throws = true;
                                return null;
                            }
                        }
                    }
                    return rightInfo;
                }
                const leftInfo = scanGeneratorExpression(expression.left, context, state);
                if (state.throws) return null;
                const leftReference = expression.left && expression.left.type === 'MemberExpression'
                    ? state.lastMemberReference : null;
                const rightInfo = scanGeneratorExpression(expression.right, context, state);
                if (state.throws) return null;
                const compoundOperator = ['||=', '&&=', '??='].includes(expression.operator)
                    ? null : (expression.operator.length > 1
                        ? expression.operator.slice(0, -1) : null);
                if (context.localValues && expression.left && expression.left.type === 'MemberExpression') {
                    const updated = compoundOperator
                        ? binaryConstantInfo(compoundOperator, leftInfo, rightInfo) : null;
                    mutateMemberReference(leftReference, updated, context);
                    return updated;
                }
                if (!state.throws && context.localValues && expression.left &&
                    expression.left.type === 'Identifier') {
                    const updated = compoundOperator
                        ? binaryConstantInfo(compoundOperator, leftInfo, rightInfo) : null;
                    if (isImmutableBinding(context, expression.left.name)) {
                        if (context.strict) {
                            state.throws = true;
                            return null;
                        }
                        if (compoundOperator) return updated;
                        if (expression.operator === '||=') {
                            return leftInfo && leftInfo.truthiness ? leftInfo : rightInfo;
                        }
                        if (expression.operator === '&&=') {
                            return leftInfo && !leftInfo.truthiness ? leftInfo : rightInfo;
                        }
                        if (expression.operator === '??=') {
                            return leftInfo && !leftInfo.nullish ? leftInfo : rightInfo;
                        }
                        return null;
                    }
                    if (updated) {
                        context.localValues.set(expression.left.name, updated);
                        return updated;
                    }
                    context.localValues.delete(expression.left.name);
                }
                return null;
            }
            case 'UpdateExpression': {
                const target = expression.argument;
                const currentInfo = target && target.type === 'Identifier' && context.localValues
                    ? context.localValues.get(target.name) : null;
                const scannedTarget = scanGeneratorExpression(target, context, state);
                if (state.throws) return null;
                const targetReference = target && target.type === 'MemberExpression'
                    ? state.lastMemberReference : null;
                if (context.localValues && target && target.type === 'Identifier') {
                    if (isImmutableBinding(context, target.name)) {
                        if (context.strict) {
                            state.throws = true;
                            return null;
                        }
                        if (currentInfo && currentInfo.valueKnown) {
                            let oldNumber;
                            try {
                                oldNumber = +currentInfo.value;
                            } catch (error) {
                                return null;
                            }
                            const step = expression.operator === '++' ? 1 : -1;
                            const next = oldNumber + step;
                            const updatedInfo = makeConstantInfo(true, next, Boolean(next),
                                next === null || next === undefined);
                            return expression.prefix ? updatedInfo :
                                makeConstantInfo(true, oldNumber, Boolean(oldNumber), false);
                        }
                        return null;
                    }
                    if (currentInfo && currentInfo.valueKnown && typeof currentInfo.value === 'number') {
                        const step = expression.operator === '++' ? 1 : -1;
                        const value = currentInfo.value + step;
                        const updatedInfo = makeConstantInfo(true, value, Boolean(value),
                            value === null || value === undefined);
                        context.localValues.set(target.name, updatedInfo);
                        return expression.prefix ? updatedInfo : currentInfo;
                    }
                    context.localValues.delete(target.name);
                } else if (context.localValues && target && target.type === 'MemberExpression') {
                    const memberValue = currentInfo || scannedTarget;
                    if (memberValue && memberValue.valueKnown &&
                        typeof memberValue.value === 'number') {
                        const step = expression.operator === '++' ? 1 : -1;
                        const value = memberValue.value + step;
                        const updatedInfo = makeConstantInfo(true, value, Boolean(value), false);
                        mutateMemberReference(targetReference, updatedInfo, context);
                        return expression.prefix ? updatedInfo : memberValue;
                    }
                    mutateMemberReference(targetReference, null, context);
                }
                return null;
            }
            case 'MemberExpression': {
                const objectInfo = scanGeneratorExpression(expression.object, context, state);
                if (state.throws) return null;
                let propertyInfo = null;
                if (expression.computed) {
                    propertyInfo = scanGeneratorExpression(expression.property, context, state);
                    if (state.throws) return null;
                }
                if (objectInfo && objectInfo.nullish) {
                    state.throws = true;
                    return null;
                }
                const keyInfo = expression.computed ? propertyInfo
                    : (expression.property && expression.property.type === 'Identifier'
                        ? makeConstantInfo(true, expression.property.name, true, false) : null);
                state.lastMemberReference = {
                    node: expression,
                    baseName: expression.object.type === 'Identifier' ? expression.object.name : null,
                    objectInfo,
                    keyInfo,
                };
                if (!objectInfo || !objectInfo.valueKnown || !keyInfo || !keyInfo.valueKnown) {
                    return constantLocalInfo(expression, context);
                }
                const key = keyInfo.value;
                if (key !== null && (typeof key === 'string' || typeof key === 'number' ||
                    typeof key === 'symbol')) {
                    const boxed = Object(objectInfo.value);
                    if (key in boxed) {
                        const value = boxed[key];
                        return makeConstantInfo(true, value, Boolean(value),
                            value === null || value === undefined);
                    }
                    return infoFromConstantValue(undefined);
                }
                return null;
            }
            case 'CallExpression':
            case 'NewExpression': {
                const calleeInfo = scanGeneratorExpression(expression.callee, context, state);
                const calleeReference = expression.callee &&
                    expression.callee.type === 'MemberExpression'
                    ? state.lastMemberReference : null;
                if (expression.type === 'CallExpression' && calleeInfo &&
                    calleeInfo.valueKnown && typeof calleeInfo.value !== 'function') {
                    state.throws = true;
                    return null;
                }
                const argumentInfos = [];
                for (const argument of expression.arguments || []) {
                    if (state.throws) return null;
                    argumentInfos.push(scanGeneratorExpression(argument, context, state));
                }
                if (state.throws) return null;
                if (expression.type === 'CallExpression') {
                    const iife = evaluateIifeCall(expression, context);
                    if (iife) {
                        if (iife.throws) state.throws = true;
                        return iife.info;
                    }
                    const expandedArguments = expandCallArguments(
                        expression.arguments || [], argumentInfos);
                    const builtinResult = expandedArguments === null ? null
                        : evaluateBuiltinCallValue(expression.callee, expandedArguments, context);
                    if (builtinResult) {
                        if (builtinResult.throws) state.throws = true;
                        return builtinResult.info;
                    }
                    if (expression.callee && expression.callee.type === 'Identifier' &&
                        /^__seewx_rest(?:_\d+)?$/.test(expression.callee.name) &&
                        argumentInfos.length >= 2) {
                        const sourceInfo = argumentInfos[0];
                        const exclusionsInfo = argumentInfos[1];
                        if (!sourceInfo || !sourceInfo.valueKnown) {
                            if (sourceInfo && sourceInfo.nullish) state.throws = true;
                            return null;
                        }
                        if (sourceInfo.nullish) {
                            state.throws = true;
                            return null;
                        }
                        if (!exclusionsInfo || !exclusionsInfo.valueKnown ||
                            !Array.isArray(exclusionsInfo.value)) return null;
                        const boxed = Object(sourceInfo.value);
                        const excluded = [];
                        for (const item of exclusionsInfo.value) {
                            if (typeof item === 'symbol') excluded.push(item);
                            else {
                                const box = {};
                                try {
                                    Object.defineProperty(box, item, {value: 1, enumerable: true});
                                } catch (error) {
                                    return null;
                                }
                                const keys = Object.keys(box);
                                if (keys.length) excluded.push(keys[0]);
                                else {
                                    const symbols = Object.getOwnPropertySymbols(box);
                                    if (symbols.length) excluded.push(symbols[0]);
                                }
                            }
                        }
                        const rest = {};
                        for (const key of Reflect.ownKeys(boxed)) {
                            if (excluded.includes(key)) continue;
                            const descriptor = Reflect.getOwnPropertyDescriptor(boxed, key);
                            if (descriptor && descriptor.enumerable) {
                                Object.defineProperty(rest, key, {
                                    value: boxed[key],
                                    writable: true,
                                    enumerable: true,
                                    configurable: true,
                                });
                            }
                        }
                        return infoFromConstantValue(rest);
                    }
                    if (expression.callee && expression.callee.type === 'MemberExpression') {
                        if (expandedArguments === null) {
                            mutateMemberReference(calleeReference, null, context);
                            return null;
                        }
                        return applyMemberCallMutation(calleeReference, expandedArguments, context);
                    }
                }
                return null;
            }
            case 'ObjectExpression': {
                let known = true;
                const value = {};
                for (const property of expression.properties || []) {
                    if (!property || state.throws) continue;
                    if (['SpreadElement', 'SpreadProperty', 'ExperimentalSpreadProperty'].includes(property.type)) {
                        scanGeneratorExpression(property.argument || property.value, context, state);
                        known = false;
                        continue;
                    }
                    let key = null;
                    if (property.computed) {
                        const keyInfo = scanGeneratorExpression(property.key, context, state);
                        if (state.throws) return null;
                        key = normalizeConstantPropertyKey(keyInfo);
                    } else if (property.key && property.key.type === 'Identifier') {
                        key = property.key.name;
                    } else if (property.key && property.key.type === 'Literal') {
                        key = String(property.key.value);
                    }
                    const valueInfo = scanGeneratorExpression(property.value, context, state);
                    if (state.throws) return null;
                    if (key === null || !valueInfo || !valueInfo.valueKnown) {
                        known = false;
                        continue;
                    }
                    if (!known) continue;
                    const protoSetter = !property.computed && !property.shorthand &&
                        (!property.kind || property.kind === 'init') && key === '__proto__';
                    if (protoSetter) {
                        const proto = valueInfo.value;
                        if (proto === null || typeof proto === 'object' || typeof proto === 'function') {
                            Object.setPrototypeOf(value, proto);
                        }
                        continue;
                    }
                    Object.defineProperty(value, key, {
                        value: valueInfo.value,
                        writable: true, enumerable: true, configurable: true,
                    });
                }
                return known ? makeConstantInfo(true, value, true, false)
                    : makeConstantInfo(false, undefined, true, false);
            }
            case 'ArrayExpression': {
                let known = true;
                const values = [];
                for (const element of expression.elements || []) {
                    if (state.throws) return null;
                    if (!element || element.type === 'SpreadElement') {
                        scanGeneratorExpression(element, context, state);
                        known = false;
                        continue;
                    }
                    const info = scanGeneratorExpression(element, context, state);
                    if (state.throws) return null;
                    if (!info || !info.valueKnown) known = false;
                    else if (known) values.push(info.value);
                }
                return known ? makeConstantInfo(true, values, true, false)
                    : makeConstantInfo(false, undefined, true, false);
            }
            case 'TemplateLiteral': {
                let known = true;
                let text = '';
                const quasis = expression.quasis || [];
                const expressions = expression.expressions || [];
                for (let index = 0; index < quasis.length; index += 1) {
                    const quasi = quasis[index];
                    text += quasi && quasi.value
                        ? (quasi.value.cooked !== undefined ? quasi.value.cooked : quasi.value.raw)
                        : '';
                    if (index < expressions.length) {
                        const info = scanGeneratorExpression(expressions[index], context, state);
                        if (state.throws) return null;
                        if (!info || !info.valueKnown) known = false;
                        else if (known) text += String(info.value);
                    }
                }
                return known ? infoFromConstantValue(text) : null;
            }
            case 'TaggedTemplateExpression':
                scanGeneratorExpression(expression.tag, context, state);
                if (state.throws) return null;
                if (expression.quasi) scanGeneratorExpression(expression.quasi, context, state);
                return null;
            case 'UnaryExpression': {
                const argumentInfo = scanGeneratorExpression(expression.argument, context, state);
                if (state.throws) return null;
                if (expression.operator === 'delete') {
                    if (expression.argument && expression.argument.type === 'MemberExpression') {
                        const deleteResult = memberDeleteResult(state.lastMemberReference);
                        deleteMemberReference(state.lastMemberReference, context);
                        return deleteResult;
                    }
                    return infoFromConstantValue(true);
                }
                if (expression.operator === 'void') return infoFromConstantValue(undefined);
                if (expression.operator === 'typeof') return makeConstantInfo(false, undefined, true, false);
                if (expression.operator === '!' && argumentInfo) {
                    const value = !argumentInfo.truthiness;
                    return infoFromConstantValue(value);
                }
                if (['+', '-', '~'].includes(expression.operator) && argumentInfo &&
                    argumentInfo.valueKnown) {
                    try {
                        const value = expression.operator === '+' ? +argumentInfo.value
                            : (expression.operator === '-' ? -argumentInfo.value : ~argumentInfo.value);
                        return infoFromConstantValue(value);
                    } catch (error) {
                        return null;
                    }
                }
                return null;
            }
            case 'SpreadElement':
                return scanGeneratorExpression(expression.argument, context, state);
            case 'LogicalExpression': {
                const leftInfo = scanGeneratorExpression(expression.left, context, state);
                if (state.throws) return null;
                let evaluateRight = null;
                if (leftInfo) {
                    if (expression.operator === '||') evaluateRight = !leftInfo.truthiness;
                    else if (expression.operator === '&&') evaluateRight = leftInfo.truthiness;
                    else if (expression.operator === '??') evaluateRight = leftInfo.nullish;
                }
                if (evaluateRight === false) return leftInfo;
                if (evaluateRight === true) {
                    return scanGeneratorExpression(expression.right, context, state);
                }
                const rightContext = {...context, localValues: new Map(context.localValues)};
                const rightState = {yielded: false, throws: false};
                scanGeneratorExpression(expression.right, rightContext, rightState);
                if (rightState.yielded) state.yielded = true;
                if (context.localValues) {
                    const original = new Map(context.localValues);
                    context.localValues.clear();
                    for (const key of new Set([...original.keys(), ...rightContext.localValues.keys()])) {
                        const before = original.get(key);
                        const after = rightContext.localValues.get(key);
                        const same = before && after && before.valueKnown === after.valueKnown &&
                            before.value === after.value && before.truthiness === after.truthiness &&
                            before.nullish === after.nullish;
                        if (same) context.localValues.set(key, after);
                    }
                }
                return null;
            }
            case 'ConditionalExpression': {
                const testInfo = scanGeneratorExpression(expression.test, context, state);
                if (state.throws) return null;
                if (testInfo) {
                    if (testInfo.truthiness) {
                        return scanGeneratorExpression(expression.consequent, context, state);
                    }
                    return scanGeneratorExpression(expression.alternate, context, state);
                }
                const consequentContext = {...context, localValues: new Map(context.localValues)};
                const alternateContext = {...context, localValues: new Map(context.localValues)};
                const consequentState = {yielded: false, throws: false};
                const alternateState = {yielded: false, throws: false};
                scanGeneratorExpression(expression.consequent, consequentContext, consequentState);
                scanGeneratorExpression(expression.alternate, alternateContext, alternateState);
                if (consequentState.yielded || alternateState.yielded) state.yielded = true;
                if (consequentState.throws && alternateState.throws) state.throws = true;
                if (context.localValues) {
                    context.localValues.clear();
                    for (const key of new Set([
                        ...consequentContext.localValues.keys(),
                        ...alternateContext.localValues.keys(),
                    ])) {
                        const left = consequentContext.localValues.get(key);
                        const right = alternateContext.localValues.get(key);
                        const same = left && right && left.valueKnown === right.valueKnown &&
                            left.value === right.value && left.truthiness === right.truthiness &&
                            left.nullish === right.nullish;
                        if (same) context.localValues.set(key, left);
                    }
                }
                return null;
            }
            default:
                if (expressionCertainlyThrows(expression, context)) state.throws = true;
                return constantLocalInfo(expression, context);
        }
    };    const functionParametersCertainlyThrow = (fn, context) => {
        for (const param of fn.params || []) {
            if (!param) continue;
            if (param.type === 'AssignmentPattern') {
                if (expressionCertainlyThrows(param.right, context)) return true;
                if (param.left && (param.left.type === 'ObjectPattern' || param.left.type === 'ArrayPattern') &&
                    isDefinitelyNullishExpression(param.right, context)) return true;
                continue;
            }
            if (param.type === 'ObjectPattern' || param.type === 'ArrayPattern') return true;
        }
        return false;
    };
    const iteratorPropertyName = property => {
        if (!property || property.computed) return null;
        if (property.key && property.key.type === 'Identifier') return property.key.name;
        if (property.key && property.key.type === 'Literal' && typeof property.key.value === 'string') {
            return property.key.value;
        }
        return null;
    };
    const iteratorObjectProperty = (objectExpression, name) => {
        if (!objectExpression || objectExpression.type !== 'ObjectExpression') return null;
        const properties = objectExpression.properties || [];
        for (let index = properties.length - 1; index >= 0; index -= 1) {
            const property = properties[index];
            if (!property) return null;
            if (['SpreadElement', 'SpreadProperty', 'ExperimentalSpreadProperty'].includes(property.type)) {
                return null;
            }
            if (!['ObjectProperty', 'ObjectMethod', 'Property'].includes(property.type)) return null;
            if (property.computed) {
                const key = property.key;
                const symbolIterator = key && key.type === 'MemberExpression' && !key.computed &&
                    key.object && key.object.type === 'Identifier' && key.object.name === 'Symbol' &&
                    key.property && key.property.type === 'Identifier' && key.property.name === 'iterator';
                if (symbolIterator) continue;
                return null;
            }
            if (iteratorPropertyName(property) === name) {
                if (property.kind && property.kind !== 'init') return null;
                return property;
            }
        }
        return null;
    };
    const iteratorDoneTrueObject = expression => {
        if (!expression || expression.type !== 'ObjectExpression') return false;
        const doneProperty = iteratorObjectProperty(expression, 'done');
        return Boolean(doneProperty && (doneProperty.type === 'ObjectProperty' || doneProperty.type === 'Property') &&
            doneProperty.value && doneProperty.value.type === 'Literal' &&
            doneProperty.value.value === true);
    };
    const collectFunctionReturns = (fn, context) => {
        if (!fn || !fn.body) return {throws: false, returns: [], unknown: true};
        if (fn.body.type !== 'BlockStatement') {
            if (expressionCertainlyThrows(fn.body, context)) {
                return {throws: true, returns: [], unknown: false};
            }
            return {throws: false, returns: [fn.body], unknown: false};
        }
        const returns = [];
        for (const statement of fn.body.body || []) {
            if (!statement || statement.type === 'EmptyStatement') continue;
            if (statement.type === 'ThrowStatement') return {throws: true, returns: [], unknown: false};
            if (statement.type === 'VariableDeclaration') {
                for (const declaration of statement.declarations || []) {
                    if (!declaration) continue;
                    if (expressionCertainlyThrows(declaration.init, context)) {
                        return {throws: true, returns: [], unknown: false};
                    }
                    if (declaration.id && declaration.id.type === 'Identifier') {
                        let info;
                        if (declaration.init) {
                            info = constantLocalInfo(declaration.init, context);
                        } else if (statement.kind !== 'var' ||
                            !context.localValues.has(declaration.id.name)) {
                            info = infoFromConstantValue(undefined);
                        } else {
                            info = context.localValues.get(declaration.id.name);
                        }
                        if (isImmutableBinding(context, declaration.id.name)) continue;
                        if (info) context.localValues.set(declaration.id.name, info);
                        else context.localValues.delete(declaration.id.name);
                        if (declaration.id.name === 'undefined' && context.undefinedLexical) {
                            context.undefinedLexicalInitialized = true;
                        }
                    } else if (declaration.id) {
                        const info = declaration.init
                            ? constantLocalInfo(declaration.init, context) : null;
                        const patternState = {yielded: false, throws: false};
                        processPattern(declaration.id, info, context, patternState);
                        if (patternState.throws) {
                            return {throws: true, returns: [], unknown: false};
                        }
                    }
                }
                continue;
            }
            if (statement.type === 'ExpressionStatement') {
                if (expressionCertainlyThrows(statement.expression, context)) {
                    return {throws: true, returns: [], unknown: false};
                }
                return {throws: false, returns: [], unknown: true};
            }
            if (statement.type === 'ReturnStatement') {
                if (expressionCertainlyThrows(statement.argument, context)) {
                    return {throws: true, returns: [], unknown: false};
                }
                returns.push(statement.argument || null);
                return {throws: false, returns, unknown: false};
            }
            return {throws: false, returns: [], unknown: true};
        }
        return {throws: false, returns, unknown: false};
    };
    const nextFunctionBehavior = (fn, inheritedContext) => {
        if (!fn || !['FunctionExpression', 'ArrowFunctionExpression', 'FunctionDeclaration', 'ObjectMethod']
            .includes(fn.type) || fn.async || fn.generator) return 'other';
        const context = functionContext(fn, inheritedContext);
        if (functionParametersCertainlyThrow(fn, context)) return 'throws';
        const analysis = collectFunctionReturns(fn, context);
        if (analysis.throws) return 'throws';
        if (analysis.unknown || analysis.returns.length !== 1) return 'other';
        return iteratorDoneTrueObject(analysis.returns[0]) ? 'doneTrue' : 'other';
    };
    const applyGeneratorParameters = (fn, targetContext, callArgs) => {
        const args = Array.isArray(callArgs) ? callArgs : [];
        for (let paramIndex = 0; paramIndex < (fn.params || []).length; paramIndex += 1) {
            const param = (fn.params || [])[paramIndex];
            if (!param) continue;
            let argResult = {known: true, value: undefined};
            if (param.type === 'RestElement') {
                let known = true;
                const values = [];
                for (let index = paramIndex; index < args.length; index += 1) {
                    const item = args[index];
                    if (!item || !item.known) {
                        known = false;
                        continue;
                    }
                    values.push(item.value);
                }
                argResult = known ? {known: true, value: values} : {known: false};
            } else if (paramIndex < args.length && args[paramIndex]) {
                argResult = args[paramIndex];
            }
            if (param.type === 'Identifier') {
                if (argResult.known) {
                    targetContext.localValues.set(param.name,
                        infoFromConstantValue(argResult.value));
                } else {
                    targetContext.localValues.delete(param.name);
                }
            } else if (param.type === 'RestElement') {
                const target = param.argument;
                if (argResult.known) {
                    if (target && target.type === 'Identifier') {
                        targetContext.localValues.set(target.name,
                            infoFromConstantValue(argResult.value));
                    } else {
                        const paramState = {yielded: false, throws: false};
                        processPattern(target, infoFromConstantValue(argResult.value),
                            targetContext, paramState);
                        if (paramState.throws) return true;
                    }
                } else {
                    for (const name of collectPatternNames(target, [])) {
                        targetContext.localValues.delete(name);
                    }
                }
            } else {
                if (argResult.known) {
                    const paramState = {yielded: false, throws: false};
                    processPattern(param, infoFromConstantValue(argResult.value),
                        targetContext, paramState);
                    if (paramState.throws) return true;
                } else {
                    for (const name of collectPatternNames(param, [])) {
                        targetContext.localValues.delete(name);
                    }
                }
            }
        }
        return false;
    };
    const classifyGeneratorFunction = (fn, context, callArgs, preboundParameters = null) => {
        if (!fn.body) return 'custom';
        const generatorContext = {
            ...context,
            localValues: new Map(context.localValues || []),
            localBindingNames: new Set(context.localBindingNames || []),
            immutableNames: new Set(context.immutableNames || []),
        };
        const generatorOwnName = fn.type === 'FunctionExpression' && fn.id &&
            fn.id.type === 'Identifier' ? fn.id.name : null;
        const generatorLocalDeclared = new Set();
        for (const param of fn.params || []) {
            if (!param) continue;
            for (const name of collectPatternNames(param, [])) generatorLocalDeclared.add(name);
        }
        for (const statement of fn.body && fn.body.type === 'BlockStatement'
            ? fn.body.body || [] : []) {
            if (!statement) continue;
            if (statement.type === 'VariableDeclaration' && statement.kind !== 'var') {
                for (const declaration of statement.declarations || []) {
                    if (!declaration || !declaration.id) continue;
                    for (const name of collectPatternNames(declaration.id, [])) {
                        generatorContext.localBindingNames.add(name);
                        generatorLocalDeclared.add(name);
                    }
                }
            } else if (statement.type === 'ClassDeclaration' && statement.id &&
                statement.id.type === 'Identifier') {
                generatorContext.localBindingNames.add(statement.id.name);
                generatorLocalDeclared.add(statement.id.name);
            } else if (statement.type === 'FunctionDeclaration' && statement.id &&
                statement.id.type === 'Identifier') {
                generatorLocalDeclared.add(statement.id.name);
            } else if (statement.type === 'VariableDeclaration') {
                for (const declaration of statement.declarations || []) {
                    if (!declaration || !declaration.id) continue;
                    for (const name of collectPatternNames(declaration.id, [])) {
                        generatorLocalDeclared.add(name);
                    }
                }
            }
        }
        for (const name of generatorLocalDeclared) generatorContext.immutableNames.delete(name);
        if (generatorOwnName && !generatorLocalDeclared.has(generatorOwnName)) {
            generatorContext.localValues.set(generatorOwnName,
                makeConstantInfo(true, functionValueWithName(generatorOwnName), true, false));
            generatorContext.immutableNames.add(generatorOwnName);
        }
        if (preboundParameters) {
            for (const [name, info] of preboundParameters) {
                if (info) generatorContext.localValues.set(name, info);
                else generatorContext.localValues.delete(name);
            }
            for (const param of fn.params || []) {
                if (!param) continue;
                for (const name of collectPatternNames(param, [])) {
                    if (!preboundParameters.has(name)) generatorContext.localValues.delete(name);
                }
            }
        } else if (applyGeneratorParameters(fn, generatorContext, callArgs)) {
            return 'incompatible';
        }
        if (fn.body.type !== 'BlockStatement') {
            const state = {yielded: false, throws: false};
            scanGeneratorExpression(fn.body, generatorContext, state);
            if (state.throws) return state.yielded ? 'yieldThenThrow' : 'incompatible';
            return state.yielded ? 'custom' : 'empty';
        }
        let yielded = false;
        for (const statement of fn.body.body || []) {
            if (!statement || statement.type === 'EmptyStatement') continue;
            if (statement.type === 'ThrowStatement') {
                const state = {yielded: false, throws: false};
                scanGeneratorExpression(statement.argument, generatorContext, state);
                yielded = yielded || state.yielded;
                return yielded ? 'yieldThenThrow' : 'incompatible';
            }
            if (statement.type === 'VariableDeclaration') {
                for (const declaration of statement.declarations || []) {
                    if (!declaration) continue;
                    const state = {yielded: false, throws: false};
                    const initInfo = declaration.init
                        ? scanGeneratorExpression(declaration.init, generatorContext, state) : null;
                    yielded = yielded || state.yielded;
                    if (state.throws) return yielded ? 'yieldThenThrow' : 'incompatible';
                    if (declaration.id && declaration.id.type === 'Identifier') {
                        let info;
                        if (declaration.init) {
                            info = initInfo;
                        } else if (statement.kind !== 'var' ||
                            !generatorContext.localValues.has(declaration.id.name)) {
                            info = infoFromConstantValue(undefined);
                        } else {
                            info = generatorContext.localValues.get(declaration.id.name);
                        }
                        if (isImmutableBinding(generatorContext, declaration.id.name)) continue;
                        if (info) generatorContext.localValues.set(declaration.id.name, info);
                        else generatorContext.localValues.delete(declaration.id.name);
                        if (declaration.id.name === 'undefined' &&
                            generatorContext.undefinedLexical) {
                            generatorContext.undefinedLexicalInitialized = true;
                        }
                    } else if (declaration.id) {
                        const info = declaration.init ? initInfo : null;
                        const patternState = {yielded: false, throws: false};
                        processPattern(declaration.id, info, generatorContext, patternState);
                        yielded = yielded || patternState.yielded;
                        if (patternState.throws) {
                            return yielded ? 'yieldThenThrow' : 'incompatible';
                        }
                    }
                }
                continue;
            }
            if (statement.type === 'ExpressionStatement') {
                const state = {yielded: false, throws: false};
                scanGeneratorExpression(statement.expression, generatorContext, state);
                yielded = yielded || state.yielded;
                if (state.throws) return yielded ? 'yieldThenThrow' : 'incompatible';
                continue;
            }
            if (statement.type === 'IfStatement') {
                const testState = {yielded: false, throws: false};
                const testInfo = scanGeneratorExpression(statement.test, generatorContext, testState);
                yielded = yielded || testState.yielded;
                if (testState.throws) return yielded ? 'yieldThenThrow' : 'incompatible';
                if (testInfo && testInfo.valueKnown) {
                    const branch = testInfo.truthiness
                        ? statement.consequent : statement.alternate;
                    if (!branch || branch.type === 'EmptyStatement') continue;
                    if (branch.type === 'BlockStatement' &&
                        (branch.body || []).every(item => !item ||
                            item.type === 'EmptyStatement' || item.type === 'FunctionDeclaration')) {
                        continue;
                    }
                }
                return 'custom';
            }
            if (statement.type === 'ReturnStatement') {
                const argument = statement.argument;
                const delegateCall = argument && argument.type === 'YieldExpression' &&
                    argument.delegate && argument.argument &&
                    argument.argument.type === 'CallExpression'
                    ? argument.argument : null;
                const delegateCallee = delegateCall && delegateCall.callee &&
                    delegateCall.callee.type === 'MemberExpression' &&
                    !delegateCall.callee.computed &&
                    delegateCall.callee.property &&
                    delegateCall.callee.property.type === 'Identifier' &&
                    (delegateCall.callee.property.name === 'apply' ||
                        delegateCall.callee.property.name === 'call')
                    ? delegateCall.callee.object : null;
                if (delegateCallee && delegateCallee.type === 'FunctionExpression' &&
                    delegateCallee.generator && delegateCallee.body) {
                    const innerArgs = [];
                    const methodName = delegateCall.callee.property.name;
                    const argState = {yielded: false, throws: false};
                    if (methodName === 'call') {
                        for (const argument of (delegateCall.arguments || []).slice(1)) {
                            const info = scanGeneratorExpression(argument, generatorContext,
                                argState);
                            if (argState.throws) break;
                            innerArgs.push(info && info.valueKnown
                                ? {known: true, value: info.value} : {known: false});
                        }
                    } else if ((delegateCall.arguments || []).length >= 2) {
                        const applied = scanGeneratorExpression(delegateCall.arguments[1],
                            generatorContext, argState);
                        if (!argState.throws) {
                            if (applied && applied.valueKnown && Array.isArray(applied.value)) {
                                for (const item of applied.value) {
                                    innerArgs.push({known: true, value: item});
                                }
                            } else {
                                innerArgs.push({known: false});
                            }
                        }
                    }
                    yielded = yielded || argState.yielded;
                    if (argState.throws) return yielded ? 'yieldThenThrow' : 'incompatible';
                    const innerKind = classifyGeneratorFunction(delegateCallee,
                        generatorContext, innerArgs);
                    if (innerKind === 'empty') return yielded ? 'custom' : 'empty';
                    if (innerKind === 'custom') return 'custom';
                    if (innerKind === 'yieldThenThrow') return 'yieldThenThrow';
                    return yielded ? 'yieldThenThrow' : 'incompatible';
                }
                const state = {yielded: false, throws: false};
                scanGeneratorExpression(statement.argument, generatorContext, state);
                yielded = yielded || state.yielded;
                if (state.throws) return yielded ? 'yieldThenThrow' : 'incompatible';
                return yielded ? 'custom' : 'empty';
            }
            return 'custom';
        }
        return yielded ? 'custom' : 'empty';
    };
    const classifyIteratorFunction = (fn, inheritedContext, callArgs = null, preboundParameters = null) => {
        if (!fn || !['FunctionExpression', 'ArrowFunctionExpression', 'FunctionDeclaration']
            .includes(fn.type) || !fn.body) return 'custom';
        if (fn.async && !fn.generator) return 'incompatible';
        const context = functionContext(fn, inheritedContext);
        if (fn.generator) return classifyGeneratorFunction(fn, context, callArgs, preboundParameters);
        if (functionParametersCertainlyThrow(fn, context)) return 'incompatible';
        const analysis = collectFunctionReturns(fn, context);
        if (analysis.throws) return 'incompatible';
        if (analysis.unknown || analysis.returns.length === 0) return 'custom';
        for (const expression of analysis.returns) {
            const nextProperty = iteratorObjectProperty(expression, 'next');
            if (!nextProperty) return 'custom';
            const nextValue = nextProperty.type === 'ObjectProperty' || nextProperty.type === 'Property'
                ? nextProperty.value : nextProperty;
            const behavior = nextFunctionBehavior(nextValue, context);
            if (behavior === 'throws') return 'incompatible';
            if (behavior !== 'doneTrue') return 'custom';
        }
        return 'empty';
    };
    const iteratorSourceKind = (expression, scope, targetName, existingKind) => {
        if (!expression) return 'custom';
        if (expression.type === 'FunctionExpression' || expression.type === 'ArrowFunctionExpression' ||
            expression.type === 'FunctionDeclaration') {
            return classifyIteratorFunction(expression, {
                undefinedShadowed: Boolean(bindingScopeFor(scope, 'undefined')),
                strict: Boolean((scope && scope.strict) || functionBodyHasUseStrict(expression)),
            });
        }
        if (expression.type === 'MemberExpression') {
            if (iteratorMemberObjectName(expression) === targetName) return existingKind || 'custom';
            if (isArrayLikeIteratorMember(expression, scope)) return 'arrayLike';
            if (isIncompatibleIteratorMember(expression)) return 'incompatible';
            return 'custom';
        }
        if (expression.type === 'LogicalExpression') {
            if (iteratorMemberObjectName(expression.left) === targetName) {
                if (expression.operator === '&&') return iteratorSourceKind(expression.right, scope, targetName, existingKind);
                if (expression.operator === '||' || expression.operator === '??') {
                    if (existingKind) return existingKind;
                    return iteratorSourceKind(expression.right, scope, targetName, existingKind);
                }
            }
            const leftStatus = iteratorExpressionStatus(expression.left, scope);
            if (leftStatus.known) {
                if (expression.operator === '&&') {
                    return leftStatus.truthy
                        ? iteratorSourceKind(expression.right, scope, targetName, existingKind)
                        : iteratorSourceKind(expression.left, scope, targetName, existingKind);
                }
                if (expression.operator === '||') {
                    return leftStatus.truthy
                        ? iteratorSourceKind(expression.left, scope, targetName, existingKind)
                        : iteratorSourceKind(expression.right, scope, targetName, existingKind);
                }
                if (expression.operator === '??') {
                    return leftStatus.nullish
                        ? iteratorSourceKind(expression.right, scope, targetName, existingKind)
                        : iteratorSourceKind(expression.left, scope, targetName, existingKind);
                }
            }
            return 'custom';
        }
        if (expression.type === 'ConditionalExpression') {
            const test = iteratorTestResult(expression.test, scope);
            if (test === true) return iteratorSourceKind(expression.consequent, scope, targetName, existingKind);
            if (test === false) return iteratorSourceKind(expression.alternate, scope, targetName, existingKind);
            return 'custom';
        }
        return 'custom';
    };
    const iteratorAugmentationIsCallable = (expression, scope) => {
        if (!expression) return false;
        if (expression.type === 'FunctionExpression' || expression.type === 'ArrowFunctionExpression' ||
            expression.type === 'FunctionDeclaration') return true;
        if (expression.type === 'ConditionalExpression') {
            const test = iteratorTestResult(expression.test, scope);
            if (test === true) return iteratorAugmentationIsCallable(expression.consequent, scope);
            if (test === false) return iteratorAugmentationIsCallable(expression.alternate, scope);
            return iteratorAugmentationIsCallable(expression.consequent, scope) &&
                iteratorAugmentationIsCallable(expression.alternate, scope);
        }
        if (expression.type === 'LogicalExpression') {
            const rightCallable = iteratorAugmentationIsCallable(expression.right, scope);
            const leftStatus = iteratorExpressionStatus(expression.left, scope);
            if (leftStatus.known) {
                if (expression.operator === '&&') {
                    return leftStatus.truthy
                        ? rightCallable
                        : iteratorAugmentationIsCallable(expression.left, scope);
                }
                if (expression.operator === '||') {
                    return leftStatus.truthy
                        ? iteratorAugmentationIsCallable(expression.left, scope)
                        : rightCallable;
                }
                if (expression.operator === '??') {
                    return leftStatus.nullish
                        ? rightCallable
                        : iteratorAugmentationIsCallable(expression.left, scope);
                }
            }
            const leftIteratorName = iteratorMemberObjectName(expression.left);
            if (leftIteratorName) {
                const leftAugmented = isIteratorAugmented(scope, leftIteratorName);
                if (expression.operator === '&&') return leftAugmented && rightCallable;
                return leftAugmented || rightCallable;
            }
            const leftCallable = iteratorAugmentationIsCallable(expression.left, scope);
            if (expression.operator === '&&') return leftCallable && rightCallable;
            return leftCallable;
        }
        if (expression.type === 'Identifier') {
            const evaluated = tryEvaluate(expression, scope);
            if (evaluated.known) return typeof evaluated.value === 'function';
            return Boolean(lookupFunction(scope, expression.name));
        }
        if (expression.type === 'MemberExpression') {
            const iteratorName = iteratorMemberObjectName(expression);
            if (iteratorName) return isIteratorAugmented(scope, iteratorName);
            const iteratorKey = iteratorMemberObjectKey(expression);
            if (iteratorKey) {
                const status = iteratorKeyStatus(iteratorKey);
                if (status) return Boolean(status.known && (status.callable || status.native));
            }
            const evaluated = tryEvaluate(expression, scope);
            if (evaluated.known) return typeof evaluated.value === 'function';
            if (expression.computed && expression.property &&
                expression.property.type === 'MemberExpression' &&
                expression.property.object && expression.property.object.type === 'Identifier' &&
                expression.property.object.name === 'Symbol' &&
                expression.property.property && expression.property.property.type === 'Identifier' &&
                expression.property.property.name === 'iterator') {
                if (expression.object && (expression.object.type === 'ArrayExpression' ||
                    (expression.object.type === 'Literal' && typeof expression.object.value === 'string') ||
                    expression.object.type === 'TemplateLiteral')) {
                    const key = expression.object.type === 'ArrayExpression'
                        ? 'Array.prototype' : 'String.prototype';
                    return modifiedIteratorPrototypeMembers.has(key)
                        ? knownCallableIteratorMembers.has(key) : true;
                }
                if (expression.object && expression.object.type === 'MemberExpression' &&
                    expression.object.object && expression.object.object.type === 'Identifier' &&
                    ITERABLE_PROTOTYPE_OWNERS.has(expression.object.object.name) &&
                    expression.object.property && expression.object.property.type === 'Identifier' &&
                    expression.object.property.name === 'prototype') {
                    const key = expression.object.object.name + '.prototype';
                    return modifiedIteratorPrototypeMembers.has(key)
                        ? knownCallableIteratorMembers.has(key) : true;
                }
            }
            return false;
        }
        const evaluated = tryEvaluate(expression, scope);
        return evaluated.known && typeof evaluated.value === 'function';
    };
    const recordIteratorTargetAssigned = (scope, targetName, targetKey, rightExpression, callable) => {
        if (targetName) {
            if (callable) {
                const existingKind = isIteratorAugmented(scope, targetName)
                    ? getIteratorKind(scope, targetName) : null;
                const kind = iteratorSourceKind(rightExpression, scope, targetName, existingKind);
                markIteratorAugmented(scope, targetName, kind);
            } else {
                clearIteratorAugmented(scope, targetName);
                const descriptor = iteratorValueDescriptor(rightExpression, scope);
                setIteratorMemberValueStatus(
                    scope,
                    targetName,
                    descriptor ? {unknown: false, ...descriptor} : {unknown: true}
                );
            }
            return;
        }
        if (!targetKey) return;
        if (isIteratorPrototypeMemberKey(targetKey)) {
            modifiedIteratorPrototypeMembers.add(targetKey);
        }
        maybeCallableIteratorPrototypeMembers.delete(targetKey);
        if (callable) {
            knownCallableIteratorMembers.add(targetKey);
            knownIteratorMemberValues.delete(targetKey);
        } else {
            knownCallableIteratorMembers.delete(targetKey);
            const descriptor = iteratorValueDescriptor(rightExpression, scope);
            if (descriptor) knownIteratorMemberValues.set(targetKey, descriptor);
            else knownIteratorMemberValues.delete(targetKey);
        }
    };
    const logicalIteratorAssignmentMode = (currentStatus, operator) => {
        if (!currentStatus || !currentStatus.known) return 'maybe';
        if (operator === '||=') return currentStatus.truthy ? 'keep' : 'assign';
        if (operator === '&&=') return currentStatus.truthy ? 'assign' : 'keep';
        if (operator === '??=') return currentStatus.nullish ? 'assign' : 'keep';
        return 'maybe';
    };
    const applyLogicalIteratorAssignment = (
        scope, targetName, targetKey, operator, rightExpression, forcedMode = null
    ) => {
        if (!targetName && !targetKey) return;
        const currentStatus = targetName
            ? iteratorNameStatus(scope, targetName)
            : iteratorKeyStatus(targetKey);
        const mode = forcedMode || logicalIteratorAssignmentMode(currentStatus, operator);
        if (mode === 'keep') return;
        if (mode === 'maybe') {
            if (targetName) {
                clearIteratorAugmented(scope, targetName);
                setIteratorMemberValueStatus(scope, targetName, {unknown: true});
            } else if (targetKey) {
                if (isIteratorPrototypeMemberKey(targetKey)) {
                    modifiedIteratorPrototypeMembers.add(targetKey);
                }
                knownCallableIteratorMembers.delete(targetKey);
                knownIteratorMemberValues.delete(targetKey);
                maybeCallableIteratorPrototypeMembers.add(targetKey);
            }
            return;
        }
        const callable = iteratorAugmentationIsCallable(rightExpression, scope);
        recordIteratorTargetAssigned(scope, targetName, targetKey, rightExpression, callable);
    };
    const markThrowUpward = () => {
        if (tryThrowStack.length > 0) {
            tryThrowStack[tryThrowStack.length - 1].mayThrow = true;
        }
    };
    const replayThrow = () => markThrowUpward();

    const hasStylePayload = data => {
        if (Array.isArray(data)) return data.length > 0;
        return Boolean(data && typeof data === 'object' && Object.keys(data).length > 0);
    };
    const createScope = parent => ({ parent, vars: Object.create(null), functions: new Map(), strict: Boolean(parent && parent.strict) });
    const scopeEnv = scope => {
        const resolved = new Map();
        const chain = [];
        for (let current = scope; current; current = current.parent) chain.push(current);
        for (let index = chain.length - 1; index >= 0; index -= 1) {
            const vars = chain[index].vars;
            for (const key of Object.keys(vars)) resolved.set(key, vars[key]);
        }
        const env = Object.create(null);
        for (const [key, value] of resolved) {
            if (value === UNKNOWN) {
                Object.defineProperty(env, key, {
                    enumerable: true,
                    get() {
                        throw new Error(`Unknown dynamic value: ${key}`);
                    },
                });
            } else {
                env[key] = value;
            }
        }
        return env;
    };
    const mutationLog = [];
    const recordContainerMutation = (container, key, value) => {
        mutationLog.push({
            container,
            key,
            had: Object.prototype.hasOwnProperty.call(container, key),
            previous: container[key],
            arrayLength: Array.isArray(container) ? container.length : null,
        });
        container[key] = value;
    };
    const captureIteratorPrototypeState = () => ({
        knownCallable: new Set(knownCallableIteratorMembers),
        maybeCallable: new Set(maybeCallableIteratorPrototypeMembers),
        modified: new Set(modifiedIteratorPrototypeMembers),
        memberValues: new Map(knownIteratorMemberValues),
    });
    const restoreIteratorPrototypeStateExact = state => {
        knownCallableIteratorMembers.clear();
        for (const key of state.knownCallable) knownCallableIteratorMembers.add(key);
        maybeCallableIteratorPrototypeMembers.clear();
        for (const key of state.maybeCallable) maybeCallableIteratorPrototypeMembers.add(key);
        modifiedIteratorPrototypeMembers.clear();
        for (const key of state.modified) modifiedIteratorPrototypeMembers.add(key);
        knownIteratorMemberValues.clear();
        for (const [key, descriptor] of state.memberValues || []) {
            knownIteratorMemberValues.set(key, descriptor);
        }
    };
    const mergeBranchIteratorStates = (baseState, branchStates) => {
        const classify = (state, key) => {
            if (!state.modified.has(key)) return 'native';
            if (state.knownCallable.has(key)) return 'callable';
            if (state.maybeCallable.has(key)) return 'maybe';
            return 'noncallable';
        };
        const prototypeKeys = new Set();
        for (const state of branchStates) {
            for (const key of state.modified) prototypeKeys.add(key);
            for (const key of state.knownCallable) {
                if (isIteratorPrototypeMemberKey(key)) prototypeKeys.add(key);
            }
            for (const key of state.maybeCallable) {
                if (isIteratorPrototypeMemberKey(key)) prototypeKeys.add(key);
            }
        }
        knownCallableIteratorMembers.clear();
        maybeCallableIteratorPrototypeMembers.clear();
        modifiedIteratorPrototypeMembers.clear();
        const mergedCategories = new Map();
        for (const key of prototypeKeys) {
            if (!isIteratorPrototypeMemberKey(key)) continue;
            const categories = branchStates.map(state => classify(state, key));
            let merged;
            if (categories.every(category => category === 'native')) {
                merged = 'native';
            } else if (categories.every(category => category === 'callable')) {
                merged = 'callable';
            } else if (categories.every(category => category === 'noncallable')) {
                merged = 'noncallable';
            } else if (categories.every(category => category === 'maybe')) {
                merged = 'maybe';
            } else if (categories.every(category => category === 'native' || category === 'callable')) {
                merged = 'callable';
            } else {
                merged = 'maybe';
            }
            mergedCategories.set(key, merged);
            if (merged === 'callable') {
                modifiedIteratorPrototypeMembers.add(key);
                knownCallableIteratorMembers.add(key);
            } else if (merged === 'noncallable') {
                modifiedIteratorPrototypeMembers.add(key);
            } else if (merged === 'maybe') {
                modifiedIteratorPrototypeMembers.add(key);
                maybeCallableIteratorPrototypeMembers.add(key);
            }
        }
        for (const key of prototypeKeys) {
            if (!isIteratorPrototypeMemberKey(key)) continue;
            knownIteratorMemberValues.delete(key);
            if (mergedCategories.get(key) !== 'noncallable') continue;
            const descriptors = branchStates.map(state =>
                state.memberValues ? state.memberValues.get(key) : null);
            if (descriptors.every(Boolean) &&
                descriptors.every(descriptor =>
                    descriptor.truthy === descriptors[0].truthy &&
                    descriptor.nullish === descriptors[0].nullish &&
                    Object.is(descriptor.value, descriptors[0].value))) {
                knownIteratorMemberValues.set(key, descriptors[0]);
            }
        }
        if (branchStates.length > 0) {
            for (const key of branchStates[0].knownCallable) {
                if (isIteratorPrototypeMemberKey(key)) continue;
                if (branchStates.every(state => state.knownCallable.has(key))) {
                    knownCallableIteratorMembers.add(key);
                }
            }
        }
    };
    const snapshotScopeState = scope => {
        const snapshot = [];
        for (let current = scope; current; current = current.parent) {
            snapshot.push({
                scope: current,
                vars: Object.assign(Object.create(null), current.vars),
                functions: new Map(current.functions),
                iteratorAugmented: current.iteratorAugmented ? new Set(current.iteratorAugmented) : null,
                iteratorKinds: current.iteratorKinds ? new Map(current.iteratorKinds) : null,
                iteratorMemberValues: current.iteratorMemberValues
                    ? new Map(current.iteratorMemberValues) : null,
                generatorCallInfo: current.generatorCallInfo
                    ? new Map(current.generatorCallInfo) : null,
            });
        }
        return {
            scopes: snapshot,
            knownCallableIteratorMembers: new Set(knownCallableIteratorMembers),
            maybeCallableIteratorPrototypeMembers: new Set(maybeCallableIteratorPrototypeMembers),
            modifiedIteratorPrototypeMembers: new Set(modifiedIteratorPrototypeMembers),
            knownIteratorMemberValues: new Map(knownIteratorMemberValues),
            mutationCheckpoint: mutationLog.length,
            markerInvalidated,
        };
    };
    const restoreScopeState = (snapshot, options = {}) => {
        markerInvalidated = snapshot.markerInvalidated;
        if (!options.preserveIteratorPrototypeState) {
            const modifiedSurvivors = new Set();
            for (const key of snapshot.modifiedIteratorPrototypeMembers || []) {
                if (modifiedIteratorPrototypeMembers.has(key)) modifiedSurvivors.add(key);
            }
            modifiedIteratorPrototypeMembers.clear();
            for (const key of modifiedSurvivors) modifiedIteratorPrototypeMembers.add(key);
            const survivingCallables = new Set();
            const survivingMaybe = new Set();
            for (const key of snapshot.knownCallableIteratorMembers || []) {
                if (knownCallableIteratorMembers.has(key)) {
                    survivingCallables.add(key);
                } else if (isIteratorPrototypeMemberKey(key) &&
                    snapshot.modifiedIteratorPrototypeMembers &&
                    snapshot.modifiedIteratorPrototypeMembers.has(key)) {
                    survivingMaybe.add(key);
                }
            }
            for (const key of snapshot.maybeCallableIteratorPrototypeMembers || []) {
                if (isIteratorPrototypeMemberKey(key)) survivingMaybe.add(key);
            }
            knownCallableIteratorMembers.clear();
            for (const key of survivingCallables) knownCallableIteratorMembers.add(key);
            maybeCallableIteratorPrototypeMembers.clear();
            for (const key of survivingMaybe) maybeCallableIteratorPrototypeMembers.add(key);
            knownIteratorMemberValues.clear();
            for (const [key, descriptor] of snapshot.knownIteratorMemberValues || []) {
                knownIteratorMemberValues.set(key, descriptor);
            }
        }
        for (const item of snapshot.scopes) {
            for (const key of Object.keys(item.scope.vars)) {
                if (!Object.prototype.hasOwnProperty.call(item.vars, key)) delete item.scope.vars[key];
            }
            for (const key of Object.keys(item.vars)) item.scope.vars[key] = item.vars[key];
            item.scope.functions.clear();
            for (const [key, value] of item.functions) item.scope.functions.set(key, value);
            const currentAugmented = item.scope.iteratorAugmented;
            const currentKinds = item.scope.iteratorKinds;
            let nextAugmented = null;
            let nextKinds = null;
            if (item.iteratorAugmented) {
                for (const name of item.iteratorAugmented) {
                    if (currentAugmented && currentAugmented.has(name)) {
                        if (!nextAugmented) nextAugmented = new Set();
                        nextAugmented.add(name);
                        if (!nextKinds) nextKinds = new Map();
                        const kind = currentKinds && currentKinds.get(name);
                        nextKinds.set(name, normalizeIteratorKind(kind));
                    }
                }
            }
            if (nextAugmented) item.scope.iteratorAugmented = nextAugmented;
            else delete item.scope.iteratorAugmented;
            if (nextKinds) item.scope.iteratorKinds = nextKinds;
            else delete item.scope.iteratorKinds;
            if (item.iteratorMemberValues) {
                item.scope.iteratorMemberValues = new Map(item.iteratorMemberValues);
            } else {
                delete item.scope.iteratorMemberValues;
            }
            if (item.generatorCallInfo) {
                item.scope.generatorCallInfo = new Map(item.generatorCallInfo);
            } else {
                delete item.scope.generatorCallInfo;
            }
        }
        while (mutationLog.length > snapshot.mutationCheckpoint) {
            const mutation = mutationLog.pop();
            if (mutation.had) mutation.container[mutation.key] = mutation.previous;
            else delete mutation.container[mutation.key];
            if (mutation.arrayLength !== null) mutation.container.length = mutation.arrayLength;
        }
    };
    const collectSpeculativeAssignedNames = (node, names) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            for (const item of node) collectSpeculativeAssignedNames(item, names);
            return;
        }
        if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' ||
            node.type === 'ArrowFunctionExpression') return;
        if (node.type === 'AssignmentExpression' && node.left) {
            if (node.left.type === 'Identifier') {
                names.add(node.left.name);
            } else if (node.left.type === 'ObjectPattern' || node.left.type === 'ArrayPattern') {
                for (const name of collectPatternNames(node.left)) names.add(name);
            }
        } else if (node.type === 'UpdateExpression' && node.argument &&
            node.argument.type === 'Identifier') {
            names.add(node.argument.name);
        } else if (node.type === 'VariableDeclaration') {
            for (const declaration of node.declarations || []) {
                if (!declaration || !declaration.id) continue;
                for (const name of collectPatternNames(declaration.id)) names.add(name);
            }
        }
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'range' || key === 'start' ||
                key === 'end' || key === 'type') continue;
            collectSpeculativeAssignedNames(node[key], names);
        }
    };
    const scanSpeculative = (node, scope, varScope, cssFile) => {
        collectSpeculativeAssignedNames(node, uncertainValueNames);
        speculativeCallDepth += 1;
        try {
            return scan(node, scope, varScope, cssFile);
        } finally {
            speculativeCallDepth -= 1;
        }
    };
    const invalidateSpeculativeWrites = (node, scope) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            for (const item of node) invalidateSpeculativeWrites(item, scope);
            return;
        }
        if (
            node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' ||
            node.type === 'ArrowFunctionExpression'
        ) return;
        if (node.type === 'AssignmentExpression' && node.left && node.left.type === 'Identifier') {
            const target = assignmentTargetScope(scope, node.left.name);
            target.vars[node.left.name] = UNKNOWN;
            target.functions.delete(node.left.name);
        } else if (node.type === 'UpdateExpression' && node.argument && node.argument.type === 'Identifier') {
            const target = assignmentTargetScope(scope, node.argument.name);
            target.vars[node.argument.name] = UNKNOWN;
            target.functions.delete(node.argument.name);
        }
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
            const value = node[key];
            if (value && typeof value === 'object') invalidateSpeculativeWrites(value, scope);
        }
    };
    const tryEvaluate = (node, scope) => {
        try {
            return { known: true, value: staticEvaluate(node, scopeEnv(scope)) };
        } catch (error) {
            return { known: false };
        }
    };
    const stableSerialize = (value, seen = new Set()) => {
        if (value === UNKNOWN) return '?';
        if (value === undefined) return 'undefined';
        if (value === null) return 'null';
        if (typeof value === 'string') return JSON.stringify(value);
        if (typeof value === 'number' || typeof value === 'boolean') return String(value);
        if (Array.isArray(value)) {
            if (seen.has(value)) return '[cycle]';
            seen.add(value);
            const result = '[' + value.map(item => stableSerialize(item, seen)).join(',') + ']';
            seen.delete(value);
            return result;
        }
        if (typeof value === 'object') {
            if (seen.has(value)) return '[cycle]';
            seen.add(value);
            const result = '{' + Object.keys(value).sort()
                .map(key => `${key}:${stableSerialize(value[key], seen)}`)
                .join(',') + '}';
            seen.delete(value);
            return result;
        }
        return '?';
    };
    const scopeSnapshot = scope => {
        const resolved = new Map();
        const resolvedFunctions = new Map();
        const chain = [];
        for (let current = scope; current; current = current.parent) chain.push(current);
        for (let index = chain.length - 1; index >= 0; index -= 1) {
            const vars = chain[index].vars;
            for (const key of Object.keys(vars)) {
                resolvedFunctions.delete(key);
                resolved.set(key, vars[key]);
            }
            for (const [key, record] of chain[index].functions) {
                resolved.delete(key);
                resolvedFunctions.set(key, record && record.fn ? scanFunctionId(record.fn) : 0);
            }
        }
        const varPart = [...resolved].map(([key, value]) => `${key}=${stableSerialize(value)}`).join(';');
        const fnPart = [...resolvedFunctions].map(([key, id]) => `${key}:fn=${id}`).join(';');
        const augmentedPart = [];
        let scopeDepth = 0;
        for (let current = scope; current; current = current.parent, scopeDepth += 1) {
            if (current.iteratorAugmented && current.iteratorAugmented.size > 0) {
                const names = [...current.iteratorAugmented].sort().map(name =>
                    `${name}:${(current.iteratorKinds && current.iteratorKinds.get(name)) || 'custom'}`);
                augmentedPart.push(`#${scopeDepth}:${names.join(',')}`);
            }
            if (current.generatorCallInfo && current.generatorCallInfo.size > 0) {
                const names = [...current.generatorCallInfo.entries()].sort((left, right) =>
                    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0).map(([name, info]) => {
                    const argPart = ((info && info.args) || []).map(entry =>
                        entry && entry.known ? stableSerialize(entry.value) : '?').join(',');
                    const statePart = info && info.started
                        ? (info.done ? 'D' : 'S') + String(info.bodyIndex || 0)
                        : 'N';
                    return `${name}:${scanFunctionId(info && info.fn)}:${info && info.strict ? 's' : 'l'}[${argPart}]${statePart}`;
                });
                augmentedPart.push(`#gen${scopeDepth}:${names.join('|')}`);
            }
        }
        const augPart = augmentedPart.join(';');
        const modifiedPart = modifiedIteratorPrototypeMembers.size > 0
            ? '#modified:' + [...modifiedIteratorPrototypeMembers].sort().join(',') : '';
        return varPart + (varPart && fnPart ? ';' : '') + fnPart +
            (augPart ? (varPart || fnPart ? ';' : '') + 'aug=' + augPart : '') +
            (modifiedPart ? ';' + modifiedPart : '');
    };
    const lookupFunction = (scope, name) => {
        for (let current = scope; current; current = current.parent) {
            if (Object.prototype.hasOwnProperty.call(current.vars, name)) return null;
            if (current.functions.has(name)) return current.functions.get(name);
        }
        return null;
    };
    const identifierIsBound = (scope, name) => {
        for (let current = scope; current; current = current.parent) {
            if (Object.prototype.hasOwnProperty.call(current.vars, name)) return true;
            if (current.functions.has(name)) return true;
        }
        return false;
    };
    const isMarkerSetCssToHead = scope => {
        if (markerInvalidated) return false;
        for (let current = scope; current && current !== rootScope; current = current.parent) {
            if (Object.prototype.hasOwnProperty.call(current.vars, 'setCssToHead')) return false;
            if (current.functions.has('setCssToHead')) return false;
        }
        if (Object.prototype.hasOwnProperty.call(rootScope.vars, 'setCssToHead')) return false;
        return true;
    };
    const assignmentTargetScope = (scope, name) => {
        for (let current = scope; current; current = current.parent) {
            if (Object.prototype.hasOwnProperty.call(current.vars, name) || current.functions.has(name)) {
                return current;
            }
        }
        return rootScope;
    };
    const hoistVariables = (node, varScope) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            for (const item of node) hoistVariables(item, varScope);
            return;
        }
        if (
            node.type === 'FunctionDeclaration' ||
            node.type === 'FunctionExpression' ||
            node.type === 'ArrowFunctionExpression'
        ) return;
        if (node.type === 'VariableDeclaration' && (node.kind === 'var' || !node.kind)) {
            for (const declaration of node.declarations) {
                for (const name of collectPatternNames(declaration.id)) {
                    if (!Object.prototype.hasOwnProperty.call(varScope.vars, name)) {
                        varScope.vars[name] = undefined;
                    }
                }
            }
        }
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
            const value = node[key];
            if (value && typeof value === 'object') hoistVariables(value, varScope);
        }
    };
    const prepareStatements = (statements, scope) => {
        if (!Array.isArray(statements)) return;
        for (const statement of statements) {
            if (!statement) continue;
            if (
                statement.type === 'FunctionDeclaration' &&
                statement.id && statement.id.name
            ) {
                scope.functions.set(statement.id.name, { fn: statement, scope });
                delete scope.vars[statement.id.name];
                continue;
            }
            if (
                statement.type === 'VariableDeclaration' &&
                statement.kind && statement.kind !== 'var'
            ) {
                for (const declaration of statement.declarations) {
                    for (const name of collectPatternNames(declaration.id)) {
                        if (!Object.prototype.hasOwnProperty.call(scope.vars, name)) {
                            scope.vars[name] = UNKNOWN;
                        }
                    }
                }
            }
        }
    };
    const evaluateArguments = (args, scope) => {
        const entries = [];
        if (!Array.isArray(args)) {
            entries.unknownAll = true;
            return entries;
        }
        let unknownSpread = false;
        for (const arg of args) {
            if (!arg) continue;
            if (unknownSpread) {
                entries.push({ known: false });
                continue;
            }
            if (arg.type === 'SpreadElement') {
                const spread = tryEvaluate(arg.argument, scope);
                if (spread.known && Array.isArray(spread.value)) {
                    for (const item of spread.value) entries.push({ known: true, value: item });
                } else {
                    unknownSpread = true;
                    entries.push({ known: false });
                }
                continue;
            }
            entries.push(tryEvaluate(arg, scope));
        }
        return entries;
    };
    const bindParameters = (fn, argEntries, scope) => {
        const params = Array.isArray(fn.params) ? fn.params : [];
        const unknownAll = Boolean(argEntries && argEntries.unknownAll);
        const entries = Array.isArray(argEntries) ? argEntries : [];
        for (let index = 0; index < params.length; index += 1) {
            const param = params[index];
            const provided = index < entries.length;
            const entry = provided ? entries[index] : null;
            const known = !unknownAll && (!provided || Boolean(entry && entry.known));
            const value = unknownAll ? UNKNOWN : (provided ? (known ? entry.value : UNKNOWN) : undefined);
            if (param.type === 'Identifier') {
                scope.vars[param.name] = value;
                scope.functions.delete(param.name);
                continue;
            }
            if (param.type === 'AssignmentPattern' && param.left && param.left.type === 'Identifier') {
                let assigned = value;
                if (assigned === undefined) {
                    const defaultValue = tryEvaluate(param.right, scope);
                    assigned = defaultValue.known ? defaultValue.value : UNKNOWN;
                }
                scope.vars[param.left.name] = assigned;
                scope.functions.delete(param.left.name);
                continue;
            }
            if (param.type === 'RestElement' && param.argument && param.argument.type === 'Identifier') {
                if (unknownAll) {
                    scope.vars[param.argument.name] = UNKNOWN;
                } else {
                    const rest = [];
                    let hasUnknown = false;
                    for (let restIndex = index; restIndex < entries.length; restIndex += 1) {
                        const restEntry = entries[restIndex];
                        if (restEntry && restEntry.known) rest.push(restEntry.value);
                        else hasUnknown = true;
                    }
                    scope.vars[param.argument.name] = hasUnknown ? UNKNOWN : rest;
                }
                continue;
            }
            const patternNames = collectPatternNames(param);
            if (patternNames.length > 0) {
                for (const name of patternNames) {
                    scope.vars[name] = UNKNOWN;
                    scope.functions.delete(name);
                }
            }
        }
    };
    const callSiteIds = new WeakMap();
    let nextCallSiteId = 1;
    const callSiteId = node => {
        if (!node || typeof node !== 'object') return 0;
        if (!callSiteIds.has(node)) callSiteIds.set(node, nextCallSiteId++);
        return callSiteIds.get(node);
    };
    const loopCallGroups = new WeakMap();
    const loopCallBufferStack = [];
    let lastEmittedCallKey = null;
    const emitCallEntry = entry => {
        if (loopCallBufferStack.length > 0) {
            loopCallBufferStack[loopCallBufferStack.length - 1].calls.push(entry);
            return;
        }
        if (entry.key !== null && lastEmittedCallKey === entry.key) return;
        lastEmittedCallKey = entry.key;
        if (onCall) {
            try {
                onCall(entry.cssFile, entry.data);
            } catch (error) {
                if (warnDynamic) console.warn('Skipping dynamic setCssToHead call:', error.message);
            }
        }
    };
    const scanLoopIteration = (loopNode, scanBody) => {
        let group = loopCallGroups.get(loopNode);
        if (!group) {
            group = {lastKeys: null};
            loopCallGroups.set(loopNode, group);
        }
        const buffer = {calls: []};
        loopCallBufferStack.push(buffer);
        let result;
        try {
            result = scanBody();
        } finally {
            loopCallBufferStack.pop();
        }
        const keys = [];
        let comparable = true;
        for (const entry of buffer.calls) {
            if (typeof entry.key !== 'string') {
                comparable = false;
                break;
            }
            keys.push(entry.key);
        }
        const identical = comparable && Array.isArray(group.lastKeys) &&
            group.lastKeys.length === keys.length &&
            group.lastKeys.every((key, index) => key === keys[index]);
        if (!identical) {
            for (const entry of buffer.calls) emitCallEntry(entry);
            group.lastKeys = comparable ? keys : null;
        } else if (loopCallBufferStack.length > 0) {
            const outer = loopCallBufferStack[loopCallBufferStack.length - 1];
            for (const entry of buffer.calls) outer.calls.push(entry);
        }
        return result;
    };
    const recordCallData = (data, cssFile, callNode = null) => {
        if (speculativeCallDepth > 0) return;
        if (hasStylePayload(data)) found = true;
        let callKey = null;
        try {
            callKey = callSiteId(callNode) + '\u0000' + cssFile + '\u0000' + stableSerialize(data);
        } catch (error) {
            callKey = null;
        }
        const entry = {data, cssFile, key: callKey};
        if (loopCallBufferStack.length > 0) {
            loopCallBufferStack[loopCallBufferStack.length - 1].calls.push(entry);
            return;
        }
        emitCallEntry(entry);
    };
    const recordCall = (node, scope, cssFile) => {
        if (!node.arguments || node.arguments.length === 0) return;
        const result = tryEvaluate(node.arguments[0], scope);
        if (!result.known) {
            if (warnDynamic) console.warn('Skipping dynamic setCssToHead call:', 'Unknown dynamic stylesheet payload');
            return;
        }
        recordCallData(result.value, cssFile, node);
    };
    const scanFunction = (record, argEntries, cssFile) => {
        if (!record || !record.fn || !record.fn.body) return;
        if (record.fn.generator) return false;
        const fn = record.fn;
        const argKey = argEntries
            ? (argEntries.unknownAll ? 'unknown' : '[' + argEntries.map(entry =>
                entry.known ? stableSerialize(entry.value) : '?').join(',') + ']')
            : '[]';
        const invocationKey = `${cssFile}|${argKey}|${scopeSnapshot(record.scope)}`;
        const cache = speculativeCallDepth > 0 ? speculativeInvocationCache : invocationCache;
        let seen = cache.get(fn);
        if (!seen) {
            seen = new Map();
            cache.set(fn, seen);
        }
        if (seen.has(invocationKey)) {
            const cached = seen.get(invocationKey);
            if (!cached) return false;
            if (cached.mayThrow || cached.outcome === 'throw') replayThrow();
            for (const entry of cached.calls || []) {
                emitCallEntry({data: entry.data, cssFile: entry.cssFile, key: entry.key});
            }
            return cached.outcome === 'throw' ? 'throw' : false;
        }
        if (seen.size >= MAX_SCAN_INVOCATIONS_PER_FUNCTION) return false;
        if (activeCallDepth >= MAX_STATIC_CALL_DEPTH) return false;
        seen.set(invocationKey, false);
        const fnScope = createScope(record.scope);
        fnScope.strict = Boolean((record.scope && record.scope.strict) ||
            functionBodyHasUseStrict(fn));
        hoistVariables(fn.body, fnScope);
        bindParameters(fn, argEntries || [], fnScope);
        activeCallDepth += 1;
        const sentinel = {functionBoundary: true, mayThrow: false};
        const invocationBuffer = {calls: []};
        let bodyResult = false;
        loopCallBufferStack.push(invocationBuffer);
        tryThrowStack.push(sentinel);
        try {
            if (fn.body.type === 'BlockStatement') {
                prepareStatements(fn.body.body, fnScope);
                for (const statement of fn.body.body) {
                    const statementResult = scan(statement, fnScope, fnScope, cssFile);
                    if (statementResult) {
                        bodyResult = statementResult;
                        break;
                    }
                }
            } else {
                bodyResult = scan(fn.body, fnScope, fnScope, cssFile);
            }
        } finally {
            tryThrowStack.pop();
            loopCallBufferStack.pop();
            const definiteThrow = bodyResult === 'throw';
            const recordedCalls = invocationBuffer.calls.slice();
            seen.set(invocationKey, {
                outcome: definiteThrow ? 'throw' : 'normal',
                mayThrow: sentinel.mayThrow,
                calls: recordedCalls,
            });
            if (sentinel.mayThrow) markThrowUpward();
            for (const entry of recordedCalls) {
                emitCallEntry({data: entry.data, cssFile: entry.cssFile, key: entry.key});
            }
            activeCallDepth -= 1;
        }
        return bodyResult === 'throw' ? 'throw' : false;
    };
    const copyGeneratorVars = vars => {
        const copy = Object.create(null);
        for (const key of Object.keys(vars || {})) copy[key] = vars[key];
        return copy;
    };
    const resolveDirectGeneratorCall = (callNode, scope) => {
        if (!callNode || callNode.type !== 'CallExpression' || !callNode.callee) return null;
        const callee = callNode.callee;
        const args = Array.isArray(callNode.arguments) ? callNode.arguments : [];
        if (callee.type === 'FunctionExpression' && callee.generator) {
            return {fn: callee, recordScope: scope, callee, args};
        }
        if (callee.type === 'Identifier') {
            const record = lookupFunction(scope, callee.name);
            if (record && record.fn && record.fn.generator &&
                bindingScopeFor(scope, callee.name) === record.scope) {
                return {fn: record.fn, recordScope: record.scope, callee, args};
            }
        }
        return null;
    };
    const buildPendingGeneratorCall = (direct, scope, varScope, cssFile) => {
        const fn = direct.fn;
        const calleeResult = scan(direct.callee, scope, varScope, cssFile);
        if (calleeResult) return {result: calleeResult};
        const generatorCallArgs = [];
        let unknownSpread = false;
        for (const argument of direct.args || []) {
            if (!argument) {
                generatorCallArgs.push({known: false});
                continue;
            }
            const expression = argument.type === 'SpreadElement'
                ? argument.argument : argument;
            if (expression) {
                const expressionResult = scan(expression, scope, varScope, cssFile);
                if (expressionResult) return {result: expressionResult};
            }
            if (argument.type === 'SpreadElement') {
                let handled = false;
                if (!unknownSpread && expression) {
                    try {
                        const evaluated = tryEvaluate(expression, scope);
                        if (evaluated && evaluated.known &&
                            (Array.isArray(evaluated.value) ||
                                typeof evaluated.value === 'string')) {
                            const items = Array.isArray(evaluated.value)
                                ? evaluated.value : Array.from(evaluated.value);
                            for (const item of items) {
                                generatorCallArgs.push({known: true, value: item});
                            }
                            handled = true;
                        }
                    } catch (error) {
                        handled = false;
                    }
                }
                if (!handled) {
                    unknownSpread = true;
                    generatorCallArgs.push({known: false});
                }
                continue;
            }
            if (unknownSpread) {
                generatorCallArgs.push({known: false});
                continue;
            }
            try {
                const evaluated = tryEvaluate(argument, scope);
                if (evaluated && evaluated.known) {
                    generatorCallArgs.push({known: true, value: evaluated.value});
                } else {
                    generatorCallArgs.push({known: false});
                }
            } catch (error) {
                generatorCallArgs.push({known: false});
            }
        }
        const generatorStrict = Boolean((direct.recordScope && direct.recordScope.strict) ||
            functionBodyHasUseStrict(fn));
        const generatorUndefinedShadowed = Boolean(bindingScopeFor(scope, 'undefined'));
        const bindingContext = {
            localValues: new Map(),
            localBindingNames: new Set(),
            immutableNames: new Set(),
            strict: generatorStrict,
            undefinedShadowed: generatorUndefinedShadowed,
        };
        if (applyGeneratorParameters(fn, bindingContext, generatorCallArgs)) {
            return {result: 'throw'};
        }
        return {
            pending: {
                fn,
                args: generatorCallArgs,
                bindings: bindingContext.localValues,
                strict: generatorStrict,
                undefinedShadowed: generatorUndefinedShadowed,
                recordScope: direct.recordScope || scope,
                bodyIndex: 0,
                bodyVars: null,
                done: false,
                started: false,
            },
        };
    };
    const updatePendingGeneratorInfo = (owner, name, pending) => {
        if (!owner || !owner.generatorCallInfo) return;
        if (!owner.generatorCallInfo.has(name)) return;
        owner.generatorCallInfo.set(name, pending);
    };
    const advanceGeneratorInvocation = (pending, fallbackScope, varScope, cssFile) => {
        if (!pending || !pending.fn || !pending.fn.body ||
            pending.fn.body.type !== 'BlockStatement') {
            return {pending: {...pending, done: true}, result: false, suspended: false};
        }
        if (pending.done) return {pending, result: false, suspended: false};
        const fn = pending.fn;
        const statements = fn.body.body || [];
        const fnScope = createScope(pending.recordScope || fallbackScope);
        fnScope.strict = Boolean(pending.strict);
        hoistVariables(fn.body, fnScope);
        prepareStatements(statements, fnScope);
        if (Array.isArray(pending.args)) bindParameters(fn, pending.args, fnScope);
        if (pending.bindings && typeof pending.bindings.forEach === 'function') {
            for (const [name, info] of pending.bindings) {
                fnScope.vars[name] = info && info.valueKnown ? info.value : UNKNOWN;
                fnScope.functions.delete(name);
            }
        }
        if (pending.bodyVars) {
            for (const key of Object.keys(pending.bodyVars)) {
                fnScope.vars[key] = pending.bodyVars[key];
            }
        }
        if (fn.type === 'FunctionExpression' && fn.id && fn.id.type === 'Identifier') {
            const ownName = fn.id.name;
            const hoisted = collectHoistedNames(fn);
            let declared = hoisted.varNames.has(ownName) || hoisted.functionNames.has(ownName);
            for (const param of fn.params || []) {
                if (param && collectPatternNames(param).includes(ownName)) {
                    declared = true;
                    break;
                }
            }
            if (!declared) {
                for (const statement of statements) {
                    if (!statement) continue;
                    if (statement.type === 'VariableDeclaration' && statement.kind !== 'var') {
                        for (const declaration of statement.declarations || []) {
                            if (declaration && declaration.id &&
                                collectPatternNames(declaration.id).includes(ownName)) {
                                declared = true;
                                break;
                            }
                        }
                    } else if (statement.type === 'ClassDeclaration' && statement.id &&
                        statement.id.name === ownName) {
                        declared = true;
                    } else if (statement.type === 'FunctionDeclaration' && statement.id &&
                        statement.id.name === ownName) {
                        declared = true;
                    }
                    if (declared) break;
                }
            }
            if (!declared) {
                fnScope.vars[ownName] = functionValueWithName(ownName);
                fnScope.immutableBindings = new Set([ownName]);
            }
        }
        const stack = Array.isArray(pending.frames)
            ? pending.frames.map(frame => ({...frame}))
            : [{kind: 'statements', statements, index: 0, root: true}];
        const store = (result, suspended) => {
            const done = stack.length === 0;
            return {
                pending: {
                    ...pending,
                    frames: stack.map(frame => ({...frame})),
                    bodyIndex: Number.isInteger(pending.bodyIndex) ? pending.bodyIndex + 1 : 1,
                    bodyVars: copyGeneratorVars(fnScope.vars),
                    done,
                    started: true,
                },
                result,
                suspended,
            };
        };
        const throwOutcome = () => ({result: 'throw', suspended: false});
        const suspendedOutcome = () => ({result: false, suspended: true});
        const invalidateBinding = name => {
            const target = assignmentTargetScope(fnScope, name);
            target.vars[name] = UNKNOWN;
            target.functions.delete(name);
        };
        const assignBindingInfo = (id, init) => {
            if (!id) return;
            const names = id.type === 'Identifier' ? [id.name] : collectPatternNames(id);
            if (id.type === 'Identifier' && init) {
                const evaluated = tryEvaluate(init, fnScope);
                const target = assignmentTargetScope(fnScope, id.name);
                target.vars[id.name] = evaluated.known ? evaluated.value : UNKNOWN;
                target.functions.delete(id.name);
                return;
            }
            for (const name of names) invalidateBinding(name);
        };
        const pushStatementList = list => {
            if (Array.isArray(list) && list.length > 0) {
                stack.push({kind: 'statements', statements: list, index: 0});
            }
        };
        const scanPlain = (node, targetStack) => {
            if (!node) return {result: false, suspended: false};
            const scanned = scan(node, fnScope, fnScope, cssFile);
            if (scanned === 'throw') return throwOutcome();
            return {result: false, suspended: false, scanned};
        };
        const processExpression = (expression, targetStack) => {
            if (!expression) return {result: false, suspended: false};
            if (!expressionContainsYield(expression)) {
                const scanned = scan(expression, fnScope, fnScope, cssFile);
                if (scanned === 'throw') return throwOutcome();
                return {result: false, suspended: false};
            }
            switch (expression.type) {
                case 'YieldExpression': {
                    if (expression.argument) {
                        if (expressionContainsYield(expression.argument)) {
                            const inner = processExpression(expression.argument, targetStack);
                            if (inner.result === 'throw' || inner.suspended) return inner;
                        } else {
                            const scanned = scan(expression.argument, fnScope, fnScope, cssFile);
                            if (scanned === 'throw') return throwOutcome();
                        }
                    }
                    return suspendedOutcome();
                }
                case 'SpreadElement':
                    return expression.argument
                        ? processExpression(expression.argument, targetStack)
                        : {result: false, suspended: false};
                case 'SequenceExpression': {
                    const list = expression.expressions || [];
                    for (let index = 0; index < list.length; index += 1) {
                        const outcome = processExpression(list[index], targetStack);
                        if (outcome.result === 'throw' || outcome.suspended) {
                            if (outcome.suspended && index + 1 < list.length) {
                                targetStack.push({
                                    kind: 'expressions',
                                    expressions: list.slice(index + 1),
                                    index: 0,
                                });
                            }
                            return outcome;
                        }
                    }
                    return {result: false, suspended: false};
                }
                case 'AssignmentExpression': {
                    const left = expression.left;
                    if (left && left.type === 'MemberExpression') {
                        const leftOutcome = processExpression(left, targetStack);
                        if (leftOutcome.result === 'throw' || leftOutcome.suspended) {
                            return leftOutcome;
                        }
                    } else if (left && expressionContainsYield(left)) {
                        const leftOutcome = processExpression(left, targetStack);
                        if (leftOutcome.result === 'throw' || leftOutcome.suspended) {
                            return leftOutcome;
                        }
                    }
                    if (expression.right) {
                        const rightOutcome = processExpression(expression.right, targetStack);
                        if (rightOutcome.result === 'throw' || rightOutcome.suspended) {
                            if (rightOutcome.suspended && left) {
                                const names = left.type === 'Identifier' ? [left.name] :
                                    (['ObjectPattern', 'ArrayPattern'].includes(left.type)
                                        ? collectPatternNames(left) : []);
                                if (names.length > 0) {
                                    targetStack.push({kind: 'invalidate', names});
                                }
                            }
                            return rightOutcome;
                        }
                    }
                    if (left && left.type === 'Identifier') {
                        invalidateBinding(left.name);
                    } else if (left && ['ObjectPattern', 'ArrayPattern'].includes(left.type)) {
                        for (const name of collectPatternNames(left)) invalidateBinding(name);
                    }
                    return {result: false, suspended: false};
                }
                case 'ConditionalExpression': {
                    if (expression.test && expressionContainsYield(expression.test)) {
                        return processExpression(expression.test, targetStack);
                    }
                    if (expression.test) {
                        const scanned = scan(expression.test, fnScope, fnScope, cssFile);
                        if (scanned === 'throw') return throwOutcome();
                        const evaluated = tryEvaluate(expression.test, fnScope);
                        if (evaluated.known) {
                            const branch = evaluated.value
                                ? expression.consequent : expression.alternate;
                            return processExpression(branch, targetStack);
                        }
                    }
                    return {result: false, suspended: false};
                }
                case 'LogicalExpression': {
                    if (expression.left && expressionContainsYield(expression.left)) {
                        return processExpression(expression.left, targetStack);
                    }
                    if (expression.left) {
                        const scanned = scan(expression.left, fnScope, fnScope, cssFile);
                        if (scanned === 'throw') return throwOutcome();
                        const evaluated = tryEvaluate(expression.left, fnScope);
                        if (evaluated.known) {
                            const shortCircuit = expression.operator === '&&' ? !evaluated.value :
                                (expression.operator === '||' ? Boolean(evaluated.value) :
                                    (evaluated.value !== null && evaluated.value !== undefined));
                            if (shortCircuit) return {result: false, suspended: false};
                        }
                    }
                    return expression.right
                        ? processExpression(expression.right, targetStack)
                        : {result: false, suspended: false};
                }
                case 'BinaryExpression': {
                    const leftOutcome = processExpression(expression.left
                        ? expression.left : null, targetStack);
                    if (leftOutcome.result === 'throw' || leftOutcome.suspended) return leftOutcome;
                    return expression.right
                        ? processExpression(expression.right, targetStack)
                        : {result: false, suspended: false};
                }
                case 'UnaryExpression':
                case 'UpdateExpression':
                case 'AwaitExpression':
                    return expression.argument
                        ? processExpression(expression.argument, targetStack)
                        : {result: false, suspended: false};
                case 'MemberExpression': {
                    const objectOutcome = expression.object
                        ? processExpression(expression.object, targetStack)
                        : {result: false, suspended: false};
                    if (objectOutcome.result === 'throw' || objectOutcome.suspended) {
                        return objectOutcome;
                    }
                    if (expression.computed && expression.property) {
                        return processExpression(expression.property, targetStack);
                    }
                    return {result: false, suspended: false};
                }
                case 'CallExpression':
                case 'NewExpression': {
                    const callee = expression.callee;
                    if (callee && expressionContainsYield(callee)) {
                        const calleeOutcome = processExpression(callee, targetStack);
                        if (calleeOutcome.result === 'throw' || calleeOutcome.suspended) {
                            return calleeOutcome;
                        }
                    } else if (callee && callee.type !== 'Identifier') {
                        const calleeOutcome = scanPlain(callee, targetStack);
                        if (calleeOutcome.result === 'throw') return calleeOutcome;
                    }
                    const args = expression.arguments || [];
                    for (let index = 0; index < args.length; index += 1) {
                        const argument = args[index];
                        if (!argument) continue;
                        if (!expressionContainsYield(argument)) {
                            const scanned = scan(argument, fnScope, fnScope, cssFile);
                            if (scanned === 'throw') return throwOutcome();
                            continue;
                        }
                        const argOutcome = processExpression(argument, targetStack);
                        if (argOutcome.result === 'throw' || argOutcome.suspended) {
                            if (argOutcome.suspended && index + 1 < args.length) {
                                targetStack.push({
                                    kind: 'expressions',
                                    expressions: args.slice(index + 1).map(item =>
                                        item && item.type === 'SpreadElement' ? item.argument : item),
                                    index: 0,
                                });
                            }
                            return argOutcome;
                        }
                    }
                    return {result: false, suspended: false};
                }
                case 'ArrayExpression': {
                    const elements = expression.elements || [];
                    for (let index = 0; index < elements.length; index += 1) {
                        const element = elements[index];
                        if (!element) continue;
                        if (!expressionContainsYield(element)) {
                            const scanned = scan(element, fnScope, fnScope, cssFile);
                            if (scanned === 'throw') return throwOutcome();
                            continue;
                        }
                        const elementOutcome = processExpression(element, targetStack);
                        if (elementOutcome.result === 'throw' || elementOutcome.suspended) {
                            if (elementOutcome.suspended && index + 1 < elements.length) {
                                targetStack.push({
                                    kind: 'expressions',
                                    expressions: elements.slice(index + 1).filter(Boolean),
                                    index: 0,
                                });
                            }
                            return elementOutcome;
                        }
                    }
                    return {result: false, suspended: false};
                }
                case 'ObjectExpression': {
                    for (const property of expression.properties || []) {
                        if (!property) continue;
                        if (property.type === 'SpreadElement') {
                            const argOutcome = property.argument
                                ? processExpression(property.argument, targetStack)
                                : {result: false, suspended: false};
                            if (argOutcome.result === 'throw' || argOutcome.suspended) {
                                return argOutcome;
                            }
                            continue;
                        }
                        if (property.computed && property.key) {
                            const keyOutcome = processExpression(property.key, targetStack);
                            if (keyOutcome.result === 'throw' || keyOutcome.suspended) {
                                return keyOutcome;
                            }
                        }
                        if (property.value) {
                            const valueOutcome = processExpression(property.value, targetStack);
                            if (valueOutcome.result === 'throw' || valueOutcome.suspended) {
                                return valueOutcome;
                            }
                        }
                    }
                    return {result: false, suspended: false};
                }
                case 'TemplateLiteral': {
                    const expressions = expression.expressions || [];
                    for (let index = 0; index < expressions.length; index += 1) {
                        const itemOutcome = processExpression(expressions[index], targetStack);
                        if (itemOutcome.result === 'throw' || itemOutcome.suspended) {
                            if (itemOutcome.suspended && index + 1 < expressions.length) {
                                targetStack.push({
                                    kind: 'expressions',
                                    expressions: expressions.slice(index + 1),
                                    index: 0,
                                });
                            }
                            return itemOutcome;
                        }
                    }
                    return {result: false, suspended: false};
                }
                case 'TaggedTemplateExpression': {
                    if (expression.tag) {
                        const tagOutcome = processExpression(expression.tag, targetStack);
                        if (tagOutcome.result === 'throw' || tagOutcome.suspended) return tagOutcome;
                    }
                    if (expression.quasi) {
                        return processExpression(expression.quasi, targetStack);
                    }
                    return {result: false, suspended: false};
                }
                default:
                    return {result: false, suspended: false};
            }
        };
        const processStatement = (statement, targetStack) => {
            if (!statement) return {result: false, suspended: false};
            if (!expressionContainsYield(statement)) {
                const scanned = scan(statement, fnScope, fnScope, cssFile);
                if (scanned === 'throw') return throwOutcome();
                if (scanned === true || isTerminalResult(scanned)) {
                    return {result: false, suspended: false, terminal: true};
                }
                if (isJumpResult(scanned)) {
                    return {result: false, suspended: false, jump: scanned};
                }
                return {result: false, suspended: false};
            }
            switch (statement.type) {
                case 'ExpressionStatement':
                    return processExpression(statement.expression, targetStack);
                case 'BlockStatement':
                    pushStatementList(statement.body || []);
                    return {result: false, suspended: false};
                case 'VariableDeclaration': {
                    for (const declaration of statement.declarations || []) {
                        if (!declaration) continue;
                        if (declaration.init && expressionContainsYield(declaration.init)) {
                            const outcome = processExpression(declaration.init, targetStack);
                            if (outcome.result === 'throw' || outcome.suspended) {
                                if (outcome.suspended) {
                                    const names = declaration.id
                                        ? collectPatternNames(declaration.id) : [];
                                    if (names.length > 0) {
                                        targetStack.push({kind: 'invalidate', names});
                                    }
                                }
                                return outcome;
                            }
                            assignBindingInfo(declaration.id, declaration.init);
                        } else if (declaration.init) {
                            const scanned = scan(declaration.init, fnScope, fnScope, cssFile);
                            if (scanned === 'throw') return throwOutcome();
                            assignBindingInfo(declaration.id, declaration.init);
                        }
                    }
                    return {result: false, suspended: false};
                }
                case 'IfStatement': {
                    if (expressionContainsYield(statement.test)) {
                        const testOutcome = processExpression(statement.test, targetStack);
                        if (testOutcome.result === 'throw' || testOutcome.suspended) {
                            return testOutcome;
                        }
                        return {result: false, suspended: false};
                    }
                    const scanned = scan(statement.test, fnScope, fnScope, cssFile);
                    if (scanned === 'throw') return throwOutcome();
                    const condition = evaluateKnownCondition(statement.test, scopeEnv(fnScope));
                    if (!condition.known) return {result: false, suspended: false};
                    const branch = condition.value ? statement.consequent : statement.alternate;
                    if (!branch) return {result: false, suspended: false};
                    if (branch.type === 'BlockStatement') {
                        pushStatementList(branch.body || []);
                    } else {
                        targetStack.push({kind: 'statements', statements: [branch], index: 0});
                    }
                    return {result: false, suspended: false};
                }
                case 'ReturnStatement':
                case 'ThrowStatement': {
                    if (statement.argument) {
                        if (expressionContainsYield(statement.argument)) {
                            const outcome = processExpression(statement.argument, targetStack);
                            if (outcome.result === 'throw') return outcome;
                            targetStack.length = 0;
                            if (outcome.suspended) return suspendedOutcome();
                            return statement.type === 'ThrowStatement'
                                ? throwOutcome()
                                : {result: false, suspended: false, terminal: true};
                        }
                        const scanned = scan(statement.argument, fnScope, fnScope, cssFile);
                        if (scanned === 'throw') return throwOutcome();
                    }
                    targetStack.length = 0;
                    return statement.type === 'ThrowStatement'
                        ? throwOutcome()
                        : {result: false, suspended: false, terminal: true};
                }
                case 'ForStatement': {
                    if (statement.init) {
                        if (statement.init.type === 'VariableDeclaration' ||
                            !expressionContainsYield(statement.init)) {
                            const initOutcome = statement.init.type === 'VariableDeclaration' &&
                                expressionContainsYield(statement.init)
                                ? processStatement(statement.init, targetStack)
                                : scanPlain(statement.init, targetStack);
                            if (initOutcome.result === 'throw' || initOutcome.suspended) {
                                if (initOutcome.result === 'throw') return initOutcome;
                                return initOutcome;
                            }
                        } else {
                            const initOutcome = processExpression(statement.init, targetStack);
                            if (initOutcome.result === 'throw' || initOutcome.suspended) {
                                return initOutcome;
                            }
                        }
                    }
                    targetStack.push({
                        kind: 'loop', loopType: 'for', node: statement,
                        phase: 'test', iterations: 0,
                    });
                    return {result: false, suspended: false};
                }
                case 'WhileStatement': {
                    targetStack.push({
                        kind: 'loop', loopType: 'while', node: statement,
                        phase: 'test', iterations: 0,
                    });
                    return {result: false, suspended: false};
                }
                case 'DoWhileStatement': {
                    targetStack.push({
                        kind: 'loop', loopType: 'do', node: statement,
                        phase: 'body', iterations: 0,
                    });
                    return {result: false, suspended: false};
                }
                case 'BreakStatement':
                    return {
                        result: false, suspended: false,
                        jump: statement.label ? 'break:' + statement.label.name : 'break',
                    };
                case 'ContinueStatement':
                    return {
                        result: false, suspended: false,
                        jump: statement.label ? 'continue:' + statement.label.name : 'continue',
                    };
                case 'LabeledStatement': {
                    if (statement.body) {
                        targetStack.push({
                            kind: 'statements', statements: [statement.body], index: 0,
                        });
                    }
                    return {result: false, suspended: false};
                }
                case 'TryStatement': {
                    if (statement.finalizer) {
                        targetStack.push({
                            kind: 'statements',
                            statements: statement.finalizer.body || [],
                            index: 0,
                        });
                    }
                    if (statement.block) {
                        targetStack.push({
                            kind: 'statements',
                            statements: statement.block.body || [],
                            index: 0,
                        });
                    }
                    return {result: false, suspended: false};
                }
                default:
                    return {result: false, suspended: false};
            }
        };
        const pushLoopBody = frame => {
            const loopNode = frame.node;
            frame.iterations = (frame.iterations || 0) + 1;
            if (frame.iterations > MAX_STATIC_LOOP_ITERATIONS) {
                return false;
            }
            if (!loopNode || !loopNode.body) return true;
            if (loopNode.body.type === 'BlockStatement') {
                pushStatementList(loopNode.body.body || []);
            } else {
                stack.push({kind: 'statements', statements: [loopNode.body], index: 0});
            }
            return true;
        };
        while (stack.length > 0) {
            const frame = stack[stack.length - 1];
            if (frame.kind === 'invalidate') {
                stack.pop();
                for (const name of frame.names || []) invalidateBinding(name);
                continue;
            }
            if (frame.kind === 'expressions') {
                if (!Array.isArray(frame.expressions) ||
                    frame.index >= frame.expressions.length) {
                    stack.pop();
                    continue;
                }
                const expression = frame.expressions[frame.index];
                frame.index += 1;
                const outcome = processExpression(expression, stack);
                if (outcome.result === 'throw') return store('throw', false);
                if (outcome.suspended) return store(false, true);
                continue;
            }
            if (frame.kind === 'statements') {
                if (!Array.isArray(frame.statements) ||
                    frame.index >= frame.statements.length) {
                    stack.pop();
                    continue;
                }
                const statement = frame.statements[frame.index];
                frame.index += 1;
                const outcome = processStatement(statement, stack);
                if (outcome.result === 'throw') return store('throw', false);
                if (outcome.suspended) return store(false, true);
                if (outcome.terminal) {
                    stack.length = 0;
                    continue;
                }
                if (outcome.jump) {
                    const jump = String(outcome.jump);
                    if (jump.startsWith('break')) {
                        while (stack.length > 0 && stack[stack.length - 1].kind !== 'loop') {
                            stack.pop();
                        }
                        if (stack.length > 0 && stack[stack.length - 1].kind === 'loop') {
                            stack.pop();
                        }
                    } else if (jump.startsWith('continue')) {
                        while (stack.length > 0 && stack[stack.length - 1].kind !== 'loop') {
                            stack.pop();
                        }
                        if (stack.length > 0 && stack[stack.length - 1].kind === 'loop') {
                            const loopFrame = stack[stack.length - 1];
                            if (loopFrame.loopType === 'for') loopFrame.phase = 'afterBody';
                            else if (loopFrame.loopType === 'do') loopFrame.phase = 'afterBody';
                            else loopFrame.phase = 'test';
                        }
                    }
                }
                continue;
            }
            if (frame.kind === 'loop') {
                const loopNode = frame.node;
                if (!loopNode) {
                    stack.pop();
                    continue;
                }
                if (frame.loopType === 'for') {
                    if (frame.phase === 'afterBody') {
                        if (loopNode.update) {
                            if (expressionContainsYield(loopNode.update)) {
                                const updateOutcome = processExpression(loopNode.update, stack);
                                if (updateOutcome.result === 'throw') return store('throw', false);
                                if (updateOutcome.suspended) return store(false, true);
                            } else {
                                const updateResult = scan(loopNode.update, fnScope, fnScope, cssFile);
                                if (updateResult === 'throw') return store('throw', false);
                            }
                        }
                        frame.phase = 'test';
                        continue;
                    }
                    const testNode = loopNode.test;
                    if (testNode) {
                        if (expressionContainsYield(testNode)) {
                            stack.pop();
                            continue;
                        }
                        const testResult = scan(testNode, fnScope, fnScope, cssFile);
                        if (testResult === 'throw') return store('throw', false);
                        const condition = evaluateKnownCondition(testNode, scopeEnv(fnScope));
                        if (!condition.known || !condition.value) {
                            stack.pop();
                            continue;
                        }
                    }
                    frame.phase = 'afterBody';
                    if (!pushLoopBody(frame)) {
                        stack.pop();
                    }
                    continue;
                }
                if (frame.loopType === 'while') {
                    if (frame.phase === 'afterBody') {
                        frame.phase = 'test';
                        continue;
                    }
                    const testNode = loopNode.test;
                    if (testNode) {
                        if (expressionContainsYield(testNode)) {
                            stack.pop();
                            continue;
                        }
                        const testResult = scan(testNode, fnScope, fnScope, cssFile);
                        if (testResult === 'throw') return store('throw', false);
                        const condition = evaluateKnownCondition(testNode, scopeEnv(fnScope));
                        if (!condition.known || !condition.value) {
                            stack.pop();
                            continue;
                        }
                    }
                    frame.phase = 'afterBody';
                    if (!pushLoopBody(frame)) {
                        stack.pop();
                    }
                    continue;
                }
                if (frame.loopType === 'do') {
                    if (frame.phase === 'body') {
                        frame.phase = 'afterBody';
                        if (!pushLoopBody(frame)) {
                            stack.pop();
                        }
                        continue;
                    }
                    const testNode = loopNode.test;
                    if (testNode) {
                        if (expressionContainsYield(testNode)) {
                            stack.pop();
                            continue;
                        }
                        const testResult = scan(testNode, fnScope, fnScope, cssFile);
                        if (testResult === 'throw') return store('throw', false);
                        const condition = evaluateKnownCondition(testNode, scopeEnv(fnScope));
                        if (!condition.known || !condition.value) {
                            stack.pop();
                            continue;
                        }
                    }
                    frame.phase = 'afterBody';
                    if (!pushLoopBody(frame)) {
                        stack.pop();
                    }
                    continue;
                }
                stack.pop();
                continue;
            }
            stack.pop();
        }
        return store(false, false);
    };
    const drainGeneratorInvocation = (owner, name, pending, fallbackScope, varScope, cssFile) => {
        let current = pending;
        let result = false;
        let guard = 0;
        while (current && !current.done && guard < MAX_STATIC_LOOP_ITERATIONS) {
            guard += 1;
            const advance = advanceGeneratorInvocation(current, fallbackScope, varScope, cssFile);
            current = advance.pending;
            result = advance.result;
            updatePendingGeneratorInfo(owner, name, current);
            if (result === 'throw') break;
            if (!advance.suspended) break;
        }
        return {pending: current, result};
    };
    const closePendingGenerator = (owner, name, pending) => {
        if (!pending) return pending;
        const statements = pending.fn && pending.fn.body && Array.isArray(pending.fn.body.body)
            ? pending.fn.body.body.length : 0;
        const closed = {
            ...pending,
            frames: [],
            bodyIndex: Number.isInteger(pending.bodyIndex) ? pending.bodyIndex + 1 : 1,
            done: true,
            started: true,
        };
        updatePendingGeneratorInfo(owner, name, closed);
        return closed;
    };
    const scanCall = (node, scope, varScope, cssFile) => {
        const callee = node.callee;
        const args = Array.isArray(node.arguments) ? node.arguments : [];
        if (
            callee && callee.type === 'Identifier' && callee.name === 'setCssToHead' &&
            isMarkerSetCssToHead(scope)
        ) {
            recordCall(node, scope, cssFile);
            for (const arg of args) {
                const argResult = scan(arg, scope, varScope, cssFile);
                if (argResult) return argResult;
            }
            return false;
        }
        if (
            callee && callee.type === 'MemberExpression' &&
            callee.object && callee.object.type === 'Identifier' &&
            callee.object.name === 'setCssToHead' &&
            callee.property && callee.property.type === 'Identifier' &&
            (callee.property.name === 'call' || callee.property.name === 'apply') &&
            isMarkerSetCssToHead(scope)
        ) {
            if (callee.property.name === 'call' && args.length > 1) {
                const result = tryEvaluate(args[1], scope);
                if (result.known) recordCallData(result.value, cssFile, node);
            } else if (callee.property.name === 'apply' && args.length > 1) {
                const applied = tryEvaluate(args[1], scope);
                if (applied.known && Array.isArray(applied.value) && applied.value.length > 0) {
                    recordCallData(applied.value[0], cssFile, node);
                }
            }
            for (const arg of args) {
                const argResult = scan(arg, scope, varScope, cssFile);
                if (argResult) return argResult;
            }
            return false;
        }
        if (callee && callee.type === 'MemberExpression' && !callee.computed &&
            callee.object && callee.object.type === 'CallExpression' &&
            callee.property && callee.property.type === 'Identifier' &&
            callee.property.name === 'next') {
            const direct = resolveDirectGeneratorCall(callee.object, scope);
            if (direct) {
                const created = buildPendingGeneratorCall(direct, scope, varScope, cssFile);
                if (created.result) return created.result;
                for (const arg of args) {
                    const argResult = scan(arg, scope, varScope, cssFile);
                    if (argResult) return argResult;
                }
                const advance = advanceGeneratorInvocation(created.pending, scope,
                    varScope, cssFile);
                if (advance.result === 'throw') return 'throw';
                return false;
            }
        }
        let record = null;
        let memberKind = null;
        if (callee && (callee.type === 'FunctionExpression' || callee.type === 'ArrowFunctionExpression')) {
            record = { fn: callee, scope };
        } else if (callee && callee.type === 'Identifier') {
            record = lookupFunction(scope, callee.name);
        } else if (
            callee && callee.type === 'MemberExpression' &&
            callee.property && callee.property.type === 'Identifier' &&
            (callee.property.name === 'call' || callee.property.name === 'apply')
        ) {
            memberKind = callee.property.name;
            if (callee.object && (callee.object.type === 'FunctionExpression' || callee.object.type === 'ArrowFunctionExpression')) {
                record = { fn: callee.object, scope };
            } else if (callee.object && callee.object.type === 'Identifier') {
                record = lookupFunction(scope, callee.object.name);
            }
        }
        let pendingNextInfo = null;
        if (callee && callee.type === 'MemberExpression' && !callee.computed &&
            callee.object && callee.object.type === 'Identifier' &&
            callee.property && callee.property.type === 'Identifier' &&
            callee.property.name === 'next') {
            const owner = bindingScopeFor(scope, callee.object.name);
            if (owner && owner.generatorCallInfo && owner.generatorCallInfo.has(callee.object.name)) {
                pendingNextInfo = {
                    owner,
                    name: callee.object.name,
                    pending: owner.generatorCallInfo.get(callee.object.name),
                };
            }
        }
        const evaluateScannedArgument = (argument, entries) => {
            if (!argument) return;
            if (argument.type === 'SpreadElement') {
                if (entries.unknownSpread) {
                    entries.push({known: false});
                    return;
                }
                const spread = tryEvaluate(argument.argument, scope);
                if (spread.known && Array.isArray(spread.value)) {
                    for (const item of spread.value) entries.push({known: true, value: item});
                } else {
                    entries.unknownSpread = true;
                    entries.push({known: false});
                }
                return;
            }
            if (entries.unknownSpread) {
                entries.push({known: false});
                return;
            }
            entries.push(tryEvaluate(argument, scope));
        };
        const calleeResult = scan(callee, scope, varScope, cssFile);
        if (calleeResult) return calleeResult;
        const collectedArgs = [];
        const memberRawEntries = [];
        for (let index = 0; index < args.length; index += 1) {
            const arg = args[index];
            const argResult = scan(arg, scope, varScope, cssFile);
            if (argResult) return argResult;
            if (!record) continue;
            if (memberKind === 'call') {
                if (index >= 1) evaluateScannedArgument(arg, memberRawEntries);
            } else if (memberKind === 'apply') {
                if (index === 1) {
                    if (arg && arg.type === 'SpreadElement') {
                        memberRawEntries.push({known: false});
                    } else {
                        memberRawEntries.push(tryEvaluate(arg, scope));
                    }
                }
            } else {
                evaluateScannedArgument(arg, collectedArgs);
            }
        }
        if (pendingNextInfo) {
            const pending = pendingNextInfo.pending;
            if (pending && !pending.done) {
                const advance = advanceGeneratorInvocation(pending, scope, varScope, cssFile);
                updatePendingGeneratorInfo(pendingNextInfo.owner, pendingNextInfo.name,
                    advance.pending);
                if (advance.result === 'throw') return 'throw';
            }
            return false;
        }
        if (!record) return false;
        if (record.fn && record.fn.generator) return false;
        let argEntries;
        if (memberKind === 'call') {
            argEntries = memberRawEntries;
        } else if (memberKind === 'apply') {
            const applied = args.length > 1 ? memberRawEntries[0] : {known: true, value: []};
            if (applied && applied.known && Array.isArray(applied.value)) {
                argEntries = applied.value.map(entry => ({known: true, value: entry}));
            } else {
                argEntries = [];
                argEntries.unknownAll = true;
            }
        } else {
            argEntries = collectedArgs;
        }
        return scanFunction(record, argEntries, cssFile) || false;
    };
    const scanDeclaration = (declaration, scope, targetScope, varScope, cssFile) => {
        const id = declaration.id;
        const init = declaration.init;
        if (id && id.type === 'Identifier') {
            if (!init) {
                if (!targetScope.functions.has(id.name) &&
                    !Object.prototype.hasOwnProperty.call(targetScope.vars, id.name)) {
                    targetScope.vars[id.name] = undefined;
                }
                return false;
            }
            const selfReference = init.type === 'Identifier' && init.name === id.name;
            if (!selfReference) clearIteratorAugmented(scope, id.name);
            if (init.type === 'FunctionExpression' || init.type === 'ArrowFunctionExpression') {
                targetScope.functions.set(id.name, { fn: init, scope });
                delete targetScope.vars[id.name];
                markBindingCertain(id.name);
                return false;
            }
            let generatorCall = null;
            let generatorCallScope = scope;
            let generatorCallRecord = null;
            let generatorCallArgs = null;
            if (init.type === 'CallExpression' && init.callee) {
                if (init.callee.type === 'FunctionExpression' && init.callee.generator) {
                    generatorCall = init.callee;
                    generatorCallRecord = {fn: init.callee, scope};
                } else if (init.callee.type === 'Identifier') {
                    const calleeRecord = lookupFunction(scope, init.callee.name);
                    if (calleeRecord && calleeRecord.fn && calleeRecord.fn.generator &&
                        bindingScopeFor(scope, init.callee.name) === calleeRecord.scope) {
                        generatorCall = calleeRecord.fn;
                        generatorCallScope = calleeRecord.scope;
                        generatorCallRecord = calleeRecord;
                    }
                }
                if (generatorCall) {
                    const calleeResult = scan(init.callee, scope, varScope, cssFile);
                    if (calleeResult) return calleeResult;
                    generatorCallArgs = [];
                    let unknownSpread = false;
                    for (const argument of init.arguments || []) {
                        if (!argument) {
                            generatorCallArgs.push({known: false});
                            continue;
                        }
                        const expression = argument.type === 'SpreadElement'
                            ? argument.argument : argument;
                        if (expression) {
                            const expressionResult = scan(expression, scope, varScope, cssFile);
                            if (expressionResult) return expressionResult;
                        }
                        if (argument.type === 'SpreadElement') {
                            let handled = false;
                            if (!unknownSpread && expression) {
                                try {
                                    const evaluated = tryEvaluate(expression, scope);
                                    if (evaluated && evaluated.known &&
                                        (Array.isArray(evaluated.value) ||
                                            typeof evaluated.value === 'string')) {
                                        const items = Array.isArray(evaluated.value)
                                            ? evaluated.value : Array.from(evaluated.value);
                                        for (const item of items) {
                                            generatorCallArgs.push({known: true, value: item});
                                        }
                                        handled = true;
                                    }
                                } catch (error) {
                                    handled = false;
                                }
                            }
                            if (!handled) {
                                unknownSpread = true;
                                generatorCallArgs.push({known: false});
                            }
                            continue;
                        }
                        if (unknownSpread) {
                            generatorCallArgs.push({known: false});
                            continue;
                        }
                        try {
                            const evaluated = tryEvaluate(argument, scope);
                            if (evaluated && evaluated.known) {
                                generatorCallArgs.push({known: true, value: evaluated.value});
                            } else {
                                generatorCallArgs.push({known: false});
                            }
                        } catch (error) {
                            generatorCallArgs.push({known: false});
                        }
                    }
                    const generatorStrict = Boolean((generatorCallScope && generatorCallScope.strict) ||
                        functionBodyHasUseStrict(generatorCall));
                    const generatorUndefinedShadowed = Boolean(
                        bindingScopeFor(scope, 'undefined'));
                    const bindingContext = {
                        localValues: new Map(),
                        localBindingNames: new Set(),
                        immutableNames: new Set(),
                        strict: generatorStrict,
                        undefinedShadowed: generatorUndefinedShadowed,
                    };
                    if (applyGeneratorParameters(generatorCall, bindingContext, generatorCallArgs)) {
                        return 'throw';
                    }
                    targetScope.vars[id.name] = UNKNOWN;
                    targetScope.functions.delete(id.name);
                    markBindingCertain(id.name);
                    const owner = bindingScopeFor(scope, id.name) || targetScope;
                    if (!owner.generatorCallInfo) owner.generatorCallInfo = new Map();
                    owner.generatorCallInfo.set(id.name, {
                        fn: generatorCall,
                        args: generatorCallArgs,
                        bindings: bindingContext.localValues,
                        strict: generatorStrict,
                        undefinedShadowed: generatorUndefinedShadowed,
                        recordScope: (generatorCallRecord && generatorCallRecord.scope) ||
                            generatorCallScope || scope,
                        bodyIndex: 0,
                        bodyVars: null,
                        done: false,
                        started: false,
                    });
                    return false;
                }
            }
            const result = tryEvaluate(init, scope);
            targetScope.vars[id.name] = result.known ? result.value : UNKNOWN;
            targetScope.functions.delete(id.name);
            markBindingCertain(id.name);
            const initResult = scan(init, scope, varScope, cssFile);
            return initResult || false;
        }
        const patternNames = collectPatternNames(id);
        for (const name of patternNames) {
            targetScope.vars[name] = UNKNOWN;
            targetScope.functions.delete(name);
            clearIteratorAugmented(scope, name);
            markBindingCertain(name);
        }
        if (init) {
            const initResult = scan(init, scope, varScope, cssFile);
            return initResult || false;
        }
        return false;
    };
    function isJumpResult(result) {
        return result === 'break' || result === 'continue' ||
            String(result).startsWith('break:') || String(result).startsWith('continue:');
    }

    function isAlwaysTruthyTest(node) {
        if (!node) return true;
        try {
            return Boolean(staticEvaluate(node, Object.create(null)));
        } catch (error) {
            return false;
        }
    }

    function collectExpressionIdentifiers(node, names = new Set()) {
        if (!node || typeof node !== 'object') return names;
        if (Array.isArray(node)) {
            for (const item of node) collectExpressionIdentifiers(item, names);
            return names;
        }
        if (node.type === 'Identifier') {
            names.add(node.name);
            return names;
        }
        if (node.type === 'MemberExpression') {
            collectExpressionIdentifiers(node.object, names);
            if (node.computed) collectExpressionIdentifiers(node.property, names);
            return names;
        }
        if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' ||
            node.type === 'ArrowFunctionExpression') return names;
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
            collectExpressionIdentifiers(node[key], names);
        }
        return names;
    }

    function nodeMutatesNames(node, names) {
        if (!node || typeof node !== 'object') return false;
        if (Array.isArray(node)) return node.some(item => nodeMutatesNames(item, names));
        if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' ||
            node.type === 'ArrowFunctionExpression') return false;
        if (node.type === 'AssignmentExpression') {
            if (node.left && nodeReferencesAnyName(node.left, names)) return true;
            return nodeMutatesNames(node.right, names);
        }
        if (node.type === 'UpdateExpression' && node.argument &&
            nodeReferencesAnyName(node.argument, names)) return true;
        if (node.type === 'UnaryExpression' && node.operator === 'delete' &&
            node.argument && nodeReferencesAnyName(node.argument, names)) return true;
        if (node.type === 'VariableDeclaration') {
            for (const declaration of node.declarations || []) {
                if (declaration.init) {
                    for (const name of collectPatternNames(declaration.id)) {
                        if (names.has(name)) return true;
                    }
                    if (nodeMutatesNames(declaration.init, names)) return true;
                }
            }
            return false;
        }
        if (node.type === 'CallExpression' && names.size > 0) return true;
        if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
            if (node.left) {
                if (node.left.type === 'VariableDeclaration') {
                    for (const declaration of node.left.declarations || []) {
                        for (const name of collectPatternNames(declaration.id)) {
                            if (names.has(name)) return true;
                        }
                    }
                } else if (nodeReferencesAnyName(node.left, names)) {
                    return true;
                }
            }
            if (node.right && nodeMutatesNames(node.right, names)) return true;
            if (node.body && nodeMutatesNames(node.body, names)) return true;
            return false;
        }
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
            if (nodeMutatesNames(node[key], names)) return true;
        }
        return false;
    }

    function nodeReferencesAnyName(node, names) {
        const referenced = collectExpressionIdentifiers(node, new Set());
        for (const name of referenced) {
            if (names.has(name)) return true;
        }
        return false;
    }

    function forInOfIsDeterministic(node, scope) {
        if (!scope || !node.right) return false;
        let evaluated;
        try {
            evaluated = tryEvaluate(node.right, scope);
        } catch (error) {
            return false;
        }
        if (!evaluated || !evaluated.known) return false;
        const value = evaluated.value;
        if (value === null || value === undefined) return true;
        if (node.type === 'ForInStatement') {
            if (typeof value === 'string' || typeof value === 'object') {
                try {
                    return Object.keys(value).length <= MAX_STATIC_LOOP_ITERATIONS;
                } catch (error) {
                    return false;
                }
            }
            return true;
        }
        if (typeof value !== 'object' && typeof value !== 'string') return true;
        if (Array.isArray(value) || typeof value === 'string') {
            return value.length <= MAX_STATIC_LOOP_ITERATIONS;
        }
        return Object.prototype.toString.call(value) === '[object Object]';
    }

    function nodeHasPossibleSideEffects(node, scope = null) {
        if (!node || typeof node !== 'object') return false;
        if (Array.isArray(node)) return node.some(item => nodeHasPossibleSideEffects(item, scope));
        if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' ||
            node.type === 'ArrowFunctionExpression') return false;
        if (node.type === 'CallExpression' || node.type === 'NewExpression' ||
            node.type === 'AssignmentExpression' || node.type === 'UpdateExpression' ||
            node.type === 'AwaitExpression' || node.type === 'YieldExpression' ||
            node.type === 'TaggedTemplateExpression') return true;
        if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
            if (!forInOfIsDeterministic(node, scope)) return true;
            if (nodeHasPossibleSideEffects(node.right, scope)) return true;
            if (node.left && node.left.type !== 'VariableDeclaration' &&
                node.left.type !== 'Identifier' && nodeHasPossibleSideEffects(node.left, scope)) return true;
            return nodeHasPossibleSideEffects(node.body, scope);
        }
        if (node.type === 'UnaryExpression' && node.operator === 'delete') return true;
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
            if (nodeHasPossibleSideEffects(node[key], scope)) return true;
        }
        return false;
    }

    function isAlwaysTruthyLoopTest(testNode, scope, body, update) {
        if (!testNode) return true;
        if (isAlwaysTruthyTest(testNode)) return true;
        const names = collectExpressionIdentifiers(testNode);
        if (names.size === 0) return false;
        let conditionKnownTrue = false;
        try {
            const evaluated = tryEvaluate(testNode, scope);
            conditionKnownTrue = evaluated.known && Boolean(evaluated.value);
        } catch (error) {
            conditionKnownTrue = false;
        }
        if (!conditionKnownTrue) return false;
        if (nodeMutatesNames(body, names)) return false;
        if (update && nodeMutatesNames(update, names)) return false;
        return true;
    }

    function loopBodyCanBreakOut(bodyNode, ownLabels, scope) {
        let switchEnv = Object.create(null);
        if (scope) {
            try {
                switchEnv = scopeEnv(scope);
            } catch (error) {
                switchEnv = Object.create(null);
            }
        }
        const labels = ownLabels || new Set();
        const outerLabels = new Set();
        for (const active of activeBreakLabels) {
            for (const label of active) {
                if (!labels.has(label)) outerLabels.add(label);
            }
        }
        const result = {own: false, outer: new Set()};
        const analysisEnv = Object.create(null);
        for (const key of Object.keys(switchEnv)) {
            try {
                analysisEnv[key] = switchEnv[key];
            } catch (error) {
                delete analysisEnv[key];
            }
        }
        const mutatedNames = new Set();
        const collectMutated = node => {
            if (!node || typeof node !== 'object') return;
            if (Array.isArray(node)) {
                for (const item of node) collectMutated(item);
                return;
            }
            if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' ||
                node.type === 'ArrowFunctionExpression') return;
            if (node.type === 'AssignmentExpression' && node.left) {
                if (node.left.type === 'Identifier') {
                    mutatedNames.add(node.left.name);
                } else if (node.left.type === 'ObjectPattern' || node.left.type === 'ArrayPattern') {
                    for (const name of collectPatternNames(node.left)) mutatedNames.add(name);
                }
            } else if (node.type === 'UpdateExpression' && node.argument &&
                node.argument.type === 'Identifier') {
                mutatedNames.add(node.argument.name);
            }
            for (const key of Object.keys(node)) {
                if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
                const value = node[key];
                if (value && typeof value === 'object') collectMutated(value);
            }
        };
        collectMutated(bodyNode);
        const evaluateValue = node => {
            if (!node) return {known: false, value: undefined};
            const identifiers = collectExpressionIdentifiers(node, new Set());
            for (const name of identifiers) {
                if (mutatedNames.has(name)) return {known: false, value: undefined};
            }
            try {
                return {known: true, value: staticEvaluate(node, analysisEnv)};
            } catch (error) {
                return {known: false, value: undefined};
            }
        };
        const evaluateCondition = node => {
            const evaluated = evaluateValue(node);
            return evaluated.known
                ? {known: true, value: Boolean(evaluated.value)}
                : {known: false, value: false};
        };
        const statementAlwaysStops = node => {
            if (!node || typeof node !== 'object') return false;
            if (node.type === 'ReturnStatement' || node.type === 'ThrowStatement' ||
                node.type === 'BreakStatement' || node.type === 'ContinueStatement') return true;
            if (node.type === 'BlockStatement') {
                for (const child of node.body || []) {
                    if (statementAlwaysStops(child)) return true;
                }
                return false;
            }
            if (node.type === 'IfStatement') {
                const condition = evaluateCondition(node.test);
                if (condition.known) {
                    return statementAlwaysStops(condition.value ? node.consequent : node.alternate);
                }
                return statementAlwaysStops(node.consequent) && statementAlwaysStops(node.alternate);
            }
            return false;
        };
        const walkStatement = (node, boundaryDepth) => {
            if (!node || typeof node !== 'object') return;
            if (Array.isArray(node)) {
                for (const item of node) walkStatement(item, boundaryDepth);
                return;
            }
            if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' ||
                node.type === 'ArrowFunctionExpression') return;
            if (node.type === 'BreakStatement') {
                const label = node.label && node.label.type === 'Identifier' ? node.label.name : null;
                if (label) {
                    if (labels.has(label)) result.own = true;
                    else if (outerLabels.has(label)) result.outer.add(label);
                } else if (boundaryDepth === 0) {
                    result.own = true;
                }
                return;
            }
            if (node.type === 'BlockStatement') {
                for (const child of node.body || []) {
                    walkStatement(child, boundaryDepth);
                    if (statementAlwaysStops(child)) break;
                }
                return;
            }
            if (node.type === 'VariableDeclaration') {
                for (const declaration of node.declarations || []) {
                    if (declaration.id && declaration.id.type === 'Identifier' && declaration.init) {
                        try {
                            analysisEnv[declaration.id.name] = staticEvaluate(declaration.init, analysisEnv);
                        } catch (error) {
                            delete analysisEnv[declaration.id.name];
                        }
                    } else if (declaration.id) {
                        for (const name of collectPatternNames(declaration.id)) delete analysisEnv[name];
                    }
                }
                return;
            }
            if (node.type === 'IfStatement') {
                const condition = evaluateCondition(node.test);
                if (condition.known) {
                    walkStatement(condition.value ? node.consequent : node.alternate, boundaryDepth);
                } else {
                    walkStatement(node.consequent, boundaryDepth);
                    walkStatement(node.alternate, boundaryDepth);
                }
                return;
            }
            if (node.type === 'SwitchStatement') {
                const cases = node.cases || [];
                const discriminantResult = evaluateValue(node.discriminant);
                const discriminant = discriminantResult.value;
                const discriminantKnown = discriminantResult.known;
                const walkCaseBody = (switchCase, stopAtBreak) => {
                    for (const statement of switchCase.consequent || []) {
                        if (statement && statement.type === 'BreakStatement') {
                            if (statement.label) walkStatement(statement, boundaryDepth + 1);
                            if (stopAtBreak) return true;
                        } else {
                            walkStatement(statement, boundaryDepth + 1);
                        }
                        if (statementAlwaysStops(statement)) return true;
                    }
                    return false;
                };
                if (!discriminantKnown) {
                    for (const switchCase of cases) walkCaseBody(switchCase, true);
                    return;
                }
                let startIndex = -1;
                let defaultIndex = -1;
                let testsKnown = true;
                for (let index = 0; index < cases.length; index += 1) {
                    const switchCase = cases[index];
                    if (!switchCase.test) {
                        if (defaultIndex === -1) defaultIndex = index;
                        continue;
                    }
                    const testResult = evaluateValue(switchCase.test);
                    if (!testResult.known) {
                        testsKnown = false;
                        break;
                    }
                    if (testResult.value === discriminant) {
                        startIndex = index;
                        break;
                    }
                }
                if (!testsKnown) {
                    for (const switchCase of cases) walkCaseBody(switchCase, true);
                    return;
                }
                if (startIndex === -1) startIndex = defaultIndex;
                if (startIndex === -1) return;
                for (let index = startIndex; index < cases.length; index += 1) {
                    if (walkCaseBody(cases[index], true)) break;
                }
                return;
            }
            let nextBoundary = boundaryDepth;
            if (node.type === 'WhileStatement' || node.type === 'DoWhileStatement' ||
                node.type === 'ForStatement' || node.type === 'ForInStatement' ||
                node.type === 'ForOfStatement' || node.type === 'SwitchStatement') {
                nextBoundary += 1;
            }
            for (const key of Object.keys(node)) {
                if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
                const value = node[key];
                if (value && typeof value === 'object') walkStatement(value, nextBoundary);
            }
        };
        walkStatement(bodyNode, 0);
        return result;
    }

    function scanLoopBody(bodyNode, scope, varScope, cssFile, loopLabels) {
        const context = {labels: loopLabels, mayBreak: false};
        loopContextStack.push(context);
        try {
            return {result: scan(bodyNode, scope, varScope, cssFile), mayBreak: context.mayBreak};
        } finally {
            loopContextStack.pop();
        }
    }

    function resultOutcomes(result) {
        if (result === true) return ['return'];
        if (result === 'throw') return ['throw'];
        if (typeof result === 'string' && result.startsWith('terminal:')) {
            return result.slice('terminal:'.length).split(',').filter(Boolean);
        }
        if (result === 'terminal') return ['return', 'throw', 'break', 'continue'];
        if (isJumpResult(result)) return [String(result)];
        return [];
    }

    function makeTerminalResult(outcomes) {
        const unique = [...new Set(outcomes.filter(Boolean))].sort();
        if (unique.length === 1) {
            const [only] = unique;
            if (only === 'return') return true;
            if (only === 'throw' || isJumpResult(only)) return only;
        }
        return unique.length ? 'terminal:' + unique.join(',') : 'terminal';
    }

    function isTerminalResult(result) {
        return typeof result === 'string' &&
            (result === 'terminal' || result.startsWith('terminal:'));
    }

    function classifyTerminalLoopResult(result, loopLabels, constantTrue) {
        const outcomes = resultOutcomes(result);
        const inLoop = label => Boolean(loopLabels && loopLabels.has(label));
        let hasBreak = false;
        let hasContinue = false;
        let hasReturnOrThrow = false;
        let hasOuterJump = false;
        for (const outcome of outcomes) {
            if (outcome === 'break') hasBreak = true;
            else if (outcome === 'continue') hasContinue = true;
            else if (outcome.startsWith('break:')) {
                if (inLoop(outcome.slice(6))) hasBreak = true;
                else hasOuterJump = true;
            } else if (outcome.startsWith('continue:')) {
                if (inLoop(outcome.slice(9))) hasContinue = true;
                else hasOuterJump = true;
            } else {
                hasReturnOrThrow = true;
            }
        }
        if (hasBreak) return 'exit';
        if (hasReturnOrThrow) {
            if (hasContinue) return constantTrue ? 'propagate' : 'normal';
            return 'propagate';
        }
        if (hasOuterJump) return constantTrue || !hasContinue ? 'propagate' : 'normal';
        return 'normal';
    }

    const isSanitizedUndefinedNode = node => Boolean(node && (
        (node.type === 'Identifier' && node.name === 'undefined') ||
        (node.type === 'UnaryExpression' && node.operator === 'void' &&
            node.argument && node.argument.type === 'Literal' && node.argument.value === 0)
    ));
    function extractSanitizedLogicalMemberAssignment(node) {
        if (!node || node.type !== 'SequenceExpression' || !Array.isArray(node.expressions) ||
            node.expressions.length !== 3) return null;
        const [objectAssign, keyAssign, result] = node.expressions;
        const isTemp = name => typeof name === 'string' && /^__seewx_nc_\d+$/.test(name);
        if (!objectAssign || objectAssign.type !== 'AssignmentExpression' ||
            objectAssign.operator !== '=' || !objectAssign.left ||
            objectAssign.left.type !== 'Identifier' || !isTemp(objectAssign.left.name) ||
            !keyAssign || keyAssign.type !== 'AssignmentExpression' ||
            keyAssign.operator !== '=' || !keyAssign.left ||
            keyAssign.left.type !== 'Identifier' || !isTemp(keyAssign.left.name)) {
            return null;
        }
        const objectTemp = objectAssign.left.name;
        const keyTemp = keyAssign.left.name;
        const memberMatches = member => Boolean(member && member.type === 'MemberExpression' &&
            member.computed && member.object && member.object.type === 'Identifier' &&
            member.object.name === objectTemp && member.property &&
            member.property.type === 'Identifier' && member.property.name === keyTemp);
        const target = {
            type: 'MemberExpression',
            computed: true,
            object: objectAssign.right,
            property: keyAssign.right,
        };
        if (result && result.type === 'LogicalExpression' &&
            (result.operator === '||' || result.operator === '&&')) {
            const left = result.left;
            const rightExpr = result.right;
            if (!left || left.type !== 'AssignmentExpression' || left.operator !== '=' ||
                !left.left || left.left.type !== 'Identifier' || !isTemp(left.left.name) ||
                !memberMatches(left.right) ||
                !rightExpr || rightExpr.type !== 'AssignmentExpression' ||
                rightExpr.operator !== '=' || !memberMatches(rightExpr.left)) {
                return null;
            }
            return {
                target,
                originalObject: objectAssign.right,
                originalKey: keyAssign.right,
                operator: result.operator === '||' ? '||=' : '&&=',
                right: rightExpr.right,
            };
        }
        if (result && result.type === 'ConditionalExpression') {
            const test = result.test;
            const consequence = result.consequent;
            const alternate = result.alternate;
            if (!test || test.type !== 'LogicalExpression' || test.operator !== '&&' ||
                !consequence || consequence.type !== 'Identifier' ||
                !isTemp(consequence.name) ||
                !alternate || alternate.type !== 'AssignmentExpression' ||
                alternate.operator !== '=' || !memberMatches(alternate.left)) {
                return null;
            }
            const leftTest = test.left;
            const rightTest = test.right;
            const assignedTemp = leftTest && leftTest.type === 'BinaryExpression' &&
                leftTest.operator === '!==' && leftTest.left &&
                leftTest.left.type === 'AssignmentExpression' && leftTest.left.operator === '=' &&
                leftTest.left.left && leftTest.left.left.type === 'Identifier' &&
                isTemp(leftTest.left.left.name) && memberMatches(leftTest.left.right) &&
                leftTest.right && leftTest.right.type === 'Literal' && leftTest.right.value === null;
            if (!assignedTemp) return null;
            const tempValue = leftTest.left.left.name;
            if (!consequence || consequence.type !== 'Identifier' || consequence.name !== tempValue) {
                return null;
            }
            if (!rightTest || rightTest.type !== 'BinaryExpression' || rightTest.operator !== '!==' ||
                !rightTest.left || rightTest.left.type !== 'Identifier' ||
                rightTest.left.name !== tempValue ||
                !isSanitizedUndefinedNode(rightTest.right)) {
                return null;
            }
            return {
                target,
                originalObject: objectAssign.right,
                originalKey: keyAssign.right,
                operator: '??=',
                right: alternate.right,
            };
        }
        return null;
    }
    function scanSanitizedLogicalMemberAssignment(node, scope, varScope, cssFile) {
        const parsed = extractSanitizedLogicalMemberAssignment(node);
        if (!parsed) return null;
        const targetName = iteratorMemberObjectName(parsed.target);
        const targetKey = iteratorMemberObjectKey(parsed.target);
        if (!targetName && !targetKey) return null;
        for (const expression of [parsed.originalObject, parsed.originalKey]) {
            const result = scan(expression, scope, varScope, cssFile);
            if (result) return result;
        }
        const currentStatus = targetName
            ? iteratorNameStatus(scope, targetName)
            : iteratorKeyStatus(targetKey);
        const mode = logicalIteratorAssignmentMode(currentStatus, parsed.operator);
        if (mode === 'keep') return false;
        const rightResult = scan(parsed.right, scope, varScope, cssFile);
        if (rightResult) return rightResult;
        applyLogicalIteratorAssignment(
            scope, targetName, targetKey, parsed.operator, parsed.right, mode);
        return false;
    }
    function extractSanitizedIdentifierLogicalAssignment(node) {
        if (!node || (node.type !== 'LogicalExpression' && node.type !== 'ConditionalExpression')) {
            return null;
        }
        const isTemp = name => typeof name === 'string' && /^__seewx_nc_\d+$/.test(name);
        const matchesAssignment = (expression, tempName, targetName) => Boolean(expression &&
            expression.type === 'AssignmentExpression' && expression.operator === '=' &&
            expression.left && expression.left.type === 'Identifier' &&
            expression.left.name === targetName &&
            expression.right);
        if (node.type === 'LogicalExpression' && (node.operator === '||' || node.operator === '&&')) {
            const left = node.left;
            const right = node.right;
            if (!left || left.type !== 'AssignmentExpression' || left.operator !== '=' ||
                !left.left || left.left.type !== 'Identifier' || !isTemp(left.left.name) ||
                !left.right || left.right.type !== 'Identifier' ||
                !right || right.type !== 'AssignmentExpression' || right.operator !== '=' ||
                !right.left || right.left.type !== 'Identifier' ||
                right.left.name !== left.right.name || !right.right) {
                return null;
            }
            return {
                targetName: left.right.name,
                operator: node.operator === '||' ? '||=' : '&&=',
                rightAssignment: right,
            };
        }
        if (node.type === 'ConditionalExpression') {
            const test = node.test;
            const consequence = node.consequent;
            const alternate = node.alternate;
            if (!test || test.type !== 'LogicalExpression' || test.operator !== '&&' ||
                !consequence || consequence.type !== 'Identifier' || !isTemp(consequence.name) ||
                !alternate || alternate.type !== 'AssignmentExpression' || alternate.operator !== '=' ||
                !alternate.left || alternate.left.type !== 'Identifier') {
                return null;
            }
            const leftTest = test.left;
            const rightTest = test.right;
            const assigned = leftTest && leftTest.type === 'BinaryExpression' &&
                leftTest.operator === '!==' && leftTest.right &&
                leftTest.right.type === 'Literal' && leftTest.right.value === null &&
                leftTest.left && leftTest.left.type === 'AssignmentExpression' &&
                leftTest.left.operator === '=' && leftTest.left.left &&
                leftTest.left.left.type === 'Identifier' && isTemp(leftTest.left.left.name) &&
                leftTest.left.right && leftTest.left.right.type === 'Identifier';
            if (!assigned) return null;
            if (leftTest.left.left.name !== consequence.name ||
                leftTest.left.right.name !== alternate.left.name) return null;
            if (!rightTest || rightTest.type !== 'BinaryExpression' || rightTest.operator !== '!==' ||
                !rightTest.left || rightTest.left.type !== 'Identifier' ||
                rightTest.left.name !== consequence.name ||
                !isSanitizedUndefinedNode(rightTest.right)) return null;
            return {
                targetName: alternate.left.name,
                operator: '??=',
                rightAssignment: alternate,
            };
        }
        return null;
    }
    function scanSanitizedIdentifierLogicalAssignment(parsed, scope, varScope, cssFile) {
        const name = parsed.targetName;
        let currentStatus = null;
        if (lookupFunction(scope, name)) {
            currentStatus = {known: true, truthy: true, nullish: false};
        } else {
            const evaluated = tryEvaluate({type: 'Identifier', name}, scope);
            if (evaluated.known) {
                currentStatus = {
                    known: true,
                    truthy: Boolean(evaluated.value),
                    nullish: evaluated.value === null || evaluated.value === undefined,
                };
            }
        }
        const mode = logicalIteratorAssignmentMode(currentStatus, parsed.operator);
        if (mode === 'keep') return false;
        if (mode === 'maybe') return null;
        return scan(parsed.rightAssignment, scope, varScope, cssFile) || false;
    }
    function scanBlockStatements(statements, scope, varScope, cssFile) {
        if (!Array.isArray(statements)) return false;
        for (const statement of statements) {
            const result = scan(statement, scope, varScope, cssFile);
            if (result) return result;
        }
        return false;
    }
    function memberObjectDefinitelyNullish(object, scope) {
        if (!object) return false;
        if (object.type === 'UnaryExpression' && object.operator === 'void') return true;
        if (object.type === 'Literal' &&
            (object.value === null || object.value === undefined)) return true;
        if (object.type === 'Identifier') {
            if (uncertainValueNames.has(object.name)) return false;
            if (object.name === 'undefined') {
                if (!identifierIsBound(scope, 'undefined')) return true;
                try {
                    const env = scopeEnv(scope);
                    if (Object.prototype.hasOwnProperty.call(env, 'undefined')) {
                        const value = env.undefined;
                        return value === null || value === undefined;
                    }
                } catch (error) {
                    return false;
                }
                return false;
            }
            const evaluated = tryEvaluate(object, scope);
            return evaluated.known &&
                (evaluated.value === null || evaluated.value === undefined);
        }
        for (const name of collectExpressionIdentifiers(object, new Set())) {
            if (uncertainValueNames.has(name)) return false;
        }
        const evaluated = tryEvaluate(object, scope);
        return evaluated.known &&
            (evaluated.value === null || evaluated.value === undefined);
    }

    function scan(node, scope, varScope, cssFile) {
        if (!node || typeof node !== 'object') return false;
        if (Array.isArray(node)) {
            for (const item of node) {
                const result = scan(item, scope, varScope, cssFile);
                if (result === 'throw') return result;
            }
            return false;
        }
        if (node.type === 'LogicalExpression' || node.type === 'ConditionalExpression') {
            const sanitizedIdentifierAssignment = extractSanitizedIdentifierLogicalAssignment(node);
            if (sanitizedIdentifierAssignment) {
                const handled = scanSanitizedIdentifierLogicalAssignment(
                    sanitizedIdentifierAssignment, scope, varScope, cssFile);
                if (handled !== null) return handled;
            }
        }
        if (node.type === 'FunctionDeclaration') return false;
        if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') return false;
        if (node.type === 'ReturnStatement' || node.type === 'ThrowStatement') {
            const argumentResult = node.argument
                ? scan(node.argument, scope, varScope, cssFile)
                : false;
            if (node.type === 'ThrowStatement' || argumentResult === 'throw') {
                markThrowUpward();
                return 'throw';
            }
            return true;
        }
        if (node.type === 'BreakStatement') {
            const label = node.label && node.label.type === 'Identifier' ? node.label.name : '';
            for (let index = loopContextStack.length - 1; index >= 0; index -= 1) {
                const context = loopContextStack[index];
                if (!label) {
                    context.mayBreak = true;
                    break;
                }
                if (context.labels && context.labels.has(label)) {
                    context.mayBreak = true;
                    break;
                }
            }
            return label ? 'break:' + label : 'break';
        }
        if (node.type === 'ContinueStatement') {
            return node.label && node.label.type === 'Identifier' ? 'continue:' + node.label.name : 'continue';
        }
        if (node.type === 'LabeledStatement' && node.body) {
            const labels = [];
            let target = node;
            while (target && target.type === 'LabeledStatement' && target.body) {
                if (target.label && target.label.name) labels.push(target.label.name);
                target = target.body;
            }
            if (target && ['WhileStatement', 'DoWhileStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement']
                .includes(target.type)) {
                const previousLabels = labeledLoops.get(target);
                const activeLabels = new Set(previousLabels || []);
                for (const label of labels) activeLabels.add(label);
                labeledLoops.set(target, activeLabels);
                activeBreakLabels.push(new Set(labels));
                try {
                    return scan(target, scope, varScope, cssFile);
                } finally {
                    activeBreakLabels.pop();
                    if (previousLabels) labeledLoops.set(target, previousLabels);
                    else labeledLoops.delete(target);
                }
            }
            activeBreakLabels.push(new Set(labels));
            let labeledResult;
            try {
                labeledResult = scan(target, scope, varScope, cssFile);
            } finally {
                activeBreakLabels.pop();
            }
            for (const label of labels) {
                if (labeledResult === `break:${label}` || labeledResult === `continue:${label}`) return false;
            }
            if (isTerminalResult(labeledResult)) {
                const outcomes = resultOutcomes(labeledResult);
                if (outcomes.some(outcome => labels.some(label =>
                    outcome === `break:${label}` || outcome === `continue:${label}`))) {
                    return false;
                }
            }
            return labeledResult;
        }
        if (node.type === 'BlockStatement') {
            const blockScope = createScope(scope);
            prepareStatements(node.body, blockScope);
            return scanBlockStatements(node.body, blockScope, varScope, cssFile);
        }
        if (node.type === 'ExpressionStatement') {
            return scan(node.expression, scope, varScope, cssFile);
        }
        if (node.type === 'VariableDeclaration') {
            const targetScope = node.kind === 'let' || node.kind === 'const' ? scope : varScope;
            for (const declaration of node.declarations) {
                const result = scanDeclaration(declaration, scope, targetScope, varScope, cssFile);
                if (result) return result;
            }
            return false;
        }
        if (node.type === 'UpdateExpression') {
            const iteratorTargetName = iteratorMemberObjectName(node.argument);
            if (iteratorTargetName) clearIteratorAugmented(scope, iteratorTargetName);
            const iteratorTargetKey = iteratorMemberObjectKey(node.argument);
            if (iteratorTargetKey) {
                if (isIteratorPrototypeMemberKey(iteratorTargetKey)) {
                    modifiedIteratorPrototypeMembers.add(iteratorTargetKey);
                }
                knownCallableIteratorMembers.delete(iteratorTargetKey);
                maybeCallableIteratorPrototypeMembers.delete(iteratorTargetKey);
                knownIteratorMemberValues.delete(iteratorTargetKey);
            }
            if (node.argument && node.argument.type === 'Identifier') {
                const name = node.argument.name;
                if (isImmutableScopeBinding(scope, name)) {
                    if (scope.strict) {
                        markThrowUpward();
                        return 'throw';
                    }
                    return false;
                }
                const target = assignmentTargetScope(scope, name);
                if (name === 'setCssToHead' && target === rootScope) markerInvalidated = true;
                const previous = tryEvaluate(node.argument, scope);
                target.vars[name] = previous.known && typeof previous.value === 'number'
                    ? previous.value + (node.operator === '++' ? 1 : -1)
                    : UNKNOWN;
                target.functions.delete(name);
                clearIteratorAugmented(scope, name);
                markBindingCertain(name);
            }
            return false;
        }
        if (node.type === 'AssignmentExpression') {
            const iteratorTargetName = iteratorMemberObjectName(node.left);
            if (iteratorTargetName) {
                const preservesSameValue = node.operator === '=' || node.operator === '||=' ||
                    node.operator === '??=' || node.operator === '&&=';
                if (preservesSameValue && sameIteratorMember(node.left, node.right)) {
                    // Self-assignment preserves the current iterator state.
                } else if (node.operator === '=') {
                    recordIteratorTargetAssigned(
                        scope, iteratorTargetName, null, node.right,
                        iteratorAugmentationIsCallable(node.right, scope));
                } else if (node.operator === '||=' || node.operator === '??=' || node.operator === '&&=') {
                    applyLogicalIteratorAssignment(
                        scope, iteratorTargetName, null, node.operator, node.right);
                } else {
                    clearIteratorAugmented(scope, iteratorTargetName);
                    setIteratorMemberValueStatus(scope, iteratorTargetName, {unknown: true});
                }
            } else {
                const iteratorTargetKey = iteratorMemberObjectKey(node.left);
                if (iteratorTargetKey) {
                    if (node.operator === '=') {
                        const sameMember = sameIteratorMember(node.left, node.right);
                        const logicalPreserve = !sameMember && node.right &&
                            node.right.type === 'LogicalExpression' &&
                            (node.right.operator === '||' || node.right.operator === '??') &&
                            sameIteratorMember(node.left, node.right.left) &&
                            !modifiedIteratorPrototypeMembers.has(iteratorTargetKey);
                        if (!sameMember && !logicalPreserve) {
                            recordIteratorTargetAssigned(
                                scope, null, iteratorTargetKey, node.right,
                                iteratorAugmentationIsCallable(node.right, scope));
                        }
                    } else if (node.operator === '||=' || node.operator === '??=' || node.operator === '&&=') {
                        applyLogicalIteratorAssignment(
                            scope, null, iteratorTargetKey, node.operator, node.right);
                    } else if (node.operator === '+=' || node.operator === '-=' ||
                        node.operator === '*=' || node.operator === '/=' || node.operator === '%=' ||
                        node.operator === '**=' || node.operator === '<<=' || node.operator === '>>=' ||
                        node.operator === '>>>=' || node.operator === '&=' || node.operator === '|=' ||
                        node.operator === '^=') {
                        if (isIteratorPrototypeMemberKey(iteratorTargetKey)) {
                            modifiedIteratorPrototypeMembers.add(iteratorTargetKey);
                        }
                        knownCallableIteratorMembers.delete(iteratorTargetKey);
                        maybeCallableIteratorPrototypeMembers.delete(iteratorTargetKey);
                        knownIteratorMemberValues.delete(iteratorTargetKey);
                    }
                }
            }
            if (node.operator !== '=' && node.left && node.left.type === 'Identifier') {
                const name = node.left.name;
                if (node.right && node.right.type === 'Identifier' && node.right.name === name &&
                    (node.operator === '||=' || node.operator === '&&=' || node.operator === '??=')) {
                    return false;
                }
                const immutable = isImmutableScopeBinding(scope, name);
                const target = assignmentTargetScope(scope, name);
                if (!immutable && name === 'setCssToHead' && target === rootScope) {
                    markerInvalidated = true;
                }
                if (!immutable) {
                    const previous = tryEvaluate(node.left, scope);
                    const right = tryEvaluate(node.right, scope);
                    let next = UNKNOWN;
                    if (previous.known && right.known) {
                        const leftValue = previous.value;
                        const rightValue = right.value;
                        if (node.operator === '+=' &&
                            (typeof leftValue === 'string' || typeof rightValue === 'string')) {
                            next = String(leftValue) + String(rightValue);
                        } else if ((node.operator === '+=' || node.operator === '-=' ||
                            node.operator === '*=' || node.operator === '/=' ||
                            node.operator === '%=' || node.operator === '**=') &&
                            typeof leftValue === 'number' && typeof rightValue === 'number') {
                            if (node.operator === '+=') next = leftValue + rightValue;
                            else if (node.operator === '-=') next = leftValue - rightValue;
                            else if (node.operator === '*=') next = leftValue * rightValue;
                            else if (node.operator === '/=') next = leftValue / rightValue;
                            else if (node.operator === '%=') next = leftValue % rightValue;
                            else next = leftValue ** rightValue;
                        }
                    }
                    target.vars[name] = next;
                    target.functions.delete(name);
                    clearIteratorAugmented(scope, name);
                    markBindingCertain(name);
                }
                const rightResult = scan(node.right, scope, varScope, cssFile);
                if (rightResult) return rightResult;
                if (immutable && scope.strict) {
                    markThrowUpward();
                    return 'throw';
                }
                return false;
            }
            if (node.operator === '=' && node.left && node.left.type === 'Identifier') {
                const name = node.left.name;
                if (node.right && node.right.type === 'Identifier' && node.right.name === name) {
                    return false;
                }
                const immutable = isImmutableScopeBinding(scope, name);
                const target = assignmentTargetScope(scope, name);
                if (!immutable && name === 'setCssToHead' && target === rootScope) {
                    markerInvalidated = true;
                }
                if (!immutable) {
                    if (node.right && (node.right.type === 'FunctionExpression' || node.right.type === 'ArrowFunctionExpression')) {
                        target.functions.set(name, { fn: node.right, scope });
                        delete target.vars[name];
                    } else {
                        const result = tryEvaluate(node.right, scope);
                        target.vars[name] = result.known ? result.value : UNKNOWN;
                        target.functions.delete(name);
                    }
                    clearIteratorAugmented(scope, name);
                    markBindingCertain(name);
                }
                const rightResult = scan(node.right, scope, varScope, cssFile);
                if (rightResult) return rightResult;
                if (immutable && scope.strict) {
                    markThrowUpward();
                    return 'throw';
                }
                return false;
            }
            if (
                node.operator === '=' && node.left &&
                (node.left.type === 'ObjectPattern' || node.left.type === 'ArrayPattern')
            ) {
                for (const name of collectPatternNames(node.left)) {
                    if (isImmutableScopeBinding(scope, name)) continue;
                    const target = assignmentTargetScope(scope, name);
                    if (name === 'setCssToHead' && target === rootScope) markerInvalidated = true;
                    target.vars[name] = UNKNOWN;
                    target.functions.delete(name);
                    clearIteratorAugmented(scope, name);
                    markBindingCertain(name);
                }
                const rightResult = scan(node.right, scope, varScope, cssFile);
                return rightResult || false;
            }
            if (
                node.operator === '=' && node.left &&
                node.left.type === 'MemberExpression' &&
                node.left.object && node.left.object.type === 'Identifier' &&
                node.left.object.name === '__wxAppCode__'
            ) {
                let entry = null;
                try {
                    entry = propertyName(node.left, scopeEnv(scope));
                } catch (error) {
                    if (onInvalidEntry) onInvalidEntry(error);
                }
                if (typeof entry === 'string' && entry.endsWith('.wxss')) {
                    const safeEntry = resolveCssFile(entry);
                    if (safeEntry) {
                        const rightResult = scan(node.right, scope, varScope, safeEntry);
                        if (rightResult) return rightResult;
                    }
                }
                return false;
            }
            if (
                node.operator === '=' && node.left &&
                node.left.type === 'MemberExpression' &&
                node.left.object && node.left.object.type === 'Identifier'
            ) {
                let container = null;
                try {
                    const currentEnv = scopeEnv(scope);
                    container = currentEnv[node.left.object.name];
                    if (container && typeof container === 'object') {
                        const key = propertyName(node.left, currentEnv);
                        const assigned = tryEvaluate(node.right, scope);
                        if (assigned.known) {
                            if (Array.isArray(container)) {
                                if (/^(?:0|[1-9]\d*)$/.test(key)) {
                                    recordContainerMutation(container, Number(key), assigned.value);
                                }
                            } else {
                                recordContainerMutation(container, key, assigned.value);
                            }
                            const rightResult = scan(node.right, scope, varScope, cssFile);
                            return rightResult || false;
                        }
                    }
                } catch (error) {
                    // Dynamic member assignments cannot update static state safely.
                }
            }
            if (node.operator === '=' && node.left &&
                node.left.type === 'MemberExpression') {
                const left = node.left;
                if (left.object) {
                    const objectResult = scan(left.object, scope, varScope, cssFile);
                    if (objectResult) return objectResult;
                }
                if (left.computed && left.property) {
                    const propertyResult = scan(left.property, scope, varScope, cssFile);
                    if (propertyResult) return propertyResult;
                }
                const deferredThrow = !left.optional &&
                    memberObjectDefinitelyNullish(left.object, scope);
                const rightResult = node.right
                    ? scan(node.right, scope, varScope, cssFile) : false;
                if (rightResult) return rightResult;
                if (deferredThrow) {
                    markThrowUpward();
                    return 'throw';
                }
                return false;
            }
            const leftResult = scan(node.left, scope, varScope, cssFile);
            if (leftResult) return leftResult;
            const rightResult = scan(node.right, scope, varScope, cssFile);
            return rightResult || false;
        }
        if (node.type === 'IfStatement') {
            const condition = evaluateKnownCondition(node.test, scopeEnv(scope));
            if (condition.known) {
                if (condition.value) return scan(node.consequent, scope, varScope, cssFile);
                if (node.alternate) return scan(node.alternate, scope, varScope, cssFile);
                return false;
            }
            scan(node.test, scope, varScope, cssFile);
            const branchState = snapshotScopeState(scope);
            const basePrototypeState = captureIteratorPrototypeState();
            const consequentResult = scanSpeculative(node.consequent, scope, varScope, cssFile);
            const consequentPrototypeState = captureIteratorPrototypeState();
            restoreScopeState(branchState);
            let alternateResult = false;
            if (node.alternate) {
                restoreIteratorPrototypeStateExact(basePrototypeState);
                alternateResult = scanSpeculative(node.alternate, scope, varScope, cssFile);
                const alternatePrototypeState = captureIteratorPrototypeState();
                restoreScopeState(branchState);
                restoreIteratorPrototypeStateExact(basePrototypeState);
                mergeBranchIteratorStates(
                    basePrototypeState, [consequentPrototypeState, alternatePrototypeState]);
            } else {
                restoreIteratorPrototypeStateExact(basePrototypeState);
                mergeBranchIteratorStates(
                    basePrototypeState, [consequentPrototypeState, basePrototypeState]);
            }
            if (consequentResult && alternateResult) {
                if (consequentResult === alternateResult) return consequentResult;
                return makeTerminalResult([
                    ...resultOutcomes(consequentResult),
                    ...resultOutcomes(alternateResult),
                ]);
            }
            return false;
        }
        if (node.type === 'ConditionalExpression') {
            const condition = evaluateKnownCondition(node.test, scopeEnv(scope));
            if (condition.known) {
                scan(condition.value ? node.consequent : node.alternate, scope, varScope, cssFile);
                return false;
            }
            scan(node.test, scope, varScope, cssFile);
            const conditionalState = snapshotScopeState(scope);
            const basePrototypeState = captureIteratorPrototypeState();
            scanSpeculative(node.consequent, scope, varScope, cssFile);
            const consequentPrototypeState = captureIteratorPrototypeState();
            restoreScopeState(conditionalState);
            restoreIteratorPrototypeStateExact(basePrototypeState);
            scanSpeculative(node.alternate, scope, varScope, cssFile);
            const alternatePrototypeState = captureIteratorPrototypeState();
            restoreScopeState(conditionalState);
            restoreIteratorPrototypeStateExact(basePrototypeState);
            mergeBranchIteratorStates(
                basePrototypeState, [consequentPrototypeState, alternatePrototypeState]);
            return false;
        }
        if (node.type === 'LogicalExpression') {
            const leftResult = tryEvaluate(node.left, scope);
            scan(node.left, scope, varScope, cssFile);
            if (!leftResult.known) {
                const logicalState = snapshotScopeState(scope);
                scanSpeculative(node.right, scope, varScope, cssFile);
                restoreScopeState(logicalState);
                return false;
            }
            if (node.operator === '&&' && !leftResult.value) return false;
            if (node.operator === '||' && leftResult.value) return false;
            if (node.operator === '??' && leftResult.value !== null && leftResult.value !== undefined) return false;
            scan(node.right, scope, varScope, cssFile);
            return false;
        }
        if (node.type === 'SwitchStatement') {
            const discriminant = tryEvaluate(node.discriminant, scope);
            const cases = Array.isArray(node.cases) ? node.cases : [];
            scan(node.discriminant, scope, varScope, cssFile);
            if (discriminant.known) {
                let startIndex = -1;
                let dynamicBeforeMatch = false;
                for (let index = 0; index < cases.length; index += 1) {
                    if (!cases[index].test) continue;
                    const testResult = scan(cases[index].test, scope, varScope, cssFile);
                    if (testResult) return testResult;
                    const testValue = tryEvaluate(cases[index].test, scope);
                    if (!testValue.known) {
                        dynamicBeforeMatch = true;
                        break;
                    }
                    if (testValue.value === discriminant.value) {
                        startIndex = index;
                        break;
                    }
                }
                if (dynamicBeforeMatch) {
                    for (const switchCase of cases) {
                        const caseState = snapshotScopeState(scope);
                        for (const statement of switchCase.consequent || []) {
                            if (statement.type === 'BreakStatement') break;
                            scanSpeculative(statement, scope, varScope, cssFile);
                        }
                        restoreScopeState(caseState);
                    }
                    return false;
                }
                if (startIndex === -1) startIndex = cases.findIndex(item => !item.test);
                if (startIndex === -1) return false;
                for (let index = startIndex; index < cases.length; index += 1) {
                    const consequent = cases[index].consequent || [];
                    let broke = false;
                    for (const statement of consequent) {
                        if (statement.type === 'BreakStatement' && !statement.label) { broke = true; break; }
                        const result = scan(statement, scope, varScope, cssFile);
                        if (result === 'break') { broke = true; break; }
                        if (isTerminalResult(result) && resultOutcomes(result).includes('break')) {
                            broke = true;
                            break;
                        }
                        if (result) return result;
                    }
                    if (broke) break;
                }
                return false;
            }
            let firstTest = true;
            for (const switchCase of cases) {
                const caseState = snapshotScopeState(scope);
                if (switchCase.test) {
                    if (firstTest) {
                        firstTest = false;
                        const testResult = scan(switchCase.test, scope, varScope, cssFile);
                        if (testResult) return testResult;
                    } else {
                        scanSpeculative(switchCase.test, scope, varScope, cssFile);
                    }
                }
                for (const statement of switchCase.consequent || []) {
                    if (statement.type === 'BreakStatement') break;
                    scanSpeculative(statement, scope, varScope, cssFile);
                }
                restoreScopeState(caseState);
            }
            return false;
        }
        if (node.type === 'TryStatement') {
            const tryContext = {hasHandler: Boolean(node.handler), mayThrow: false};
            tryThrowStack.push(tryContext);
            let blockResult;
            try {
                blockResult = scan(node.block, scope, varScope, cssFile);
            } finally {
                tryThrowStack.pop();
            }
            const blockTerminal = Boolean(blockResult);
            const certainThrow = blockResult === 'throw';
            const blockOutcomes = resultOutcomes(blockResult);
            const canThrow = certainThrow || blockOutcomes.includes('throw') || tryContext.mayThrow;
            let handlerResult = false;
            const handlerContext = {hasHandler: false, mayThrow: false};
            if (node.handler && canThrow) {
                const catchScope = createScope(scope);
                const param = node.handler.param;
                if (param) {
                    for (const name of collectPatternNames(param)) {
                        catchScope.vars[name] = UNKNOWN;
                    }
                }
                tryThrowStack.push(handlerContext);
                try {
                    if (certainThrow || blockTerminal) {
                        handlerResult = scan(node.handler.body, catchScope, varScope, cssFile);
                    } else {
                        const catchState = snapshotScopeState(scope);
                        handlerResult = scan(node.handler.body, catchScope, varScope, cssFile);
                        restoreScopeState(catchState);
                    }
                } finally {
                    tryThrowStack.pop();
                }
            }
            const finalResult = node.finalizer
                ? scan(node.finalizer, scope, varScope, cssFile)
                : false;
            if (finalResult) return finalResult;
            const handlerThrows = Boolean(node.handler && canThrow) && (
                handlerResult === 'throw' ||
                resultOutcomes(handlerResult).includes('throw') ||
                handlerContext.mayThrow);
            if (handlerThrows) markThrowUpward();
            if (!node.handler && tryContext.mayThrow) markThrowUpward();
            if (certainThrow) {
                return node.handler ? handlerResult : 'throw';
            }
            if (blockTerminal) {
                if (canThrow && node.handler) {
                    // Non-throw terminal paths bypass the handler; a throwing
                    // path enters it. If catch can complete normally the code
                    // after try remains reachable.
                    if (!handlerResult) return false;
                    return makeTerminalResult([
                        ...blockOutcomes.filter(outcome => outcome !== 'throw'),
                        ...resultOutcomes(handlerResult),
                    ]);
                }
                return blockResult;
            }
            // A non-terminal try block completes normally; a return inside catch
            // only applies when an exception actually occurred.
            return false;
        }
        if (node.type === 'WhileStatement') {
            const condition = evaluateKnownCondition(node.test, scopeEnv(scope));
            scan(node.test, scope, varScope, cssFile);
            if (condition.known && !condition.value) return false;
            if (!condition.known) {
                const loopState = snapshotScopeState(scope);
                scanSpeculative(node.body, scope, varScope, cssFile);
                restoreScopeState(loopState);
                invalidateSpeculativeWrites(node.body, scope);
                return false;
            }
            const loopLabels = labeledLoops.get(node);
            const isLoopBreak = result => result === 'break' ||
                (loopLabels && String(result).startsWith('break:') && loopLabels.has(String(result).slice(6)));
            const isLoopContinue = result => result === 'continue' ||
                (loopLabels && String(result).startsWith('continue:') && loopLabels.has(String(result).slice(9)));
            const constantTrue = isAlwaysTruthyLoopTest(node.test, scope, node.body, null);
            const breakTargets = loopBodyCanBreakOut(node.body, loopLabels || new Set(), scope);
            const bodyCanBreak = breakTargets.own;
            const outerBreakLabels = breakTargets.outer;
            const outerBreakResult = () => makeTerminalResult(
                [...outerBreakLabels].map(label => 'break:' + label));
            const normalAction = () => constantTrue && !bodyCanBreak && outerBreakLabels.size === 0
                ? 'terminal' : 'continue';
            const handleBody = (result, mayBreak) => {
                if (!result) return normalAction();
                if (isLoopBreak(result)) return 'exit';
                if (isLoopContinue(result)) return normalAction();
                if (isTerminalResult(result)) {
                    const action = classifyTerminalLoopResult(result, loopLabels, constantTrue);
                    if (action === 'normal') return normalAction();
                    return action;
                }
                return 'propagate';
            };
            let iterations = 0;
            while (iterations < MAX_STATIC_LOOP_ITERATIONS) {
                if (!consumeLoopIteration()) {
                    invalidateSpeculativeWrites(node.body, scope);
                    return false;
                }
                const beforeState = scopeSnapshot(scope);
                const {result: bodyResult, mayBreak} = scanLoopIteration(node, () =>
                    scanLoopBody(node.body, scope, varScope, cssFile, loopLabels));
                const action = handleBody(bodyResult, mayBreak);
                if (action === 'exit') return false;
                if (action === 'terminal') return true;
                if (action === 'propagate') return bodyResult;
                const nextCondition = evaluateKnownCondition(node.test, scopeEnv(scope));
                if (nextCondition.known && !nextCondition.value) return false;
                if (!nextCondition.known) return false;
                if (scopeSnapshot(scope) === beforeState) {
                    if (mayBreak) return false;
                    if (constantTrue && bodyCanBreak) return false;
                    if (constantTrue && outerBreakLabels.size > 0) return outerBreakResult();
                    return nodeHasPossibleSideEffects(node.body, scope) ? false : true;
                }
                iterations += 1;
            }
            invalidateSpeculativeWrites(node.body, scope);
            return false;
        }
        if (node.type === 'DoWhileStatement') {
            const loopLabels = labeledLoops.get(node);
            const isLoopBreak = result => result === 'break' ||
                (loopLabels && String(result).startsWith('break:') && loopLabels.has(String(result).slice(6)));
            const isLoopContinue = result => result === 'continue' ||
                (loopLabels && String(result).startsWith('continue:') && loopLabels.has(String(result).slice(9)));
            const constantTrue = isAlwaysTruthyLoopTest(node.test, scope, node.body, null);
            const breakTargets = loopBodyCanBreakOut(node.body, loopLabels || new Set(), scope);
            const bodyCanBreak = breakTargets.own;
            const outerBreakLabels = breakTargets.outer;
            const outerBreakResult = () => makeTerminalResult(
                [...outerBreakLabels].map(label => 'break:' + label));
            const normalAction = () => constantTrue && !bodyCanBreak && outerBreakLabels.size === 0
                ? 'terminal' : 'continue';
            const handleBody = (result, mayBreak) => {
                if (!result) return normalAction();
                if (isLoopBreak(result)) return 'exit';
                if (isLoopContinue(result)) return normalAction();
                if (isTerminalResult(result)) {
                    const action = classifyTerminalLoopResult(result, loopLabels, constantTrue);
                    if (action === 'normal') return normalAction();
                    return action;
                }
                return 'propagate';
            };
            if (!consumeLoopIteration()) return false;
            const beforeInitialState = scopeSnapshot(scope);
            const {result: bodyResult, mayBreak: initialBreak} = scanLoopIteration(node, () => scanLoopBody(
                node.body, scope, varScope, cssFile, loopLabels
            ));
            const initialAction = handleBody(bodyResult, initialBreak);
            if (initialAction === 'exit') return false;
            if (initialAction === 'terminal') return true;
            if (initialAction === 'propagate') return bodyResult;
            scan(node.test, scope, varScope, cssFile);
            const condition = evaluateKnownCondition(node.test, scopeEnv(scope));
            if (condition.known && !condition.value) return false;
            if (!condition.known) return false;
            if (scopeSnapshot(scope) === beforeInitialState) {
                if (initialBreak) return false;
                if (constantTrue && bodyCanBreak) return false;
                if (constantTrue && outerBreakLabels.size > 0) return outerBreakResult();
                return nodeHasPossibleSideEffects(node.body, scope) ? false : true;
            }
            let iterations = 1;
            while (iterations < MAX_STATIC_LOOP_ITERATIONS) {
                if (!consumeLoopIteration()) {
                    invalidateSpeculativeWrites(node.body, scope);
                    return false;
                }
                const beforeState = scopeSnapshot(scope);
                const {result: repeated, mayBreak} = scanLoopIteration(node, () =>
                    scanLoopBody(node.body, scope, varScope, cssFile, loopLabels));
                const repeatedAction = handleBody(repeated, mayBreak);
                if (repeatedAction === 'exit') return false;
                if (repeatedAction === 'terminal') return true;
                if (repeatedAction === 'propagate') return repeated;
                const nextCondition = evaluateKnownCondition(node.test, scopeEnv(scope));
                if (nextCondition.known && !nextCondition.value) return false;
                if (!nextCondition.known) return false;
                if (scopeSnapshot(scope) === beforeState) {
                    if (mayBreak) return false;
                    if (constantTrue && bodyCanBreak) return false;
                    if (constantTrue && outerBreakLabels.size > 0) return outerBreakResult();
                    return nodeHasPossibleSideEffects(node.body, scope) ? false : true;
                }
                iterations += 1;
            }
            invalidateSpeculativeWrites(node.body, scope);
            return false;
        }
        if (node.type === 'ForStatement') {
            const initDeclaration = node.init && node.init.type === 'VariableDeclaration' ? node.init : null;
            const lexicalInit = Boolean(initDeclaration) &&
                (initDeclaration.kind === 'let' || initDeclaration.kind === 'const');
            const loopScope = lexicalInit ? createScope(scope) : scope;
            if (lexicalInit) {
                for (const declaration of initDeclaration.declarations) {
                    for (const name of collectPatternNames(declaration.id)) {
                        loopScope.vars[name] = UNKNOWN;
                    }
                }
            }
            if (node.init) {
                scan(node.init, loopScope, lexicalInit ? loopScope : varScope, cssFile);
            }
            if (node.test) scan(node.test, loopScope, varScope, cssFile);
            const loopLabels = labeledLoops.get(node);
            const isLoopBreak = result => result === 'break' ||
                (loopLabels && String(result).startsWith('break:') && loopLabels.has(String(result).slice(6)));
            const isLoopContinue = result => result === 'continue' ||
                (loopLabels && String(result).startsWith('continue:') && loopLabels.has(String(result).slice(9)));
            const constantTrue = isAlwaysTruthyLoopTest(node.test, loopScope, node.body, node.update);
            const breakTargets = loopBodyCanBreakOut(node.body, loopLabels || new Set(), loopScope);
            const bodyCanBreak = breakTargets.own;
            const outerBreakLabels = breakTargets.outer;
            const outerBreakResult = () => makeTerminalResult(
                [...outerBreakLabels].map(label => 'break:' + label));
            const normalAction = () => constantTrue && !bodyCanBreak && outerBreakLabels.size === 0
                ? 'terminal' : 'continue';
            const handleBody = (result, mayBreak) => {
                if (!result) return normalAction();
                if (isLoopBreak(result)) return 'exit';
                if (isLoopContinue(result)) return normalAction();
                if (isTerminalResult(result)) {
                    const action = classifyTerminalLoopResult(result, loopLabels, constantTrue);
                    if (action === 'normal') return normalAction();
                    return action;
                }
                return 'propagate';
            };
            let iterations = 0;
            while (iterations < MAX_STATIC_LOOP_ITERATIONS) {
                const condition = node.test
                    ? evaluateKnownCondition(node.test, scopeEnv(loopScope))
                    : {known: true, value: true};
                if (condition.known && !condition.value) return false;
                if (!condition.known) {
                    if (!consumeLoopIteration()) return false;
                    const loopState = snapshotScopeState(loopScope);
                    scanSpeculative(node.body, loopScope, varScope, cssFile);
                    restoreScopeState(loopState);
                    scanSpeculative(node.update, loopScope, varScope, cssFile);
                    restoreScopeState(loopState);
                    invalidateSpeculativeWrites(node.body, loopScope);
                    if (node.update) invalidateSpeculativeWrites(node.update, loopScope);
                    return false;
                }
                if (!consumeLoopIteration()) {
                    invalidateSpeculativeWrites(node.body, loopScope);
                    if (node.update) invalidateSpeculativeWrites(node.update, loopScope);
                    return false;
                }
                const beforeState = scopeSnapshot(loopScope);
                const {result: bodyResult, mayBreak} = scanLoopIteration(node, () => scanLoopBody(
                    node.body, loopScope, varScope, cssFile, loopLabels
                ));
                const action = handleBody(bodyResult, mayBreak);
                if (action === 'exit') return false;
                if (action === 'terminal') return true;
                if (action === 'propagate') return bodyResult;
                if (node.update) scan(node.update, loopScope, varScope, cssFile);
                iterations += 1;
                const nextCondition = node.test
                    ? evaluateKnownCondition(node.test, scopeEnv(loopScope))
                    : {known: true, value: true};
                if (nextCondition.known && !nextCondition.value) return false;
                if (nextCondition.known && scopeSnapshot(loopScope) === beforeState) {
                    if (mayBreak) return false;
                    if (constantTrue && bodyCanBreak) return false;
                    if (constantTrue && outerBreakLabels.size > 0) return outerBreakResult();
                    return nodeHasPossibleSideEffects(node.body, loopScope) ||
                        (node.update && nodeHasPossibleSideEffects(node.update, loopScope)) ? false : true;
                }
            }
            invalidateSpeculativeWrites(node.body, loopScope);
            if (node.update) invalidateSpeculativeWrites(node.update, loopScope);
            return false;
        }
        if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
            let definitelyEmpty = false;
            let definitelyNonEmpty = false;
            let definitelyThrows = false;
            let maybeThrows = false;
            let knownItems = null;
            let augmentedIteratorKind = null;
            let augmentedIteratorFunction = null;
            let augmentedIteratorThrowsAfterBody = false;
            let pendingGeneratorOwner = null;
            let pendingGeneratorName = null;
            let pendingGenerator = null;
            if (node.type === 'ForOfStatement' && node.right) {
                const right = node.right;
                if (right.type === 'NewExpression' && right.callee && right.callee.type === 'Identifier' &&
                    NON_ITERABLE_NEW_BUILTINS.has(right.callee.name) &&
                    !identifierIsBound(scope, right.callee.name)) {
                    definitelyThrows = true;
                } else if (right.type === 'CallExpression' && right.callee && right.callee.type === 'Identifier' &&
                    NON_ITERABLE_CALL_BUILTINS.has(right.callee.name) &&
                    !identifierIsBound(scope, right.callee.name)) {
                    definitelyThrows = true;
                } else if (right.type === 'Identifier' && isIteratorAugmented(scope, right.name)) {
                    const record = lookupFunction(scope, right.name);
                    augmentedIteratorKind = getIteratorKind(scope, right.name) || 'custom';
                    augmentedIteratorFunction = record && record.fn ? record.fn : null;
                } else if (right.type === 'Identifier' && (() => {
                    const owner = bindingScopeFor(scope, right.name);
                    return Boolean(owner && owner.generatorCallInfo &&
                        owner.generatorCallInfo.has(right.name));
                })()) {
                    const owner = bindingScopeFor(scope, right.name);
                    const pending = owner.generatorCallInfo.get(right.name);
                    pendingGeneratorOwner = owner;
                    pendingGeneratorName = right.name;
                    pendingGenerator = pending;
                    augmentedIteratorKind = classifyIteratorFunction(pending.fn, {
                        undefinedShadowed: pending.undefinedShadowed,
                        strict: pending.strict,
                    }, pending.args, pending.bindings || null);
                    augmentedIteratorFunction = pending.fn;
                } else if (right.type === 'Identifier' && lookupFunction(scope, right.name)) {
                    definitelyThrows = true;
                } else if (right.type === 'UnaryExpression' &&
                    ['!', '+', '-', '~', 'delete', 'void'].includes(right.operator)) {
                    definitelyThrows = true;
                }
            }
            if (node.right) {
                const iterable = tryEvaluate(node.right, scope);
                if (iterable.known) {
                    const value = iterable.value;
                    if (node.type === 'ForInStatement') {
                        if (value === null || value === undefined) {
                            definitelyEmpty = true;
                        } else if (typeof value === 'string') {
                            knownItems = Array.from({length: value.length}, (_, index) => String(index));
                        } else if (typeof value === 'object' || typeof value === 'function') {
                            knownItems = Object.keys(value);
                        } else {
                            definitelyEmpty = true;
                        }
                        if (knownItems) {
                            definitelyEmpty = knownItems.length === 0;
                            definitelyNonEmpty = knownItems.length > 0;
                        }
                    } else if (value === null || value === undefined) {
                        definitelyThrows = true;
                    } else if (Array.isArray(value) || typeof value === 'string') {
                        const prototypeKey = Array.isArray(value) ? 'Array.prototype' : 'String.prototype';
                        if (maybeCallableIteratorPrototypeMembers.has(prototypeKey)) {
                            maybeThrows = true;
                        } else if (modifiedIteratorPrototypeMembers.has(prototypeKey)) {
                            if (!knownCallableIteratorMembers.has(prototypeKey)) definitelyThrows = true;
                        } else if (Array.isArray(value)) {
                            knownItems = value;
                            definitelyEmpty = value.length === 0;
                            definitelyNonEmpty = value.length > 0;
                        } else {
                            knownItems = Array.from(value);
                            definitelyEmpty = knownItems.length === 0;
                            definitelyNonEmpty = knownItems.length > 0;
                        }
                    } else if (typeof value !== 'object' && typeof value !== 'function') {
                        definitelyThrows = true;
                    } else if (typeof value === 'function') {
                        definitelyThrows = true;
                    } else {
                        // Plain objects, regexps, and dates are not iterable and throw before the body executes.
                        const iterableTag = Object.prototype.toString.call(value);
                        if (iterableTag === '[object Object]' || iterableTag === '[object RegExp]' ||
                            iterableTag === '[object Date]' || iterableTag === '[object Error]' ||
                            iterableTag === '[object Number]' || iterableTag === '[object Boolean]' ||
                            iterableTag === '[object Symbol]' || iterableTag === '[object BigInt]') {
                            definitelyThrows = true;
                        }
                    }
                }
            }
            let directGeneratorCall = null;
            let builtDirectGenerator = null;
            if (node.type === 'ForOfStatement' && !pendingGenerator && node.right &&
                node.right.type === 'CallExpression') {
                const direct = resolveDirectGeneratorCall(node.right, scope);
                if (direct) {
                    builtDirectGenerator = buildPendingGeneratorCall(direct, scope,
                        varScope, cssFile);
                    if (builtDirectGenerator.result) {
                        if (builtDirectGenerator.result === 'throw' ||
                            builtDirectGenerator.result === true) {
                            markThrowUpward();
                            return 'throw';
                        }
                        return builtDirectGenerator.result;
                    }
                    directGeneratorCall = direct;
                    pendingGenerator = builtDirectGenerator.pending;
                    augmentedIteratorKind = classifyIteratorFunction(pendingGenerator.fn, {
                        undefinedShadowed: pendingGenerator.undefinedShadowed,
                        strict: pendingGenerator.strict,
                    }, pendingGenerator.args, pendingGenerator.bindings || null);
                    augmentedIteratorFunction = pendingGenerator.fn;
                }
            }
            if (augmentedIteratorKind && node.right &&
                (node.right.type === 'Identifier' || directGeneratorCall)) {
                if (augmentedIteratorKind === 'incompatible') {
                    knownItems = null;
                    definitelyEmpty = false;
                    definitelyNonEmpty = false;
                    definitelyThrows = true;
                } else if (augmentedIteratorKind === 'empty') {
                    definitelyThrows = false;
                    maybeThrows = false;
                    knownItems = [];
                    definitelyEmpty = true;
                    definitelyNonEmpty = false;
                } else if (augmentedIteratorKind === 'yieldThenThrow') {
                    definitelyThrows = false;
                    maybeThrows = false;
                    knownItems = null;
                    definitelyEmpty = false;
                    definitelyNonEmpty = true;
                    augmentedIteratorThrowsAfterBody = true;
                } else if (augmentedIteratorKind === 'arrayLike') {
                    definitelyThrows = false;
                    maybeThrows = false;
                    if (!augmentedIteratorFunction || !Array.isArray(augmentedIteratorFunction.params)) {
                        knownItems = null;
                        definitelyEmpty = false;
                        definitelyNonEmpty = true;
                    } else {
                        const params = augmentedIteratorFunction.params;
                        let declaredLength = 0;
                        for (const param of params) {
                            if (!param || param.type === 'AssignmentPattern' || param.type === 'RestElement') break;
                            declaredLength += 1;
                        }
                        knownItems = Array.from({length: declaredLength}, () => undefined);
                        definitelyEmpty = knownItems.length === 0;
                        definitelyNonEmpty = knownItems.length > 0;
                    }
                } else {
                    definitelyThrows = false;
                    maybeThrows = false;
                    knownItems = null;
                    definitelyEmpty = false;
                    definitelyNonEmpty = true;
                }
            }
            const loopScope = createScope(scope);
            const loopLabels = labeledLoops.get(node);
            const isLoopBreak = result => result === 'break' ||
                (loopLabels && String(result).startsWith('break:') && loopLabels.has(String(result).slice(6)));
            const isLoopContinue = result => result === 'continue' ||
                (loopLabels && String(result).startsWith('continue:') && loopLabels.has(String(result).slice(9)));
            const handleBody = result => {
                if (!result) return 'continue';
                if (isLoopBreak(result)) return 'exit';
                if (isLoopContinue(result)) return 'continue';
                if (isTerminalResult(result)) return classifyTerminalLoopResult(result, loopLabels, false);
                return 'propagate';
            };
            if (node.right && !directGeneratorCall) {
                scan(node.right, scope, varScope, cssFile);
            }
            if (pendingGenerator) {
                if (pendingGenerator.done && pendingGenerator.started) {
                    augmentedIteratorThrowsAfterBody = false;
                    definitelyThrows = false;
                    maybeThrows = false;
                    knownItems = [];
                    definitelyEmpty = true;
                    definitelyNonEmpty = false;
                } else if (!pendingGenerator.done) {
                    const advance = advanceGeneratorInvocation(pendingGenerator, scope,
                        varScope, cssFile);
                    pendingGenerator = advance.pending;
                    updatePendingGeneratorInfo(pendingGeneratorOwner, pendingGeneratorName,
                        pendingGenerator);
                    if (advance.result === 'throw') {
                        markThrowUpward();
                        return 'throw';
                    }
                    if (!advance.suspended && pendingGenerator.done &&
                        augmentedIteratorKind !== 'incompatible') {
                        augmentedIteratorThrowsAfterBody = false;
                        definitelyThrows = false;
                        maybeThrows = false;
                        knownItems = [];
                        definitelyEmpty = true;
                        definitelyNonEmpty = false;
                    }
                }
                if (augmentedIteratorKind === 'empty' && !pendingGenerator.done) {
                    const drained = drainGeneratorInvocation(pendingGeneratorOwner,
                        pendingGeneratorName, pendingGenerator, scope, varScope, cssFile);
                    pendingGenerator = drained.pending;
                    if (drained.result === 'throw') {
                        markThrowUpward();
                        return 'throw';
                    }
                }
            }
            if (definitelyThrows) {
                markThrowUpward();
                return 'throw';
            }
            if (maybeThrows) {
                markThrowUpward();
                return false;
            }
            if (definitelyEmpty) return false;
            if (node.left) {
                if (node.left.type === 'VariableDeclaration') {
                    const lexical = node.left.kind === 'let' || node.left.kind === 'const';
                    for (const declaration of node.left.declarations) {
                        for (const name of collectPatternNames(declaration.id)) {
                            if (lexical) {
                                loopScope.vars[name] = UNKNOWN;
                            } else {
                                varScope.vars[name] = UNKNOWN;
                                varScope.functions.delete(name);
                            }
                        }
                    }
                } else if (node.left.type === 'Identifier') {
                    const target = assignmentTargetScope(scope, node.left.name);
                    target.vars[node.left.name] = UNKNOWN;
                    target.functions.delete(node.left.name);
                } else {
                    scan(node.left, scope, varScope, cssFile);
                }
            }
            if (definitelyNonEmpty) {
                if (!knownItems || knownItems.length > MAX_STATIC_LOOP_ITERATIONS) {
                    const itemState = snapshotScopeState(loopScope);
                    const bodyResult = scan(node.body, loopScope, varScope, cssFile);
                    restoreScopeState(itemState, {preserveIteratorPrototypeState: true});
                    invalidateSpeculativeWrites(node.body, loopScope);
                    const action = handleBody(bodyResult);
                    if (action === 'exit') {
                        if (pendingGenerator) {
                            pendingGenerator = closePendingGenerator(pendingGeneratorOwner,
                                pendingGeneratorName, pendingGenerator);
                        }
                        return false;
                    }
                    if (action === 'propagate') {
                        if (pendingGenerator) {
                            pendingGenerator = closePendingGenerator(pendingGeneratorOwner,
                                pendingGeneratorName, pendingGenerator);
                        }
                        return bodyResult;
                    }
                    if (pendingGenerator) {
                        const drained = drainGeneratorInvocation(pendingGeneratorOwner,
                            pendingGeneratorName, pendingGenerator, scope, varScope, cssFile);
                        pendingGenerator = drained.pending;
                        if (drained.result === 'throw') {
                            markThrowUpward();
                            return 'throw';
                        }
                    }
                    if (augmentedIteratorThrowsAfterBody) {
                        markThrowUpward();
                        return 'throw';
                    }
                    return false;
                }
                const bindLoopValue = value => {
                    if (!node.left) return;
                    if (node.left.type === 'VariableDeclaration') {
                        const lexical = node.left.kind === 'let' || node.left.kind === 'const';
                        for (const declaration of node.left.declarations || []) {
                            if (declaration.id && declaration.id.type === 'Identifier') {
                                const target = lexical ? loopScope : varScope;
                                target.vars[declaration.id.name] = value;
                                target.functions.delete(declaration.id.name);
                            } else {
                                for (const name of collectPatternNames(declaration.id)) {
                                    const target = lexical ? loopScope : varScope;
                                    target.vars[name] = UNKNOWN;
                                    target.functions.delete(name);
                                }
                            }
                        }
                    } else if (node.left.type === 'Identifier') {
                        const target = assignmentTargetScope(scope, node.left.name);
                        target.vars[node.left.name] = value;
                        target.functions.delete(node.left.name);
                    } else if (node.left.type === 'MemberExpression' && node.left.object &&
                        node.left.object.type === 'Identifier') {
                        let container = null;
                        try {
                            const currentEnv = scopeEnv(scope);
                            container = currentEnv[node.left.object.name];
                            if (container && typeof container === 'object') {
                                const key = propertyName(node.left, currentEnv);
                                if (Array.isArray(container)) {
                                    if (/^(?:0|[1-9]\d*)$/.test(key)) {
                                        recordContainerMutation(container, Number(key), value);
                                    }
                                } else {
                                    recordContainerMutation(container, key, value);
                                }
                            }
                        } catch (error) {
                            // Dynamic member loop targets cannot update static state safely.
                        }
                        if (!container || typeof container !== 'object') {
                            const target = assignmentTargetScope(scope, node.left.object.name);
                            target.vars[node.left.object.name] = UNKNOWN;
                            target.functions.delete(node.left.object.name);
                        }
                    }
                };
                for (const item of knownItems) {
                    if (!consumeLoopIteration()) {
                        invalidateSpeculativeWrites(node.body, loopScope);
                        return false;
                    }
                    bindLoopValue(item);
                    const bodyResult = scanLoopIteration(node, () =>
                        scan(node.body, loopScope, varScope, cssFile));
                    const action = handleBody(bodyResult);
                    if (action === 'exit') {
                        if (pendingGenerator) {
                            pendingGenerator = closePendingGenerator(pendingGeneratorOwner,
                                pendingGeneratorName, pendingGenerator);
                        }
                        return false;
                    }
                    if (action === 'propagate') {
                        if (pendingGenerator) {
                            pendingGenerator = closePendingGenerator(pendingGeneratorOwner,
                                pendingGeneratorName, pendingGenerator);
                        }
                        return bodyResult;
                    }
                }
                if (pendingGenerator) {
                    const drained = drainGeneratorInvocation(pendingGeneratorOwner,
                        pendingGeneratorName, pendingGenerator, scope, varScope, cssFile);
                    pendingGenerator = drained.pending;
                    if (drained.result === 'throw') {
                        markThrowUpward();
                        return 'throw';
                    }
                }
                return false;
            }
            if (!consumeLoopIteration()) return false;
            const loopState = snapshotScopeState(scope);
            scanSpeculative(node.body, loopScope, varScope, cssFile);
            restoreScopeState(loopState);
            invalidateSpeculativeWrites(node.body, loopScope);
            return false;
        }
        if (node.type === 'CatchClause') return false;
        if (node.type === 'UnaryExpression' && node.operator === 'delete' &&
            node.argument && node.argument.type === 'MemberExpression') {
            const iteratorTargetName = iteratorMemberObjectName(node.argument);
            const iteratorTargetKey = iteratorMemberObjectKey(node.argument);
            if (iteratorTargetName || iteratorTargetKey) {
                if (iteratorTargetName) clearIteratorAugmented(scope, iteratorTargetName);
                if (iteratorTargetKey) {
                    if (isIteratorPrototypeMemberKey(iteratorTargetKey)) {
                        modifiedIteratorPrototypeMembers.add(iteratorTargetKey);
                    }
                    knownCallableIteratorMembers.delete(iteratorTargetKey);
                    maybeCallableIteratorPrototypeMembers.delete(iteratorTargetKey);
                    knownIteratorMemberValues.delete(iteratorTargetKey);
                }
                return false;
            }
        }
        if (node.type === 'MemberExpression') {
            if (node.object) {
                const objectResult = scan(node.object, scope, varScope, cssFile);
                if (objectResult) return objectResult;
            }
            if (node.computed && node.property) {
                const propertyResult = scan(node.property, scope, varScope, cssFile);
                if (propertyResult) return propertyResult;
            }
            if (!node.optional && memberObjectDefinitelyNullish(node.object, scope)) {
                markThrowUpward();
                return 'throw';
            }
            return false;
        }
        if (node.type === 'SequenceExpression') {
            const handled = scanSanitizedLogicalMemberAssignment(node, scope, varScope, cssFile);
            if (handled !== null) return handled;
            for (const expression of node.expressions || []) {
                const result = scan(expression, scope, varScope, cssFile);
                if (result) return result;
            }
            return false;
        }
        if (node.type === 'CallExpression') {
            return scanCall(node, scope, varScope, cssFile) || false;
        }
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
            const value = node[key];
            if (value && typeof value === 'object') {
                const result = scan(value, scope, varScope, cssFile);
                if (result === 'throw') return result;
            }
        }
        return false;
    }
    let rootStrict = false;
    for (const statement of program.body || []) {
        if (!statement || statement.directive === undefined) break;
        if (statement.directive === 'use strict') {
            rootStrict = true;
            break;
        }
    }
    rootScope.strict = rootStrict;
    hoistVariables(program, rootScope);
    prepareStatements(program.body, rootScope);
    for (const statement of program.body) {
        if (scan(statement, rootScope, rootScope, defaultCssFile)) break;
    }
    return found;
}

function hasRecoverableStylePayload(data, table) {
    const hasTableEntry = key => {
        if (!table) return false;
        let value;
        if (Array.isArray(table)) {
            const index = Number(key);
            if (!Number.isInteger(index) || index < 0 || index >= table.length) return false;
            value = table[index];
        } else {
            if (!Object.prototype.hasOwnProperty.call(table, String(key))) return false;
            value = table[String(key)];
        }
        if (value === null || value === undefined) return false;
        if (Array.isArray(value)) return value.length > 0;
        if (value && typeof value === 'object') return Object.keys(value).length > 0;
        return false;
    };
    if (Array.isArray(data)) {
        if (data.length === 0) return false;
        let hasLocalContent = false;
        for (const entry of data) {
            if (Array.isArray(entry) && entry[0] === 2) {
                if (hasTableEntry(entry[1])) return true;
                continue;
            }
            if (typeof entry === 'string' || typeof entry === 'number' || Array.isArray(entry)) {
                hasLocalContent = true;
            }
        }
        return hasLocalContent;
    }
    if (typeof data === 'number' || typeof data === 'string') return hasTableEntry(data);
    if (data && typeof data === 'object') return Object.keys(data).length > 0;
    return false;
}

function hasRecoverableStyleData(scriptCode) {
    let table = null;
    try {
        table = extractStaticStylesheetData(scriptCode);
    } catch (error) {
        table = null;
    }
    const initialEnv = Object.create(null);
    if (table && typeof table === 'object') initialEnv._C = table;
    let recoverable = false;
    try {
        scanStaticStyleCalls(scriptCode, {
            initialEnv,
            onCall(cssFile, data) {
                if (hasRecoverableStylePayload(data, table)) recoverable = true;
            },
        });
        return recoverable;
    } catch (error) {
        return false;
    }
}

function baseStylesheetName(id) {
    const key = String(id);
    if (/^(?:0|[1-9]\d*)$/.test(key)) return key + '.wxss';
    const digest = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
    return 'shared-' + digest + '.wxss';
}

function resolveWxssOutput(root, candidate, source) {
    return resolveContained(root, candidate, 'fallback.wxss.output_unsafe', source);
}

function doWxss(dir, cb, mainDir, nowDir) {
    let saveDir = path.resolve(dir);
    let isSubPkg = mainDir && mainDir.length > 0;
    if (isSubPkg) {
        saveDir = path.resolve(mainDir)
    }

    let runList = Object.create(null), pureData = Object.create(null), result = Object.create(null),
        actualPure = Object.create(null), importCnt = Object.create(null), frameName = "", onlyTest = true,
        blockCss = [];//custom block css file which won't be imported by others.(no extension name)
    const unresolvedImports = new Set();
    const staticAstCache = new Map();

    function isPureReference(value) {
        return (typeof value === 'number' || typeof value === 'string') && hasOwn(pureData, value);
    }

    function reportUnresolvedImport(value, cssFile) {
        const key = `${cssFile}\0${String(value)}`;
        if (unresolvedImports.has(key)) return;
        unresolvedImports.add(key);
        diagnostics.partial(
            'fallback.wxss.unresolved_import',
            'A statically referenced shared WXSS entry was missing and has been omitted.',
            cssFile
        );
    }

    function reportImportCycle(cssFile) {
        diagnostics.partial(
            'fallback.wxss.import_cycle',
            'A cycle in the shared WXSS import table was detected and safely omitted.',
            cssFile
        );
    }

    function cssRebuild(data) {//need to bind this as {cssFile:__name__} before call
			let cssFile;

        function statistic(data, ancestors = new Set()) {
            function addStat(id) {
                if (!isPureReference(id)) {
                    reportUnresolvedImport(id, cssFile);
                    return;
                }
                const key = String(id);
                if (ancestors.has(key)) {
                    reportImportCycle(cssFile);
                    return;
                }
                const firstImport = !hasOwn(importCnt, key);
                importCnt[key] = firstImport ? 1 : importCnt[key] + 1;
                if (!firstImport) return;
                const nestedAncestors = new Set(ancestors);
                nestedAncestors.add(key);
                statistic(pureData[key], nestedAncestors);
				}

            if (isPureReference(data)) return addStat(data);
            if (!Array.isArray(data)) return;
            for (const content of data) {
                if (Array.isArray(content) && content[0] === 2) addStat(content[1]);
            }
        }

        function makeup(data, ancestors = new Set()) {
            let isPure = isPureReference(data);
            if (onlyTest) {
					statistic(data);
                if (!isPure) {
                    if (
                        Array.isArray(data) &&
                        data.length === 1 &&
                        Array.isArray(data[0]) &&
                        data[0][0] === 2 &&
                        isPureReference(data[0][1])
                    ) {
                        data = data[0][1];
                        isPure = true;
                    }
						else return "";
					}
                if (!hasOwn(actualPure, data) && !blockCss.includes(wu.changeExt(wu.toDir(cssFile, frameName), ""))) {
                    console.log("Regard " + cssFile + " as pure import file.");
                    actualPure[data] = cssFile;
					}
					return "";
				}
            let nestedAncestors = ancestors;
            if (isPure) {
                const key = String(data);
                if (ancestors.has(key)) {
                    reportImportCycle(cssFile);
                    return "/*! Cyclic static WXSS import omitted. */";
                }
                nestedAncestors = new Set(ancestors);
                nestedAncestors.add(key);
            }
            let res = [], attach = "";
            if (isPure && actualPure[data] != cssFile) {
                if (hasOwn(actualPure, data)) return '@import "' + wu.changeExt(wu.toDir(actualPure[data], cssFile), ".wxss") + '";\n';
                else {
                    res.push("/*! Import by _C[" + data + "], whose real path we cannot found. */");
                    attach = "/*! Import end */";
					}
				}
            let exactData = isPure ? pureData[data] : data;
            if (!Array.isArray(exactData)) {
                reportUnresolvedImport(data, cssFile);
                return "/*! Unresolved static WXSS import omitted. */";
            }
            for (const content of exactData)
                if (Array.isArray(content)) {
                    switch (content[0]) {
                        case 0://rpx
                            res.push(content[1] + "rpx");
                            break;
                        case 1://add suffix, ignore it for restoring correct!
                            break;
                        case 2://import
                            if (isPureReference(content[1])) res.push(makeup(content[1], nestedAncestors));
                            else {
                                reportUnresolvedImport(content[1], cssFile);
                                res.push("/*! Unresolved static WXSS import omitted. */");
                            }
                            break;
						}
                } else if (typeof content === 'string' || typeof content === 'number') res.push(content);
            return res.join("") + attach;
        }

        return () => {
            cssFile = this.cssFile;
            if (!hasOwn(result, cssFile)) result[cssFile] = "";
            result[cssFile] += makeup(data);
			};
		}

    function runStatic(name, code) {
        const env = Object.create(null);
        env._C = pureData;
        try {
            let ast = staticAstCache.get(name);
            if (!ast || ast.code !== code) {
                ast = {code, value: parseScript(code)};
                staticAstCache.set(name, ast);
            }
            scanStaticStyleCalls(code, {
                program: ast.value,
                initialEnv: env,
                defaultCssFile: name,
                resolveCssFile: entry => relativeContained(
                    saveDir,
                    entry,
                    'fallback.wxss.registry_output_unsafe',
                    name
                ),
                onInvalidEntry: error => diagnostics.partial(
                    'fallback.wxss.registry_entry_invalid',
                    `Skipped invalid WXSS registry entry: ${error.message}`,
                    name
                ),
                onCall: (cssFile, data) => {
                    cssRebuild.call({cssFile}, data)();
                },
                warnDynamic: true,
            });
        } catch (e) {
            diagnostics.partial('fallback.wxss.static_parse_failed', `WXSS static extraction failed: ${e.message}`, name);
            console.error("WXSS static extraction failed:", e.message);
        }
    }

    function preRun(dir, frameFile, mainCode, files, cb) {
		wu.addIO(cb);
        runList['app.wxss'] = mainCode;
        const sourceRoot = path.resolve(nowDir || dir);

        for (let name of files) {
            if (name != frameFile) {
                wu.get(name, code => {
                    // WeChat 4.x page scaffolds are HTML documents whose inline
                    // script only calls setCssToHead with an empty stylesheet.
                    // The real shared styles live in app-wxss.js, so parsing the
                    // HTML markup as JavaScript would only report a false failure.
                    if (/\.html?$/i.test(name) && code.trimStart().startsWith('<')) return;
                    code = code.replace(/display:-webkit-box;display:-webkit-flex;/gm, '');
                    code = code.slice(0, code.indexOf("\n"));
                    if (code.indexOf("setCssToHead(") > -1) {
                        const sourceRelative = path.relative(sourceRoot, path.resolve(name)).split(path.sep).join('/');
                        const outputRelative = relativeContained(
                            saveDir,
                            sourceRelative,
                            'fallback.wxss.scanned_output_unsafe',
                            name
                        );
                        if (outputRelative) runList[outputRelative] = code.slice(code.indexOf("setCssToHead("));
                    }
                });
            }
        }
    }

    function runOnce() {
        for (const name of Object.keys(runList)) runStatic(name, runList[name]);
    }

    function transformCss(style) {
        let ast = csstree.parse(style);
        csstree.walk(ast, function (node) {
            if (node.type == "Comment") {//Change the comment because the limit of css-tree
                node.type = "Raw";
                node.value = "\n/*" + node.value + "*/\n";
			}
            if (node.type == "TypeSelector") {
                if (node.name.startsWith("wx-")) node.name = node.name.slice(3);
                else if (node.name == "body") node.name = "page";
			}
            if (node.children) {
                const removeType = ["webkit", "moz", "ms", "o"];
                let list = {};
                node.children.each((son, item) => {
                    if (son.type == "Declaration") {
                        if (list[son.property]) {
                            let a = item, b = list[son.property], x = son, y = b.data, ans = null;
                            if (x.value.type == 'Raw' && x.value.value.startsWith("progid:DXImageTransform")) {
								node.children.remove(a);
                                ans = b;
                            } else if (y.value.type == 'Raw' && y.value.value.startsWith("progid:DXImageTransform")) {
								node.children.remove(b);
                                ans = a;
                            } else {
                                let xValue = x.value.children && x.value.children.head && x.value.children.head.data.name,
                                    yValue = y.value.children && y.value.children.head && y.value.children.head.data.name;
                                if (xValue && yValue) for (let type of removeType) if (xValue == `-${type}-${yValue}`) {
									node.children.remove(a);
                                    ans = b;
									break;
                                } else if (yValue == `-${type}-${xValue}`) {
									node.children.remove(b);
                                    ans = a;
									break;
                                } else {
                                    let mValue = `-${type}-`;
                                    if (xValue.startsWith(mValue)) xValue = xValue.slice(mValue.length);
                                    if (yValue.startsWith(mValue)) yValue = yValue.slice(mValue.length);
								}
                                if (ans === null) ans = b;
							}
                            list[son.property] = ans;
                        } else list[son.property] = item;
					}
				});
                for (let name in list) if (!name.startsWith('-'))
                    for (let type of removeType) {
                        let fullName = `-${type}-${name}`;
                        if (list[fullName]) {
							node.children.remove(list[fullName]);
							delete list[fullName];
						}
					}
			}
		});
        return csstree.generate(ast);
    }

    wu.scanDirByExt(dir, ".html", files => {
        const candidateFrames = ["page-frame.html", "app-wxss.js", "page-frame.js"]
            .map(name => path.resolve(dir, name))
            .filter(frameFile => fs.existsSync(frameFile));
        if (candidateFrames.length === 0) {
            throw Error("page-frame-like file is not found in the package by auto.");
        }
        const processFrame = (frameFile, code, htmlScripts) => {
            code = code.replace(/display:-webkit-box;display:-webkit-flex;/gm, '');
            let scriptCode = code;
            let hasHtmlScripts = true;
            //extract script content from html
            if (htmlScripts) {
                hasHtmlScripts = htmlScripts.length > 0;
                scriptCode = combineParseableScripts(htmlScripts);
                if (!hasHtmlScripts) {
                    diagnostics.partial(
                        'fallback.wxss.static_parse_failed',
                        'WXSS frame HTML contains no inline scripts; no stylesheet data could be read.',
                        frameFile
                    );
                }
            }

            let window = {
                screen: {
                    width: 720,
                    height: 1028,
                    orientation: {
                        type: 'vertical'
                    }
                }
            };
            let navigator = {
                userAgent: "iPhone"
            };

            // Classic page-frame HTML may carry a non-JS prefix before the
            // compiler marker. WeChat 4.x app-wxss bundles are already complete
            // scripts that can mention this marker inside module code, so never
            // slice a script that parses as-is (doing so creates unbalanced
            // closing braces around module wrappers).
            const parsesAsScript = source => {
                try {
                    parseScript(source);
                    return true;
                } catch (error) {
                    return false;
                }
            };
            if (!parsesAsScript(scriptCode)) {
                const compilerStart = scriptCode.lastIndexOf('window.__wcc_version__');
                if (compilerStart >= 0) {
                    const candidate = scriptCode.slice(compilerStart);
                    if (parsesAsScript(candidate)) scriptCode = candidate;
                }
            }
            if (!parsesAsScript(scriptCode)) {
                const sanitized = combineParseableScripts([scriptCode]);
                if (sanitized && parsesAsScript(sanitized)) scriptCode = sanitized;
            }
            let mainCode = 'window= ' + JSON.stringify(window) +
                ';\nnavigator=' + JSON.stringify(navigator) +
                ';\nvar __mainPageFrameReady__ = window.__mainPageFrameReady__ || function(){};var __WXML_GLOBAL__={entrys:{},defines:{},modules:{},ops:[],wxs_nf_init:undefined,total_ops:0};var __vd_version_info__=__vd_version_info__||{}' +
                ";\n" + scriptCode;

            //remove setCssToHead function
            mainCode = mainCode.replace('var setCssToHead = function', 'var setCssToHead2 = function');

            if (hasHtmlScripts) {
                try {
                    pureData = extractStaticStylesheetData(scriptCode);
                } catch (err) {
                    const missingTable = /No statically recoverable _C stylesheet table/.test(err.message || '');
                    if (!missingTable || !hasRecoverableStyleData(scriptCode)) {
                        diagnostics.partial('fallback.wxss.data_parse_failed', `WXSS _C data could not be parsed statically: ${err.message}`, frameFile);
                        console.error("WXSS extraction failed to parse _C statically. Defaulting to empty pureData.");
                    }
                    pureData = Object.create(null);
                }
            } else {
                pureData = Object.create(null);
            }

			console.log("Guess wxss(first turn)...");
            preRun(dir, frameFile, mainCode, files, () => {
                frameName = relativeContained(
                    saveDir,
                    path.relative(path.resolve(nowDir || dir), frameFile).split(path.sep).join('/'),
                    'fallback.wxss.frame_output_unsafe',
                    frameFile
                ) || 'page-frame.html';
                onlyTest = true;
				runOnce();
                onlyTest = false;
                console.log("Import count info: %j", importCnt);
                for (const id of Object.keys(pureData)) if (!hasOwn(actualPure, id)) {
                    if (!hasOwn(importCnt, id)) importCnt[id] = 0;
                    if (importCnt[id] <= 1) {
                        console.log("Cannot find pure import for _C[" + id + "] which is only imported " + importCnt[id] + " times. Let importing become copying.");
                    } else {
                        let newFile = relativeContained(
                            saveDir,
                            "__wuBaseWxss__/" + baseStylesheetName(id),
                            'fallback.wxss.base_output_unsafe',
                            frameFile
                        );
                        if (!newFile) continue;
                        console.log("Cannot find pure import for _C[" + id + "], force to save it in (" + newFile + ").");
                        actualPure[id] = newFile;
                        cssRebuild.call({cssFile: newFile}, id)();
					}
				}
				console.log("Guess wxss(first turn) done.\nGenerate wxss(second turn)...");
				runOnce()
				console.log("Generate wxss(second turn) done.\nSave wxss...");

                console.log('saveDir: ' + saveDir);
                for (const name of Object.keys(result)) {
                    const output = resolveWxssOutput(saveDir, wu.changeExt(name, ".wxss"), frameFile);
                    if (output) wu.save(output, transformCss(result[name]));
                }
                let delFiles = {};
                for (let name of files) delFiles[name] = 8;
                delFiles[frameFile] = 4;
				cb(delFiles);
			});
        };
        const loadFrame = index => {
            if (index >= candidateFrames.length) return;
            const frameFile = candidateFrames[index];
            const hasSibling = index + 1 < candidateFrames.length;
            wu.get(frameFile, code => {
                // Classic unpackers stored raw JavaScript in page-frame.html;
                // only treat HTML-like content as an inline-script document.
                const isHtml = frameFile.endsWith(".html") && code.trimStart().startsWith('<');
                const htmlScripts = isHtml ? wu.extractInlineScripts(code) : null;
                if (htmlScripts && htmlScripts.length === 0) {
                    if (hasSibling) {
                        loadFrame(index + 1);
                        return;
                    }
                    processFrame(frameFile, code, htmlScripts);
                    return;
                }
                if (hasSibling) {
                    let scriptCode = htmlScripts ? combineParseableScripts(htmlScripts) : code;
                    if (!htmlScripts) {
                        try {
                            parseScript(scriptCode);
                        } catch (error) {
                            const sanitized = combineParseableScripts([scriptCode]);
                            if (sanitized) scriptCode = sanitized;
                        }
                    }
                    if (!hasRecoverableStyleData(scriptCode)) {
                        loadFrame(index + 1);
                        return;
                    }
                }
                processFrame(frameFile, code, htmlScripts);
            });
        };
        loadFrame(0);
    });
}

module.exports = {
    doWxss,
    resolveWxssOutput,
    _internals: {
        baseStylesheetName,
        extractStaticStylesheetData
    }
};
if (require.main === module) {
    wu.commandExecute(doWxss, "Restore wxss files.\n\n<dirs...>\n\n<dirs...> restore wxss file from a unpacked directory(Have page-frame.html (or app-wxss.js) and other html file).");
}
