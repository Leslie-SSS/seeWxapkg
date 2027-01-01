/*
 * Small, deliberately incomplete static-analysis helpers for the legacy
 * unpacker. Nothing in this module evaluates package code.
 */

const esprima = require('esprima');
const babelParser = require('@babel/parser');
const path = require('path');

let scriptTempCounter = 0;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseScript(code) {
    return esprima.parseScript(code, {
        comment: false,
        range: true,
        tolerant: true
    });
}

function sanitizeModernScript(code, reservedCode = '') {
    let ast = null;
    try {
        ast = babelParser.parse(code, {
            sourceType: 'script',
            allowReturnOutsideFunction: true,
            allowAwaitOutsideFunction: true,
        });
    } catch (error) {
        ast = null;
    }
    if (ast && ast.program && Array.isArray(ast.program.body)) {
        const strictFunctionNodes = new WeakSet();
        const hasUseStrictDirective = container => Boolean(container &&
            Array.isArray(container.directives) &&
            container.directives.some(directive => directive && directive.value &&
                directive.value.value === 'use strict'));
        const markStrictNodes = (node, inheritedStrict) => {
            if (!node || typeof node !== 'object') return;
            if (Array.isArray(node)) {
                for (const item of node) markStrictNodes(item, inheritedStrict);
                return;
            }
            const type = node.type;
            let strict = Boolean(inheritedStrict);
            if (type === 'Program') {
                if (hasUseStrictDirective(node)) strict = true;
                for (const statement of node.body || []) markStrictNodes(statement, strict);
                return;
            }
            if (type === 'FunctionDeclaration' || type === 'FunctionExpression' ||
                type === 'ArrowFunctionExpression' || type === 'ObjectMethod' ||
                type === 'ClassMethod' || type === 'ClassPrivateMethod') {
                if (node.body && node.body.type === 'BlockStatement' &&
                    hasUseStrictDirective(node.body)) strict = true;
                if (strict) strictFunctionNodes.add(node);
                for (const key of Object.keys(node)) {
                    if (key === 'loc' || key === 'range' || key === 'start' ||
                        key === 'end' || key === 'type') continue;
                    markStrictNodes(node[key], strict);
                }
                return;
            }
            if (type === 'ClassDeclaration' || type === 'ClassExpression') {
                if (node.superClass) markStrictNodes(node.superClass, true);
                if (node.body) markStrictNodes(node.body, true);
                return;
            }
            if (type === 'ClassBody') {
                for (const element of node.body || []) markStrictNodes(element, true);
                return;
            }
            for (const key of Object.keys(node)) {
                if (key === 'loc' || key === 'range' || key === 'start' ||
                    key === 'end' || key === 'type') continue;
                markStrictNodes(node[key], strict);
            }
        };
        markStrictNodes(ast.program, false);
        const outerEvalShadowed = new WeakMap();
        (() => {
            const patternEval = pattern => {
                if (!pattern || typeof pattern !== 'object') return false;
                if (pattern.type === 'Identifier') return pattern.name === 'eval';
                if (pattern.type === 'AssignmentPattern') return patternEval(pattern.left);
                if (pattern.type === 'RestElement') return patternEval(pattern.argument);
                if (pattern.type === 'ArrayPattern') {
                    return (pattern.elements || []).some(item => patternEval(item));
                }
                if (pattern.type === 'ObjectPattern') {
                    return (pattern.properties || []).some(property => property &&
                        (property.type === 'RestElement'
                            ? patternEval(property.argument)
                            : patternEval(property.value)));
                }
                return false;
            };
            const collectHoistedEval = (statements, names) => {
                const scan = node => {
                    if (!node || typeof node !== 'object') return;
                    if (Array.isArray(node)) {
                        for (const item of node) scan(item);
                        return;
                    }
                    const type = node.type;
                    if (type === 'FunctionDeclaration') {
                        if (node.id && node.id.type === 'Identifier' &&
                            node.id.name === 'eval') names.add('eval');
                        return;
                    }
                    if (type === 'FunctionExpression' || type === 'ArrowFunctionExpression' ||
                        type === 'ObjectMethod' || type === 'ClassMethod' ||
                        type === 'ClassPrivateMethod' || type === 'ClassDeclaration' ||
                        type === 'ClassExpression') return;
                    if (type === 'VariableDeclaration' && node.kind === 'var') {
                        for (const declaration of node.declarations || []) {
                            if (declaration && declaration.id && patternEval(declaration.id)) {
                                names.add('eval');
                            }
                        }
                    }
                    for (const key of Object.keys(node)) {
                        if (key === 'loc' || key === 'range' || key === 'start' ||
                            key === 'end' || key === 'type') continue;
                        scan(node[key]);
                    }
                };
                for (const statement of statements || []) scan(statement);
            };
            const collectDirectLexicalEval = (statements, names) => {
                for (const statement of statements || []) {
                    if (!statement) continue;
                    if (statement.type === 'VariableDeclaration' && statement.kind !== 'var') {
                        for (const declaration of statement.declarations || []) {
                            if (declaration && declaration.id && patternEval(declaration.id)) {
                                names.add('eval');
                            }
                        }
                    } else if ((statement.type === 'ClassDeclaration' ||
                        statement.type === 'FunctionDeclaration') && statement.id &&
                        statement.id.type === 'Identifier' && statement.id.name === 'eval') {
                        names.add('eval');
                    }
                }
            };
            const visitScoped = (node, shadowed) => {
                if (!node || typeof node !== 'object') return;
                if (Array.isArray(node)) {
                    for (const item of node) visitScoped(item, shadowed);
                    return;
                }
                const type = node.type;
                if (type === 'Program') {
                    const names = new Set();
                    collectHoistedEval(node.body, names);
                    collectDirectLexicalEval(node.body, names);
                    const inner = shadowed || names.has('eval');
                    for (const statement of node.body || []) visitScoped(statement, inner);
                    return;
                }
                if (type === 'FunctionDeclaration' || type === 'FunctionExpression' ||
                    type === 'ArrowFunctionExpression' || type === 'ObjectMethod' ||
                    type === 'ClassMethod' || type === 'ClassPrivateMethod') {
                    outerEvalShadowed.set(node, shadowed);
                    const paramNames = new Set();
                    if (type === 'FunctionExpression' && node.id &&
                        node.id.type === 'Identifier' && node.id.name === 'eval') {
                        paramNames.add('eval');
                    }
                    for (const param of node.params || []) {
                        if (param && patternEval(param)) paramNames.add('eval');
                    }
                    const paramShadow = shadowed || paramNames.has('eval');
                    for (const param of node.params || []) visitScoped(param, paramShadow);
                    if (node.body && node.body.type === 'BlockStatement') {
                        const bodyNames = new Set(paramNames);
                        collectHoistedEval(node.body.body, bodyNames);
                        collectDirectLexicalEval(node.body.body, bodyNames);
                        const bodyShadow = shadowed || bodyNames.has('eval');
                        for (const statement of node.body.body || []) {
                            visitScoped(statement, bodyShadow);
                        }
                    } else if (node.body) {
                        visitScoped(node.body, shadowed || paramNames.has('eval'));
                    }
                    return;
                }
                if (type === 'BlockStatement') {
                    const names = new Set();
                    collectDirectLexicalEval(node.body, names);
                    const inner = shadowed || names.has('eval');
                    for (const statement of node.body || []) visitScoped(statement, inner);
                    return;
                }
                if (type === 'ForStatement') {
                    let inner = shadowed;
                    if (node.init && node.init.type === 'VariableDeclaration' &&
                        node.init.kind !== 'var') {
                        const names = new Set();
                        collectDirectLexicalEval([node.init], names);
                        if (names.has('eval')) inner = true;
                    }
                    for (const key of ['init', 'test', 'update', 'body']) {
                        visitScoped(node[key], inner);
                    }
                    return;
                }
                if (type === 'ForInStatement' || type === 'ForOfStatement') {
                    let inner = shadowed;
                    if (node.left && node.left.type === 'VariableDeclaration' &&
                        node.left.kind !== 'var') {
                        const names = new Set();
                        collectDirectLexicalEval([node.left], names);
                        if (names.has('eval')) inner = true;
                    }
                    visitScoped(node.left, inner);
                    visitScoped(node.right, inner);
                    visitScoped(node.body, inner);
                    return;
                }
                if (type === 'CatchClause') {
                    const inner = shadowed || Boolean(node.param && patternEval(node.param));
                    visitScoped(node.param, inner);
                    visitScoped(node.body, inner);
                    return;
                }
                if (type === 'SwitchStatement') {
                    visitScoped(node.discriminant, shadowed);
                    const names = new Set();
                    for (const switchCase of node.cases || []) {
                        collectDirectLexicalEval(switchCase.consequent, names);
                    }
                    const inner = shadowed || names.has('eval');
                    for (const switchCase of node.cases || []) {
                        visitScoped(switchCase.test, inner);
                        for (const statement of switchCase.consequent || []) {
                            visitScoped(statement, inner);
                        }
                    }
                    return;
                }
                if (type === 'ClassDeclaration' || type === 'ClassExpression') {
                    const inner = shadowed || Boolean(node.id &&
                        node.id.type === 'Identifier' && node.id.name === 'eval');
                    if (node.superClass) visitScoped(node.superClass, inner);
                    if (node.body) {
                        for (const element of node.body.body || []) visitScoped(element, inner);
                    }
                    return;
                }
                for (const key of Object.keys(node)) {
                    if (key === 'loc' || key === 'range' || key === 'start' ||
                        key === 'end' || key === 'type') continue;
                    visitScoped(node[key], shadowed);
                }
            };
            visitScoped(ast.program, false);
        })();
        const canParse = text => {
            try {
                parseScript(text);
                return true;
            } catch (error) {
                return false;
            }
        };
        const canParseExpression = text => canParse('var __seewx__ = (' + text + ');');
        const sanitizeBlockBody = (bodyNode, bindings = null) => {
            let inner = '';
            let cursor = bodyNode.start + 1;
            for (const statement of bodyNode.body || []) {
                if (!statement || typeof statement.start !== 'number' || typeof statement.end !== 'number') continue;
                if (statement.start < cursor) continue;
                inner += code.slice(cursor, statement.start);
                inner += sanitizeNode(statement, bindings);
                cursor = statement.end;
            }
            inner += code.slice(cursor, bodyNode.end);
            return inner;
        };
        const sanitizeInitializer = node => {
            const text = sanitizeExpression(node);
            if (text === null) return null;
            return node && node.type === 'SequenceExpression' ? '(' + text + ')' : text;
        };
        const sanitizePattern = (pattern, options = {}) => {
            if (!pattern || typeof pattern.start !== 'number' || typeof pattern.end !== 'number') return null;
            if (['ObjectPattern', 'ArrayPattern'].includes(pattern.type) &&
                patternHasObjectRest(pattern) && !options.restCollector) return null;
            const piece = code.slice(pattern.start, pattern.end);
            if (canParse('function __seewx__(' + piece + '){}')) return piece;
            if (pattern.type === 'AssignmentPattern') {
                const left = sanitizePattern(pattern.left);
                const right = sanitizeInitializer(pattern.right);
                if (left === null || right === null) return null;
                return left + ' = ' + right;
            }
            if (pattern.type === 'RestElement') {
                const argument = sanitizePattern(pattern.argument);
                return argument === null ? null : '...' + argument;
            }
            if (pattern.type === 'ArrayPattern') {
                const collector = options.restCollector || null;
                const elements = [];
                for (const element of pattern.elements || []) {
                    if (element === null) {
                        elements.push('');
                        continue;
                    }
                    let elementText = null;
                    if (patternHasObjectRest(element)) {
                        if (!collector) return null;
                        let nestedPattern = element;
                        let prefix = '';
                        let defaultText = null;
                        if (nestedPattern.type === 'RestElement' &&
                            patternHasObjectRest(nestedPattern.argument)) {
                            prefix = '...';
                            nestedPattern = nestedPattern.argument;
                        }
                        if (nestedPattern.type === 'AssignmentPattern' &&
                            patternHasObjectRest(nestedPattern.left)) {
                            defaultText = sanitizeInitializer(nestedPattern.right);
                            if (defaultText === null) return null;
                            nestedPattern = nestedPattern.left;
                        }
                        if (!nestedPattern ||
                            !['ObjectPattern', 'ArrayPattern'].includes(nestedPattern.type)) {
                            return null;
                        }
                        const nestedTemp = allocateTempName();
                        if (options.requirePrefixTemps) nullishTempNames.push(nestedTemp);
                        collector.nested.push({pattern: nestedPattern, source: nestedTemp});
                        elementText = prefix + nestedTemp +
                            (defaultText !== null ? ' = ' + defaultText : '');
                    } else {
                        elementText = sanitizePattern(element);
                    }
                    if (elementText === null) return null;
                    elements.push(elementText);
                }
                if (collector && elements.some(element => element !== '')) {
                    collector.hasProperties = true;
                }
                return '[' + elements.join(', ') + ']';
            }
            if (pattern.type === 'ObjectPattern') {
                const parts = [];
                const collector = options.restCollector || null;
                if (collector) collector.hasProperties = false;
                for (const property of pattern.properties || []) {
                    if (!property) continue;
                    if (property.type === 'RestElement') {
                        // Esprima 4 cannot parse object rest patterns. Callers
                        // that requested collection lower them separately.
                        if (!collector || collector.restTarget) return null;
                        collector.restTarget = property.argument;
                        continue;
                    }
                    let keyText;
                    if (property.computed) {
                        const keyExpression = sanitizeExpression(property.key);
                        if (keyExpression === null) return null;
                        if (collector) {
                            const keyTemp = allocateNullishTemp();
                            keyText = '[(' + keyTemp + ' = ' + allocateKeyHelper() + '(' +
                                wrapExpression(keyExpression) + '))]';
                            collector.exclusions.push(keyTemp);
                        } else {
                            keyText = '[' + keyExpression + ']';
                        }
                    } else {
                        keyText = code.slice(property.key.start, property.key.end);
                        if (collector) {
                            const keyName = property.key && property.key.type === 'Identifier'
                                ? property.key.name
                                : (property.key && ['Literal', 'StringLiteral', 'NumericLiteral',
                                    'BooleanLiteral', 'BigIntLiteral'].includes(property.key.type) &&
                                    property.key.value !== undefined
                                    ? String(property.key.value) : null);
                            if (keyName === null) return null;
                            collector.exclusions.push(quoteString(keyName));
                        }
                    }
                    if (property.shorthand && property.value && property.value.type === 'Identifier' &&
                        property.key && property.key.type === 'Identifier' &&
                        property.value.name === property.key.name) {
                        parts.push(keyText);
                        continue;
                    }
                    if (property.shorthand && property.value &&
                        property.value.type === 'AssignmentPattern' && property.key &&
                        property.key.type === 'Identifier' && property.value.left &&
                        property.value.left.type === 'Identifier' &&
                        property.value.left.name === property.key.name) {
                        const right = sanitizeInitializer(property.value.right);
                        if (right === null) return null;
                        parts.push(keyText + ' = ' + right);
                        continue;
                    }
                    let valueText;
                    if (patternHasObjectRest(property.value)) {
                        if (!collector) return null;
                        let nestedPattern = property.value;
                        let nestedDefault = null;
                        if (nestedPattern.type === 'AssignmentPattern' &&
                            patternHasObjectRest(nestedPattern.left)) {
                            nestedDefault = sanitizeInitializer(nestedPattern.right);
                            if (nestedDefault === null) return null;
                            nestedPattern = nestedPattern.left;
                        }
                        if (!nestedPattern ||
                            !['ObjectPattern', 'ArrayPattern'].includes(nestedPattern.type)) {
                            return null;
                        }
                        const nestedTemp = allocateTempName();
                        if (options.requirePrefixTemps) nullishTempNames.push(nestedTemp);
                        collector.nested.push({pattern: nestedPattern, source: nestedTemp});
                        valueText = nestedTemp +
                            (nestedDefault !== null ? ' = ' + nestedDefault : '');
                    } else {
                        valueText = sanitizePattern(property.value);
                    }
                    if (valueText === null) return null;
                    parts.push(keyText + ': ' + valueText);
                    if (collector) collector.hasProperties = true;
                }
                if (collector) collector.hasProperties = parts.length > 0;
                return '{' + parts.join(', ') + '}';
            }
            if (pattern.type === 'MemberExpression') {
                return sanitizeExpression(pattern);
            }
            return null;
        };
        const prepareFunctionHeader = node => {
            const params = Array.isArray(node.params) ? node.params : [];
            let arrowIndex = -1;
            if (node.type === 'ArrowFunctionExpression' && node.body &&
                node.body.type !== 'BlockStatement') {
                const index = code.lastIndexOf('=>', node.body.start);
                if (index >= node.start) arrowIndex = index;
            }
            let header = code.slice(node.start, node.body.start);
            let blockHeader = arrowIndex >= 0 ? code.slice(node.start, arrowIndex + 2) : null;
            let restIndex = -1;
            for (let index = 0; index < params.length; index += 1) {
                if (patternHasObjectRest(params[index])) {
                    restIndex = index;
                    break;
                }
            }
            const hasPatternRestParam = params.some(param => param &&
                param.type === 'RestElement' && patternHasObjectRest(param.argument));
            if (restIndex >= 0 && (restIndex < params.length - 1 || hasPatternRestParam)) {
                let lengthCount = 0;
                for (const param of params) {
                    if (!param || param.type === 'RestElement' ||
                        param.type === 'AssignmentPattern') break;
                    lengthCount += 1;
                }
                const syntheticParams = [];
                const statements = [];
                let valid = true;
                for (let index = 0; index < params.length; index += 1) {
                    const param = params[index];
                    if (!param || typeof param.start !== 'number' ||
                        typeof param.end !== 'number') {
                        valid = false;
                        break;
                    }
                    const synthetic = allocateTempName();
                    if (param.type === 'RestElement') {
                        syntheticParams.push('...' + synthetic);
                        const bindParts = [];
                        if (!appendPatternTargetParts(bindParts, param.argument, synthetic, {})) {
                            valid = false;
                            break;
                        }
                        statements.push('let ' + bindParts.join(', ') + ';');
                        continue;
                    }
                    let target = param;
                    let defaultText = null;
                    if (param.type === 'AssignmentPattern') {
                        target = param.left;
                        defaultText = sanitizeExpression(param.right);
                        if (defaultText === null) {
                            valid = false;
                            break;
                        }
                    }
                    if (defaultText !== null) {
                        statements.push(synthetic + ' = (' + synthetic + ' === void 0 ? ' +
                            wrapExpression(defaultText) + ' : ' + synthetic + ');');
                    }
                    const bindParts = [];
                    if (!appendPatternTargetParts(bindParts, target, synthetic, {})) {
                        valid = false;
                        break;
                    }
                    statements.push('let ' + bindParts.join(', ') + ';');
                    let paramText = synthetic;
                    if (index === lengthCount && defaultText !== null) {
                        paramText += ' = void 0';
                    }
                    syntheticParams.push(paramText);
                }
                if (valid) {
                    if (!syntheticParams.some(paramText => paramText.startsWith('...'))) {
                        syntheticParams.push('...' + allocateTempName());
                    }
                    const newParams = syntheticParams.join(', ');
                    const splice = text =>
                        text.slice(0, params[0].start - node.start) + newParams +
                        text.slice(params[params.length - 1].end - node.start);
                    return {
                        header: splice(header),
                        blockHeader: blockHeader !== null ? splice(blockHeader) : null,
                        prelude: statements.join(''),
                        wrapBody: true,
                    };
                }
            }
            const preludes = [];
            for (let index = params.length - 1; index >= 0; index -= 1) {
                const param = params[index];
                if (!param || typeof param.start !== 'number' || typeof param.end !== 'number') continue;
                const piece = code.slice(param.start, param.end);
                let replacement = null;
                if (param.type === 'RestElement' && patternHasObjectRest(param.argument)) {
                    const synthetic = allocateTempName();
                    const target = param.argument;
                    const declarations = target.type === 'ObjectPattern'
                        ? buildObjectPatternRestParts(target, synthetic, {})
                        : (() => {
                            const lowered = lowerObjectRestPattern(target);
                            return lowered
                                ? buildLoweredObjectRestParts(lowered, synthetic, {}) : null;
                        })();
                    if (declarations) {
                        preludes[index] = 'var ' + declarations.join(', ') + ';';
                        replacement = '...' + synthetic;
                    }
                } else if (patternHasObjectRest(param)) {
                    let target = param;
                    let defaultText = null;
                    if (param.type === 'AssignmentPattern') {
                        target = param.left;
                        defaultText = sanitizeExpression(param.right);
                        if (defaultText === null) target = null;
                    }
                    if (target && ['ObjectPattern', 'ArrayPattern'].includes(target.type)) {
                        const synthetic = allocateTempName();
                        const declarations = target.type === 'ObjectPattern'
                            ? buildObjectPatternRestParts(target, synthetic, {})
                            : (() => {
                                const lowered = lowerObjectRestPattern(target);
                                return lowered
                                    ? buildLoweredObjectRestParts(lowered, synthetic, {}) : null;
                            })();
                        if (declarations) {
                            preludes[index] = 'var ' + declarations.join(', ') + ';';
                            replacement = synthetic +
                                (defaultText !== null ? ' = ' + wrapExpression(defaultText) : '');
                        }
                    }
                }
                if (replacement === null) replacement = sanitizePattern(param);
                if (replacement === null || replacement === piece) continue;
                const relativeStart = param.start - node.start;
                const relativeEnd = param.end - node.start;
                header = header.slice(0, relativeStart) + replacement + header.slice(relativeEnd);
                if (blockHeader !== null && relativeEnd <= blockHeader.length) {
                    blockHeader = blockHeader.slice(0, relativeStart) + replacement +
                        blockHeader.slice(relativeEnd);
                }
            }
            const prelude = preludes.filter(Boolean).join('');
            if (prelude && !params.some(param => param && param.type === 'RestElement')) {
                const restName = allocateTempName();
                const addTrailingRest = text => {
                    const closeIndex = text.lastIndexOf(')');
                    if (closeIndex < 0) return text;
                    const before = text.slice(0, closeIndex).replace(/\s+$/, '');
                    const separator = before.endsWith('(') || before.endsWith(',') ? '' : ', ';
                    return before + separator + '...' + restName + text.slice(closeIndex);
                };
                header = addTrailingRest(header);
                if (blockHeader !== null) blockHeader = addTrailingRest(blockHeader);
            }
            return {header, blockHeader, prelude, wrapBody: Boolean(prelude)};
        };
        const collectBodyVarBindings = bodyNode => {
            const varNames = new Set();
            const functionNames = new Set();
            const visit = (node, nested) => {
                if (!node || typeof node !== 'object') return;
                if (Array.isArray(node)) {
                    for (const item of node) visit(item, nested);
                    return;
                }
                if (node.type === 'FunctionDeclaration') {
                    if (!nested && node.id && node.id.type === 'Identifier') {
                        functionNames.add(node.id.name);
                    }
                    return;
                }
                if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' ||
                    node.type === 'ObjectMethod' ||
                    node.type === 'ClassDeclaration' || node.type === 'ClassExpression') return;
                if (node.type === 'VariableDeclaration' && node.kind === 'var') {
                    for (const declaration of node.declarations || []) {
                        if (!declaration || !declaration.id) continue;
                        for (const name of collectBoundPatternNames(declaration.id)) varNames.add(name);
                    }
                }
                for (const key of Object.keys(node)) {
                    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' ||
                        key === 'type') continue;
                    visit(node[key], true);
                }
            };
            if (bodyNode && bodyNode.type === 'BlockStatement') {
                for (const statement of bodyNode.body || []) visit(statement, false);
            }
            return {varNames, functionNames};
        };
        const staticEvalString = node => {
            if (!node || typeof node !== 'object') return null;
            if (node.type === 'StringLiteral' || node.type === 'Literal') {
                return typeof node.value === 'string' ? node.value : null;
            }
            if (node.type === 'TemplateLiteral' &&
                (!node.expressions || node.expressions.length === 0)) {
                const quasi = node.quasis && node.quasis[0];
                if (!quasi) return '';
                if (quasi.value && typeof quasi.value === 'object') {
                    return quasi.value.cooked !== undefined
                        ? quasi.value.cooked : quasi.value.raw;
                }
                return typeof quasi.value === 'string' ? quasi.value : null;
            }
            if (node.type === 'BinaryExpression' && node.operator === '+') {
                const left = staticEvalString(node.left);
                if (left === null) return null;
                const right = staticEvalString(node.right);
                if (right === null) return null;
                return left + right;
            }
            return null;
        };
        const rewriteArgumentsReferences = (content, alias, options = {}) => {
            const prefix = 'function* __seewx_gen__(){';
            let parsed;
            try {
                parsed = babelParser.parse(prefix + content + '}', {
                    sourceType: 'script',
                    allowReturnOutsideFunction: true,
                });
            } catch (error) {
                return {content, shadowed: true};
            }
            const wrapper = parsed.program && parsed.program.body && parsed.program.body[0];
            if (!wrapper || !wrapper.body) return {content, shadowed: true};
            let rootShadowed = false;
            for (const statement of wrapper.body.body || []) {
                if (!statement) continue;
                if (statement.type === 'VariableDeclaration' && statement.kind !== 'var') {
                    for (const declaration of statement.declarations || []) {
                        if (declaration && declaration.id &&
                            collectBoundPatternNames(declaration.id).has('arguments')) {
                            rootShadowed = true;
                        }
                    }
                }
                if ((statement.type === 'ClassDeclaration' ||
                    statement.type === 'FunctionDeclaration') &&
                    statement.id && statement.id.type === 'Identifier' &&
                    statement.id.name === 'arguments') rootShadowed = true;
            }
            const scanRoot = node => {
                if (!node || typeof node !== 'object') return;
                if (Array.isArray(node)) {
                    for (const item of node) scanRoot(item);
                    return;
                }
                if (node.type === 'FunctionDeclaration') {
                    if (node.id && node.id.type === 'Identifier' &&
                        node.id.name === 'arguments') rootShadowed = true;
                    return;
                }
                if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' ||
                    node.type === 'ObjectMethod' || node.type === 'ClassMethod' ||
                    node.type === 'ClassPrivateMethod' || node.type === 'ClassDeclaration' ||
                    node.type === 'ClassExpression') return;
                if (node.type === 'VariableDeclaration' && node.kind === 'var') {
                    for (const declaration of node.declarations || []) {
                        if (!declaration || !declaration.id) continue;
                        if (collectBoundPatternNames(declaration.id).has('arguments')) {
                            rootShadowed = true;
                        }
                    }
                }
                for (const childKey of Object.keys(node)) {
                    if (childKey === 'loc' || childKey === 'range' || childKey === 'start' ||
                        childKey === 'end' || childKey === 'type') continue;
                    scanRoot(node[childKey]);
                }
            };
            scanRoot(wrapper.body);
            if (rootShadowed) return {content, shadowed: true};
            const statementShadowsArguments = statement => {
                if (!statement) return false;
                if (statement.type === 'VariableDeclaration' && statement.kind !== 'var') {
                    for (const declaration of statement.declarations || []) {
                        if (declaration && declaration.id &&
                            collectBoundPatternNames(declaration.id).has('arguments')) {
                            return true;
                        }
                    }
                }
                if ((statement.type === 'ClassDeclaration' ||
                    statement.type === 'FunctionDeclaration') &&
                    statement.id && statement.id.type === 'Identifier' &&
                    statement.id.name === 'arguments') return true;
                return false;
            };
            const blockShadowsArguments = block => {
                for (const statement of block.body || []) {
                    if (statementShadowsArguments(statement)) return true;
                }
                return false;
            };
            const switchShadowsArguments = node => {
                for (const switchCase of node.cases || []) {
                    for (const statement of switchCase.consequent || []) {
                        if (statementShadowsArguments(statement)) return true;
                    }
                }
                return false;
            };
            const forHeadShadowsArguments = node => {
                const left = node.type === 'ForStatement' ? node.init : node.left;
                if (!left || left.type !== 'VariableDeclaration' || left.kind === 'var') return false;
                for (const declaration of left.declarations || []) {
                    if (declaration && declaration.id &&
                        collectBoundPatternNames(declaration.id).has('arguments')) return true;
                }
                return false;
            };
            const arrowBindsArguments = node => {
                for (const param of node.params || []) {
                    if (param && collectBoundPatternNames(param).has('arguments')) return true;
                }
                const scan = current => {
                    if (!current || typeof current !== 'object') return false;
                    if (Array.isArray(current)) return current.some(scan);
                    if (current.type === 'FunctionDeclaration') {
                        return Boolean(current.id && current.id.type === 'Identifier' &&
                            current.id.name === 'arguments');
                    }
                    if (current.type === 'FunctionExpression' ||
                        current.type === 'ArrowFunctionExpression' ||
                        current.type === 'ObjectMethod' || current.type === 'ClassMethod' ||
                        current.type === 'ClassPrivateMethod' || current.type === 'ClassDeclaration' ||
                        current.type === 'ClassExpression') return false;
                    if (current.type === 'VariableDeclaration' && current.kind === 'var') {
                        for (const declaration of current.declarations || []) {
                            if (declaration && declaration.id &&
                                collectBoundPatternNames(declaration.id).has('arguments')) {
                                return true;
                            }
                        }
                    }
                    for (const childKey of Object.keys(current)) {
                        if (childKey === 'loc' || childKey === 'range' || childKey === 'start' ||
                            childKey === 'end' || childKey === 'type') continue;
                        if (scan(current[childKey])) return true;
                    }
                    return false;
                };
                return scan(node.body);
            };
            const replacements = new Map();
            const visit = (node, parent, key, shadowed) => {
                if (!node || typeof node !== 'object') return;
                if (Array.isArray(node)) {
                    for (const item of node) visit(item, parent, key, shadowed);
                    return;
                }
                const type = node.type;
                if (type === 'FunctionDeclaration' || type === 'FunctionExpression' ||
                    type === 'ClassMethod' || type === 'ClassPrivateMethod') return;
                if (!options.skipEval && !shadowed && type === 'CallExpression' && node.callee &&
                    node.callee.type === 'Identifier' && node.callee.name === 'eval' &&
                    node.arguments && node.arguments.length === 1) {
                    const argument = node.arguments[0];
                    const evalSource = staticEvalString(argument);
                    if (evalSource === null) return;
                    const rewritten = rewriteArgumentsReferences(evalSource, alias,
                        {skipEval: true}).content;
                    if (rewritten !== evalSource) {
                        const start = argument.start - prefix.length;
                        const end = argument.end - prefix.length;
                        const text = JSON.stringify(rewritten)
                            .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                        replacements.set(start + ':' + end, {start, end, text});
                    }
                    return;
                }
                if (type === 'ArrowFunctionExpression') {
                    if (arrowBindsArguments(node)) return;
                    for (const param of node.params || []) visit(param, node, 'params', shadowed);
                    if (node.body) visit(node.body, node, 'body', shadowed);
                    return;
                }
                if (type === 'ObjectMethod') {
                    if (node.computed && node.key) visit(node.key, node, 'key', shadowed);
                    return;
                }
                if (type === 'ObjectProperty') {
                    if (node.computed && node.key) visit(node.key, node, 'key', shadowed);
                    if (node.shorthand && !node.computed) {
                        const value = node.value;
                        if (value && value.type === 'Identifier' && value.name === 'arguments' &&
                            !shadowed) {
                            const start = value.start - prefix.length;
                            const end = value.end - prefix.length;
                            if (start >= 0 && end <= content.length &&
                                content.slice(start, end) === 'arguments') {
                                replacements.set(start + ':' + end, {
                                    start,
                                    end,
                                    text: 'arguments: ' + alias,
                                });
                            }
                        } else if (value && value.type === 'AssignmentPattern') {
                            const left = value.left;
                            if (left && left.type === 'Identifier' && left.name === 'arguments' &&
                                !shadowed) {
                                const start = left.start - prefix.length;
                                const end = left.end - prefix.length;
                                if (start >= 0 && end <= content.length &&
                                    content.slice(start, end) === 'arguments') {
                                    replacements.set(start + ':' + end, {
                                        start,
                                        end,
                                        text: 'arguments: ' + alias,
                                    });
                                }
                            } else if (left) {
                                visit(left, value, 'left', shadowed);
                            }
                            if (value.right) visit(value.right, value, 'right', shadowed);
                        } else if (value) {
                            visit(value, node, 'value', shadowed);
                        }
                    } else if (!node.computed && node.key && node.key.type === 'Identifier' &&
                        node.key.name === 'arguments') {
                        if (node.value) visit(node.value, node, 'value', shadowed);
                    } else {
                        if (node.value) visit(node.value, node, 'value', shadowed);
                    }
                    return;
                }
                if (type === 'ClassDeclaration' || type === 'ClassExpression') {
                    if (node.superClass) visit(node.superClass, node, 'superClass', shadowed);
                    if (node.body) {
                        for (const element of node.body.body || []) {
                            if (element && element.computed && element.key) {
                                visit(element.key, element, 'key', shadowed);
                            }
                        }
                    }
                    return;
                }
                if (type === 'BlockStatement') {
                    const nextShadowed = shadowed || blockShadowsArguments(node);
                    for (const statement of node.body || []) {
                        visit(statement, node, 'body', nextShadowed);
                    }
                    return;
                }
                if (type === 'ForStatement') {
                    const nextShadowed = shadowed || forHeadShadowsArguments(node);
                    if (node.init) visit(node.init, node, 'init', nextShadowed);
                    if (node.test) visit(node.test, node, 'test', nextShadowed);
                    if (node.update) visit(node.update, node, 'update', nextShadowed);
                    if (node.body) visit(node.body, node, 'body', nextShadowed);
                    return;
                }
                if (type === 'ForInStatement' || type === 'ForOfStatement') {
                    const nextShadowed = shadowed || forHeadShadowsArguments(node);
                    if (node.right) visit(node.right, node, 'right', nextShadowed);
                    if (node.left) visit(node.left, node, 'left', nextShadowed);
                    if (node.body) visit(node.body, node, 'body', nextShadowed);
                    return;
                }
                if (type === 'SwitchStatement') {
                    if (node.discriminant) visit(node.discriminant, node, 'discriminant', shadowed);
                    const nextShadowed = shadowed || switchShadowsArguments(node);
                    for (const switchCase of node.cases || []) {
                        if (switchCase.test) visit(switchCase.test, switchCase, 'test', nextShadowed);
                        for (const statement of switchCase.consequent || []) {
                            visit(statement, switchCase, 'consequent', nextShadowed);
                        }
                    }
                    return;
                }
                if (type === 'CatchClause') {
                    let nextShadowed = shadowed;
                    if (node.param && collectBoundPatternNames(node.param).has('arguments')) {
                        nextShadowed = true;
                    }
                    if (node.param) visit(node.param, node, 'param', nextShadowed);
                    if (node.body) visit(node.body, node, 'body', nextShadowed);
                    return;
                }
                if (type === 'Identifier' && node.name === 'arguments' && !shadowed) {
                    let skip = false;
                    let shorthandValue = false;
                    if (parent) {
                        if (parent.type === 'MemberExpression' && key === 'property' &&
                            !parent.computed) skip = true;
                        else if (parent.type === 'ObjectProperty' && key === 'key' &&
                            !parent.computed) skip = true;
                        else if ((parent.type === 'ObjectMethod' || parent.type === 'ClassMethod' ||
                            parent.type === 'ClassPrivateMethod' || parent.type === 'ClassProperty' ||
                            parent.type === 'ClassPrivateProperty') && key === 'key' &&
                            !parent.computed) skip = true;
                        else if (parent.type === 'LabeledStatement' && key === 'label') skip = true;
                        else if ((parent.type === 'BreakStatement' || parent.type === 'ContinueStatement') &&
                            key === 'label') skip = true;
                        else if ((parent.type === 'FunctionDeclaration' ||
                            parent.type === 'FunctionExpression') && key === 'id') skip = true;
                        else if (parent.type === 'VariableDeclarator' && key === 'id') skip = true;
                        else if (parent.type === 'PropertyDefinition' && key === 'key' &&
                            !parent.computed) skip = true;
                        else if (parent.type === 'ObjectProperty' && parent.shorthand && key === 'value') {
                            shorthandValue = true;
                        }
                    }
                    if (!skip) {
                        const start = node.start - prefix.length;
                        const end = node.end - prefix.length;
                        if (start >= 0 && end <= content.length &&
                            content.slice(start, end) === 'arguments') {
                            replacements.set(start + ':' + end, {
                                start,
                                end,
                                text: shorthandValue ? 'arguments: ' + alias : alias,
                            });
                        }
                    }
                }
                for (const childKey of Object.keys(node)) {
                    if (childKey === 'loc' || childKey === 'range' || childKey === 'start' ||
                        childKey === 'end' || childKey === 'type') continue;
                    visit(node[childKey], node, childKey, shadowed);
                }
            };
            visit(wrapper.body, wrapper, 'body', false);
            if (replacements.size === 0) return {content, shadowed: false};
            const ordered = Array.from(replacements.values())
                .sort((left, right) => left.start - right.start);
            let output = '';
            let cursor = 0;
            for (const replacement of ordered) {
                if (replacement.start < cursor) continue;
                output += content.slice(cursor, replacement.start) + replacement.text;
                cursor = replacement.end;
            }
            output += content.slice(cursor);
            return {content: output, shadowed: false};
        };
        const rewriteSuperReferences = (content, options = {}) => {
            if (!/\bsuper\b/.test(content)) {
                return {content, getHelper: null, setHelper: null, callHelper: null, reflectTemp: null};
            }
            const getHelper = allocateTempName();
            const setHelper = allocateTempName();
            const callHelper = allocateTempName();
            const applyHelper = allocateTempName();
            const numHelper = allocateTempName();
            const reflectTemp = allocateReflectCapture();
            const useFlags = {call: false, update: false, delete: false};
            const localTemps = [];
            const newTemp = () => {
                const name = allocateTempName();
                localTemps.push(name);
                return name;
            };
            const helpers = {getHelper, setHelper, callHelper, applyHelper, numHelper, reflectTemp};
            let refErrorTemp = null;
            const getRefErrorTemp = () => {
                if (!refErrorTemp) refErrorTemp = allocateIntrinsicCapture('ReferenceError');
                return refErrorTemp;
            };
            let bigIntTemp = null;
            const getBigIntTemp = () => {
                if (!bigIntTemp) bigIntTemp = allocateIntrinsicCapture('BigInt');
                return bigIntTemp;
            };
            let typeErrTemp = null;
            const getTypeErrTemp = () => {
                if (!typeErrTemp) typeErrTemp = allocateIntrinsicCapture('TypeError');
                return typeErrTemp;
            };
            let symbolTemp = null;
            const getSymbolTemp = () => {
                if (!symbolTemp) symbolTemp = allocateIntrinsicCapture('Symbol');
                return symbolTemp;
            };
            let proxyTemp = null;
            const getProxyTemp = () => {
                if (!proxyTemp) proxyTemp = allocateIntrinsicCapture('Proxy');
                return proxyTemp;
            };
            const rewriteSuperRange = (source, rangeOptions = {}) => {
                if (!/\bsuper\b/.test(source)) return {content: source, changed: false};
                const prefix = 'class __G extends __B { *__m(){';
                let parsed;
                try {
                    parsed = babelParser.parse(prefix + source + '}}', {
                        sourceType: 'script',
                        allowReturnOutsideFunction: true,
                    });
                } catch (error) {
                    return {content: source, changed: false};
                }
                const outerClass = parsed.program && parsed.program.body && parsed.program.body[0];
                const method = outerClass && outerClass.body && outerClass.body.body &&
                    outerClass.body.body[0];
                if (!method || !method.body) return {content: source, changed: false};
                const offset = prefix.length;
                const toStart = node => node.start - offset;
                const toEnd = node => node.end - offset;
                const edits = new Map();
                const addEdit = (start, end, text) => {
                    edits.set(start + ':' + end, {start, end, text});
                };
                const removeEditsInRange = (start, end) => {
                    for (const key of Array.from(edits.keys())) {
                        const edit = edits.get(key);
                        if (edit.start >= start && edit.end <= end) edits.delete(key);
                    }
                };
                const renderRange = (start, end) => {
                    const list = Array.from(edits.values())
                        .filter(edit => edit.start >= start && edit.end <= end)
                        .sort((left, right) => left.start - right.start);
                    let out = '';
                    let cursor = start;
                    for (const edit of list) {
                        if (edit.start < cursor) continue;
                        out += source.slice(cursor, edit.start) + edit.text;
                        cursor = edit.end;
                    }
                    out += source.slice(cursor, end);
                    return out;
                };
                const isSuperMember = node => Boolean(node &&
                    node.type === 'MemberExpression' && node.object &&
                    node.object.type === 'Super');
                const propertyKeyText = member => {
                    if (member.computed) {
                        return renderExpression(member.property);
                    }
                    const prop = member.property;
                    if (prop && prop.type === 'Identifier') return quoteString(prop.name);
                    return JSON.stringify(source.slice(toStart(prop), toEnd(prop)));
                };
                const displayConstantValue = target => {
                    if (!target) return {known: false};
                    const type = target.type;
                    if (type === 'NumericLiteral' ||
                        (type === 'Literal' && typeof target.value === 'number')) {
                        return {known: true, value: target.value};
                    }
                    if (type === 'StringLiteral' ||
                        (type === 'Literal' && typeof target.value === 'string')) {
                        return {known: true, value: target.value};
                    }
                    if (type === 'BooleanLiteral' ||
                        (type === 'Literal' && typeof target.value === 'boolean')) {
                        return {known: true, value: target.value};
                    }
                    if ((type === 'NullLiteral' ||
                        (type === 'Literal' && target.value === null))) {
                        return {known: true, value: null};
                    }
                    if (type === 'UnaryExpression' &&
                        ['+', '-', '~', '!'].includes(target.operator)) {
                        const inner = displayConstantValue(target.argument);
                        if (!inner.known) return {known: false};
                        try {
                            const value = target.operator === '+' ? +inner.value
                                : target.operator === '-' ? -inner.value
                                    : target.operator === '~' ? ~inner.value : !inner.value;
                            return {known: true, value};
                        } catch (error) {
                            return {known: false};
                        }
                    }
                    if (type === 'BinaryExpression') {
                        const left = displayConstantValue(target.left);
                        const right = displayConstantValue(target.right);
                        if (!left.known || !right.known) return {known: false};
                        try {
                            const l = left.value;
                            const r = right.value;
                            let value;
                            switch (target.operator) {
                                case '+': value = l + r; break;
                                case '-': value = l - r; break;
                                case '*': value = l * r; break;
                                case '/': value = l / r; break;
                                case '%': value = l % r; break;
                                case '**': value = l ** r; break;
                                case '<<': value = l << r; break;
                                case '>>': value = l >> r; break;
                                case '>>>': value = l >>> r; break;
                                case '&': value = l & r; break;
                                case '|': value = l | r; break;
                                case '^': value = l ^ r; break;
                                default: return {known: false};
                            }
                            return {known: true, value};
                        } catch (error) {
                            return {known: false};
                        }
                    }
                    return {known: false};
                };
                const formatDisplayValue = value => {
                    if (typeof value === 'string') return JSON.stringify(value);
                    if (value === null) return 'null';
                    if (typeof value === 'number') {
                        if (Object.is(value, -0)) return '0';
                        return String(value);
                    }
                    if (typeof value === 'boolean') return value ? 'true' : 'false';
                    return null;
                };
                const formatDisplayExpression = target => {
                    if (!target) return '';
                    if (isSuperMember(target)) {
                        if (target.computed) {
                            return '(intermediate value)[' +
                                formatDisplayExpression(target.property) + ']';
                        }
                        const name = target.property && target.property.type === 'Identifier'
                            ? target.property.name
                            : source.slice(toStart(target.property), toEnd(target.property));
                        return '(intermediate value).' + name;
                    }
                    if (target.type === 'SequenceExpression') {
                        return '(' + (target.expressions || [])
                            .map(formatDisplayExpression).join(' , ') + ')';
                    }
                    if (target.type === 'StringLiteral' ||
                        (target.type === 'Literal' && typeof target.value === 'string')) {
                        return JSON.stringify(target.value);
                    }
                    if (target.type === 'NumericLiteral' ||
                        (target.type === 'Literal' && typeof target.value === 'number')) {
                        return String(target.value);
                    }
                    if (target.type === 'Identifier') return target.name;
                    if (target.type === 'TemplateLiteral' &&
                        (target.expressions || []).length > 0) {
                        return (target.expressions || []).map(item =>
                            formatDisplayExpression(item)).join('');
                    }
                    if (target.type === 'UnaryExpression') {
                        if (['+', '-', '~', '!'].includes(target.operator)) {
                            const folded = displayConstantValue(target);
                            if (folded.known) {
                                const text = formatDisplayValue(folded.value);
                                if (text !== null) return text;
                            }
                        }
                        const wordOps = new Set(['typeof', 'void', 'delete']);
                        return '(' + target.operator +
                            (wordOps.has(target.operator) ? ' ' : '') +
                            formatDisplayExpression(target.argument) + ')';
                    }
                    if (target.type === 'CallExpression') {
                        let calleeText;
                        if (target.callee && target.callee.type === 'Identifier') {
                            calleeText = target.callee.name;
                        } else if (target.callee && target.callee.type === 'MemberExpression' &&
                            !target.callee.computed && target.callee.property &&
                            target.callee.property.type === 'Identifier') {
                            calleeText = formatDisplayExpression(target.callee.object) + '.' +
                                target.callee.property.name;
                        } else {
                            calleeText = formatDisplayExpression(target.callee);
                        }
                        return calleeText + '(...)';
                    }
                    if (target.type === 'ObjectExpression') {
                        return '{' + ((target.properties || []).length ? '(intermediate value)' : '') + '}';
                    }
                    if (target.type === 'FunctionExpression' ||
                        target.type === 'ArrowFunctionExpression' ||
                        target.type === 'ClassExpression' ||
                        target.type === 'NewExpression') {
                        return '(intermediate value)';
                    }
                    if (target.type === 'BinaryExpression') {
                        const folded = displayConstantValue(target);
                        if (folded.known) {
                            const text = formatDisplayValue(folded.value);
                            if (text !== null) return text;
                        }
                    }
                    if (target.type === 'BinaryExpression' &&
                        (target.left && (target.left.type === 'NumericLiteral' ||
                            (target.left.type === 'Literal' && typeof target.left.value === 'number'))) &&
                        (target.right && (target.right.type === 'NumericLiteral' ||
                            (target.right.type === 'Literal' && typeof target.right.value === 'number')))) {
                        const lv = target.left.value;
                        const rv = target.right.value;
                        let folded;
                        if (target.operator === '+') folded = lv + rv;
                        else if (target.operator === '-') folded = lv - rv;
                        else if (target.operator === '*') folded = lv * rv;
                        else if (target.operator === '/') folded = lv / rv;
                        else if (target.operator === '%') folded = lv % rv;
                        else if (target.operator === '**') folded = lv ** rv;
                        if (folded !== undefined) return String(folded);
                    }
                    if (target.type === 'MemberExpression' && !target.computed &&
                        target.property && target.property.type === 'Identifier') {
                        return formatDisplayExpression(target.object) + '.' + target.property.name;
                    }
                    return source.slice(toStart(target), toEnd(target));
                };
                const renderExpression = expression => {
                    const text = renderRange(toStart(expression), toEnd(expression));
                    return expression && expression.type === 'SequenceExpression'
                        ? '(' + text + ')' : text;
                };
                const patternHasSuper = pattern => {
                    if (!pattern || typeof pattern !== 'object') return false;
                    if (isSuperMember(pattern)) return true;
                    const type = pattern.type;
                    if (type === 'Identifier' || type === 'StringLiteral' ||
                        type === 'NumericLiteral') return false;
                    if (type === 'AssignmentPattern') {
                        return patternHasSuper(pattern.left);
                    }
                    if (type === 'RestElement') return patternHasSuper(pattern.argument);
                    if (type === 'ObjectPattern') {
                        return (pattern.properties || []).some(property =>
                            patternHasSuper(property));
                    }
                    if (type === 'ObjectProperty') return patternHasSuper(pattern.value);
                    if (type === 'ArrayPattern') {
                        return (pattern.elements || []).some(patternHasSuper);
                    }
                    return false;
                };
                const visitPropertyOnly = node => visit(node);
                const renderPatternTarget = (pattern, holderInits) => {
                    if (!pattern) return '';
                    const type = pattern.type;
                    if (isSuperMember(pattern)) {
                        if (pattern.computed) visitPropertyOnly(pattern.property);
                        const keyExpr = propertyKeyText(pattern);
                        const holder = newTemp();
                        holderInits.push(holder + ' = new ' + getProxyTemp() +
                            '({}, { set: function(__t, __k, __v) { ' + setHelper +
                            '(__k, __v); return true; } })');
                        return holder + '[' + keyExpr + ']';
                    }
                    if (type === 'AssignmentPattern') {
                        const leftText = renderPatternTarget(pattern.left, holderInits);
                        visit(pattern.right);
                        return leftText + ' = ' + renderExpression(pattern.right);
                    }
                    if (type === 'RestElement') {
                        return '...' + renderPatternTarget(pattern.argument, holderInits);
                    }
                    if (type === 'ObjectPattern') {
                        const props = (pattern.properties || []).map(property => {
                            if (property.type === 'RestElement') {
                                return '...' + renderPatternTarget(property.argument, holderInits);
                            }
                            let keyText;
                            if (property.computed) {
                                visitPropertyOnly(property.key);
                                keyText = '[' + renderExpression(property.key) + ']';
                            } else {
                                keyText = source.slice(toStart(property.key), toEnd(property.key));
                            }
                            return keyText + ': ' +
                                renderPatternTarget(property.value, holderInits);
                        });
                        return '{' + props.join(', ') + '}';
                    }
                    if (type === 'ArrayPattern') {
                        const elements = (pattern.elements || []).map(element =>
                            element ? renderPatternTarget(element, holderInits) : '');
                        return '[' + elements.join(', ') + ']';
                    }
                    if (type === 'MemberExpression' && !isSuperMember(pattern)) {
                        if (pattern.computed) visitPropertyOnly(pattern.property);
                        if (pattern.object && pattern.object.type !== 'Super') {
                            visitPropertyOnly(pattern.object);
                        }
                        return renderExpression(pattern);
                    }
                    return renderExpression(pattern);
                };
                const buildSuperIteration = (loopNode, labels) => {
                    const left = loopNode.left;
                    if (isSuperMember(left) && left.computed) visit(left.property);
                    if (loopNode.right) visit(loopNode.right);
                    if (loopNode.body) visit(loopNode.body);
                    const holderInits = [];
                    const leftText = renderPatternTarget(left, holderInits);
                    const rightText = loopNode.right ? renderExpression(loopNode.right) : '';
                    const bodyText = loopNode.body ? renderExpression(loopNode.body) : ';';
                    const keyword = loopNode.type === 'ForOfStatement' ? ' of ' : ' in ';
                    const inits = holderInits.map(item => '(' + item + ')').join(', ');
                    const labelPrefix = (labels || []).map(name => name + ': ').join('');
                    return '{ ' + (inits ? inits + '; ' : '') + labelPrefix +
                        'for (' + leftText + keyword + rightText + ') ' + bodyText + ' }';
                };
                const nodeHasSuspend = target => {
                    if (!target || typeof target !== 'object') return false;
                    if (Array.isArray(target)) return target.some(nodeHasSuspend);
                    const type = target.type;
                    if (type === 'YieldExpression' || type === 'AwaitExpression') return true;
                    if (type === 'ObjectMethod' || type === 'ClassMethod' ||
                        type === 'ClassPrivateMethod') {
                        return Boolean(target.computed && target.key &&
                            nodeHasSuspend(target.key));
                    }
                    if (type === 'FunctionDeclaration' || type === 'FunctionExpression' ||
                        type === 'ArrowFunctionExpression') return false;
                    for (const key of Object.keys(target)) {
                        if (key === 'loc' || key === 'range' || key === 'start' ||
                            key === 'end' || key === 'type') continue;
                        if (nodeHasSuspend(target[key])) return true;
                    }
                    return false;
                };
                const visit = node => {
                    if (!node || typeof node !== 'object') return;
                    if (Array.isArray(node)) {
                        for (const item of node) visit(item);
                        return;
                    }
                    const type = node.type;
                    if (type === 'FunctionDeclaration' || type === 'FunctionExpression' ||
                        type === 'ObjectMethod' || type === 'ClassMethod' ||
                        type === 'ClassPrivateMethod') return;
                    if (type === 'ClassDeclaration' || type === 'ClassExpression') {
                        if (node.superClass) visit(node.superClass);
                        if (node.body) {
                            for (const element of node.body.body || []) {
                                if (element && element.computed && element.key) visit(element.key);
                            }
                        }
                        return;
                    }
                    if (!rangeOptions.skipEval && type === 'CallExpression' && node.callee &&
                        node.callee.type === 'Identifier' && node.callee.name === 'eval' &&
                        node.arguments && node.arguments.length === 1) {
                        const argument = node.arguments[0];
                        const evalSource = staticEvalString(argument);
                        if (evalSource === null) return;
                        const rewritten = rewriteSuperRange(evalSource, {skipEval: false});
                        if (rewritten.changed) {
                            const start = argument.start - offset;
                            const end = argument.end - offset;
                            const text = JSON.stringify(rewritten.content)
                                .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                            replaceRange(start, end, text);
                        }
                        return;
                    }
                    if (type === 'UnaryExpression' && node.operator === 'delete' &&
                        isSuperMember(node.argument)) {
                        useFlags.delete = true;
                        const member = node.argument;
                        if (member.computed) visit(member.property);
                        const start = toStart(node);
                        const end = toEnd(node);
                        const thrower = 'function(){throw new ' + getRefErrorTemp() +
                            '(' + JSON.stringify("Unsupported reference to 'super'") + ');}()';
                        const replacement = member.computed
                            ? '(' + renderExpression(member.property) + ', ' + thrower + ')'
                            : thrower;
                        replaceRange(start, end, replacement);
                        return;
                    }
                    if (type === 'LabeledStatement') {
                        const labels = [];
                        let current = node;
                        while (current && current.type === 'LabeledStatement' &&
                            current.label && current.label.type === 'Identifier') {
                            labels.push(current.label.name);
                            current = current.body;
                        }
                        if (current && (current.type === 'ForOfStatement' ||
                            current.type === 'ForInStatement') && current.left &&
                            patternHasSuper(current.left)) {
                            const start = toStart(node);
                            const end = toEnd(node);
                            const replacement = buildSuperIteration(current, labels);
                            removeEditsInRange(start, end);
                            addEdit(start, end, replacement);
                            return;
                        }
                    }
                    if ((type === 'ForOfStatement' || type === 'ForInStatement') &&
                        node.left && patternHasSuper(node.left)) {
                        const start = toStart(node);
                        const end = toEnd(node);
                        const replacement = buildSuperIteration(node, []);
                        removeEditsInRange(start, end);
                        addEdit(start, end, replacement);
                        return;
                    }
                    if (type === 'CallExpression' && isSuperMember(node.callee)) {
                        useFlags.call = true;
                        const member = node.callee;
                        if (member.computed) visit(member.property);
                        for (const argument of node.arguments || []) visit(argument);
                        const start = toStart(node);
                        const end = toEnd(node);
                        const keyExpr = propertyKeyText(member);
                        let suffix;
                        if (!member.computed && member.property &&
                            member.property.type === 'Identifier') {
                            suffix = '.' + member.property.name;
                        } else if (member.computed && member.property &&
                            member.property.type === 'StringLiteral') {
                            suffix = '.' + member.property.value;
                        } else if (member.computed && member.property &&
                            member.property.type === 'TemplateLiteral' &&
                            staticEvalString(member.property) !== null) {
                            suffix = '.' + staticEvalString(member.property);
                        } else if (member.computed && member.property) {
                            suffix = '[' + formatDisplayExpression(member.property) + ']';
                        } else {
                            suffix = '.';
                        }
                        const args = (node.arguments || []).map(argument =>
                            renderExpression(argument));
                        const hasSuspend = (node.arguments || []).some(nodeHasSuspend);
                        let replacement;
                        if (hasSuspend) {
                            const fnTemp = newTemp();
                            const parts = (node.arguments || []).map(argument => {
                                if (argument.type === 'SpreadElement') {
                                    return '...(function(){return arguments;})(...(' +
                                        renderExpression(argument.argument) + '))';
                                }
                                return renderExpression(argument);
                            });
                            replacement = '((' + fnTemp + ' = ' + getHelper + '(' + keyExpr +
                                ')), ' + applyHelper + '(' + fnTemp + ', [' + parts.join(', ') +
                                '], ' + JSON.stringify(suffix) + '))';
                        } else {
                            replacement = callHelper + '(' + keyExpr +
                                ', () => (function(){return arguments;})(' + args.join(', ') +
                                '), ' + JSON.stringify(suffix) + ')';
                        }
                        removeEditsInRange(start, end);
                        addEdit(start, end, replacement);
                        return;
                    }
                    if (type === 'AssignmentExpression' && node.left &&
                        !isSuperMember(node.left) && patternHasSuper(node.left)) {
                        if (node.right) visit(node.right);
                        const start = toStart(node);
                        const end = toEnd(node);
                        const rhsTemp = newTemp();
                        const holderInits = [];
                        const patternText = renderPatternTarget(node.left, holderInits);
                        const rightText = renderExpression(node.right);
                        const inits = holderInits.map(item => '(' + item + ')');
                        const replacement = '((' + inits.concat([
                            rhsTemp + ' = ' + rightText,
                        ]).join(', ') + '), (' + patternText + ' = ' + rhsTemp + '), ' +
                            rhsTemp + ')';
                        removeEditsInRange(start, end);
                        addEdit(start, end, replacement);
                        return;
                    }
                    if ((type === 'AssignmentExpression' || type === 'UpdateExpression') &&
                        isSuperMember(type === 'UpdateExpression' ? node.argument : node.left)) {
                        const member = type === 'UpdateExpression' ? node.argument : node.left;
                        if (member.computed) visit(member.property);
                        if (type === 'AssignmentExpression') visit(node.right);
                        const start = toStart(node);
                        const end = toEnd(node);
                        let replacement;
                        if (type === 'UpdateExpression') {
                            useFlags.update = true;
                            const keyExpr = propertyKeyText(member);
                            const keyTemp = newTemp();
                            const numTemp = newTemp();
                            const nextValue = '(typeof ' + numTemp + " === 'bigint' ? " +
                                numTemp + ' + ' + getBigIntTemp() + '(1) : ' + numTemp + ' + 1)';
                            if (node.prefix) {
                                replacement = '((' + keyTemp + ' = ' + keyExpr + '), (' +
                                    numTemp + ' = ' + numHelper + '(' + getHelper + '(' +
                                    keyTemp + '))), ' + setHelper + '(' + keyTemp + ', ' +
                                    nextValue + '))';
                            } else {
                                replacement = '((' + keyTemp + ' = ' + keyExpr + '), (' +
                                    numTemp + ' = ' + numHelper + '(' + getHelper + '(' +
                                    keyTemp + '))), ' + setHelper + '(' + keyTemp + ', ' +
                                    nextValue + '), ' + numTemp + ')';
                            }
                        } else {
                            const op = node.operator;
                            const keyExpr = propertyKeyText(member);
                            const rightText = renderExpression(node.right);
                            if (op === '=') {
                                replacement = setHelper + '(' + keyExpr + ', ' + rightText + ')';
                            } else if (op === '||=' || op === '&&=' || op === '??=') {
                                const keyTemp = newTemp();
                                const valTemp = newTemp();
                                const getCall = getHelper + '(' + keyTemp + ')';
                                const setCall = setHelper + '(' + keyTemp + ', ' + rightText + ')';
                                let expression;
                                if (op === '||=') {
                                    expression = '((' + valTemp + ' = ' + getCall + ') || ' + setCall + ')';
                                } else if (op === '&&=') {
                                    expression = '((' + valTemp + ' = ' + getCall + ') && ' + setCall + ')';
                                } else {
                                    expression = '((' + valTemp + ' = ' + getCall + ') !== null && ' +
                                        valTemp + ' !== void 0 ? ' + valTemp + ' : ' + setCall + ')';
                                }
                                replacement = '((' + keyTemp + ' = ' + keyExpr + '), ' + expression + ')';
                            } else {
                                const compoundOp = op.slice(0, -1);
                                const keyTemp = newTemp();
                                const inner = getHelper + '(' + keyTemp + ') ' + compoundOp + ' (' + rightText + ')';
                                replacement = setHelper + '((' + keyTemp + ' = ' + keyExpr + '), ' + inner + ')';
                            }
                        }
                        removeEditsInRange(start, end);
                        addEdit(start, end, replacement);
                        return;
                    }
                    if (isSuperMember(node)) {
                        if (node.computed) visit(node.property);
                        const start = toStart(node);
                        const end = toEnd(node);
                        const keyExpr = propertyKeyText(node);
                        removeEditsInRange(start, end);
                        addEdit(start, end, getHelper + '(' + keyExpr + ')');
                        return;
                    }
                    for (const childKey of Object.keys(node)) {
                        if (childKey === 'loc' || childKey === 'range' || childKey === 'start' ||
                            childKey === 'end' || childKey === 'type') continue;
                        visit(node[childKey]);
                    }
                };
                function replaceRange(start, end, text) {
                    removeEditsInRange(start, end);
                    addEdit(start, end, text);
                }
                visit(method.body);
                if (edits.size === 0) return {content: source, changed: false};
                return {content: renderRange(0, source.length), changed: true};
            };
            const result = rewriteSuperRange(content, options);
            if (!result.changed) {
                return {content, getHelper: null, setHelper: null, callHelper: null,
                    applyHelper: null, numHelper: null, reflectTemp: null, temps: [],
                    bigIntTemp: null, symbolTemp: null, typeErrTemp: null,
                    refErrorTemp: null};
            }
            let typeErrTempFinal = null;
            if (useFlags.call || useFlags.update) typeErrTempFinal = getTypeErrTemp();
            let symbolTempFinal = null;
            if (useFlags.update) symbolTempFinal = getSymbolTemp();
            let bigIntTempFinal = null;
            if (useFlags.update) bigIntTempFinal = getBigIntTemp();
            let refErrorTempFinal = null;
            if (useFlags.delete) refErrorTempFinal = getRefErrorTemp();
            return {
                content: result.content,
                getHelper: helpers.getHelper,
                setHelper: helpers.setHelper,
                callHelper: useFlags.call ? helpers.callHelper : null,
                applyHelper: useFlags.call ? helpers.applyHelper : null,
                numHelper: useFlags.update ? helpers.numHelper : null,
                reflectTemp: helpers.reflectTemp,
                temps: localTemps.slice(),
                bigIntTemp: bigIntTempFinal,
                symbolTemp: symbolTempFinal,
                typeErrTemp: typeErrTempFinal,
                refErrorTemp: refErrorTempFinal,
            };
        };
        const functionBindsName = (fnNode, name) => {
            if (fnNode.id && fnNode.id.type === 'Identifier' && fnNode.id.name === name) {
                return true;
            }
            for (const param of fnNode.params || []) {
                if (param && collectBoundPatternNames(param).has(name)) return true;
            }
            const visit = current => {
                if (!current || typeof current !== 'object') return false;
                if (Array.isArray(current)) return current.some(visit);
                if (current.type === 'FunctionDeclaration') {
                    if (current.id && current.id.type === 'Identifier' && current.id.name === name) {
                        return true;
                    }
                    return false;
                }
                if (current.type === 'FunctionExpression' ||
                    current.type === 'ArrowFunctionExpression' ||
                    current.type === 'ObjectMethod' || current.type === 'ClassMethod' ||
                    current.type === 'ClassPrivateMethod' || current.type === 'ClassDeclaration' ||
                    current.type === 'ClassExpression') return false;
                if (current.type === 'VariableDeclaration') {
                    for (const declaration of current.declarations || []) {
                        if (declaration && declaration.id &&
                            collectBoundPatternNames(declaration.id).has(name)) return true;
                    }
                }
                if (current.type === 'ClassDeclaration' && current.id &&
                    current.id.type === 'Identifier' && current.id.name === name) return true;
                if (current.type === 'CatchClause' && current.param &&
                    collectBoundPatternNames(current.param).has(name)) return true;
                for (const key of Object.keys(current)) {
                    if (key === 'loc' || key === 'range' || key === 'start' ||
                        key === 'end' || key === 'type') continue;
                    if (visit(current[key])) return true;
                }
                return false;
            };
            if (fnNode.body && fnNode.body.type === 'BlockStatement') {
                for (const statement of fnNode.body.body || []) {
                    if (visit(statement)) return true;
                }
            } else if (fnNode.body) {
                return visit(fnNode.body);
            }
            return false;
        };
        const sanitizeFunctionBody = node => {
            const prepared = prepareFunctionHeader(node);
            if (prepared.wrapBody) {
                const parameterBindings = new Set();
                for (const param of node.params || []) {
                    collectBoundPatternNames(param, parameterBindings);
                }
                const bodyBindings = collectBodyVarBindings(node.body);
                const innerPrefixParts = [];
                const aliasDeclarations = [];
                for (const name of bodyBindings.varNames) {
                    if (!parameterBindings.has(name) || bodyBindings.functionNames.has(name)) continue;
                    const alias = allocateTempName();
                    aliasDeclarations.push('var ' + alias + ' = ' + name + ';');
                    innerPrefixParts.push('var ' + name + ' = ' + alias + ';');
                }
                const innerBody = sanitizeBlockBody(node.body);
                const content = innerPrefixParts.join('') + (innerBody.endsWith('}')
                    ? innerBody.slice(0, -1) : innerBody);
                const isArrow = node.type === 'ArrowFunctionExpression';
                const isGenerator = Boolean(node.generator);
                const isAsync = Boolean(node.async);
                let invocation;
                if (isArrow) {
                    const prefix = isAsync ? 'async ' : '';
                    const call = '(' + prefix + '() => {' + content + '})()';
                    invocation = isAsync ? 'await ' + call : call;
                } else if (isGenerator) {
                    const argsAlias = allocateTempName();
                    aliasDeclarations.push('var ' + argsAlias + ' = arguments;');
                    const evalShadowed = functionBindsName(node, 'eval') ||
                        outerEvalShadowed.get(node) === true;
                    const superResult = rewriteSuperReferences(content,
                        {skipEval: evalShadowed});
                    if (superResult.getHelper && superResult.setHelper) {
                        const helperParts = ['var ' + superResult.getHelper +
                            ' = (__k) => super[__k];var ' + superResult.setHelper +
                            ' = (__k, __v) => (super[__k] = __v);'];
                        if (superResult.callHelper) {
                            helperParts.push('var ' + superResult.callHelper +
                                ' = (__k, __t, __s) => {var __f = super[__k];' +
                                'var __a = __t();' +
                                'if (typeof __f !== "function") throw new ' +
                                superResult.typeErrTemp +
                                '("(intermediate value)" + __s + " is not a function");' +
                                'var __R = ' + superResult.reflectTemp + ';' +
                                'return __R ? __R.apply(__f, this, __a) : ' +
                                '__f.apply(this, __a);};');
                            if (superResult.applyHelper) {
                                helperParts.push('var ' + superResult.applyHelper +
                                    ' = (__f, __a, __s) => {' +
                                    'if (typeof __f !== "function") throw new ' +
                                    superResult.typeErrTemp +
                                    '("(intermediate value)" + __s + " is not a function");' +
                                    'var __R = ' + superResult.reflectTemp + ';' +
                                    'return __R ? __R.apply(__f, this, __a) : ' +
                                    '__f.apply(this, __a);};');
                            }
                        }
                        if (superResult.numHelper) {
                            helperParts.push('var ' + superResult.numHelper + ' = (__v) => {' +
                                'if (__v === null || (typeof __v !== "object" && ' +
                                'typeof __v !== "function")) return typeof __v === "bigint" ? ' +
                                '__v : +__v;' +
                                'var __S = ' + superResult.symbolTemp + ';var __R = ' +
                                superResult.reflectTemp + ';var __p;' +
                                'var __ex = __S ? __v[__S.toPrimitive] : void 0;' +
                                'if (__ex !== void 0 && __ex !== null) {' +
                                'if (typeof __ex !== "function") {' +
                                'var __d = typeof __ex === "number" ? "number " + __ex : ' +
                                'typeof __ex === "string" ? "string \\"" + __ex + "\\"" : ' +
                                '__ex === null ? "null" : typeof __ex === "boolean" ? ' +
                                '"boolean " + __ex : typeof __ex === "object" ? "object" : ' +
                                'typeof __ex === "undefined" ? "undefined" : ' +
                                'typeof __ex === "symbol" ? "symbol" : ' +
                                'typeof __ex === "bigint" ? "bigint" : typeof __ex;' +
                                'throw new ' + superResult.typeErrTemp +
                                '(__d + " is not a function");}' +
                                '__p = __R ? __R.apply(__ex, __v, ["number"]) : ' +
                                '__ex.call(__v, "number");' +
                                '} else {var __vo = __v.valueOf;' +
                                '__p = typeof __vo === "function" ? (__R ? ' +
                                '__R.apply(__vo, __v, []) : __vo.call(__v)) : __v;' +
                                'if (__p !== null && (typeof __p === "object" || ' +
                                'typeof __p === "function")) {var __ts = __v.toString;' +
                                '__p = typeof __ts === "function" ? (__R ? ' +
                                '__R.apply(__ts, __v, []) : __ts.call(__v)) : __p;}}' +
                                'if (__p !== null && (typeof __p === "object" || ' +
                                'typeof __p === "function")) throw new ' +
                                superResult.typeErrTemp +
                                '("Cannot convert object to primitive value");' +
                                'return typeof __p === "bigint" ? __p : +__p;};');
                        }
                        aliasDeclarations.push(helperParts.join(''));
                    }
                    if (superResult.temps && superResult.temps.length > 0) {
                        aliasDeclarations.push('var ' + superResult.temps.join(', ') + ';');
                    }
                    const argResult = rewriteArgumentsReferences(superResult.content,
                        argsAlias, {skipEval: evalShadowed});
                    let generatorContent = argResult.content;
                    const isStrictGenerator = strictFunctionNodes.has(node);
                    if (!isStrictGenerator && !argResult.shadowed) {
                        generatorContent = 'arguments = ' + argsAlias + ';' + generatorContent;
                    }
                    if (isStrictGenerator && /\beval\b/.test(content)) {
                        return prepared.header + '{' + prepared.prelude +
                            aliasDeclarations.join('') + generatorContent + '}';
                    }
                    const innerRest = allocateTempName();
                    const prefix = (isAsync ? 'async ' : '') + 'function*';
                    const call = parameterBindings.has('arguments')
                        ? '(' + prefix + '(...' + innerRest + '){' + generatorContent + '}).call(this)'
                        : '(' + prefix + '(...' + innerRest + '){' + generatorContent + '}).apply(this, arguments)';
                    invocation = 'yield* ' + call;
                } else {
                    const prefix = isAsync ? 'async ' : '';
                    const call = '(' + prefix + '() => {' + content + '})()';
                    invocation = isAsync ? 'await ' + call : call;
                }
                return prepared.header + '{' + prepared.prelude + aliasDeclarations.join('') +
                    'return ' + invocation + ';}';
            }
            return prepared.header + '{' + prepared.prelude + sanitizeBlockBody(node.body);
        };
        const modernPlaceholder = '__seewx_modern__';
        const wrapExpression = text => '(' + text + ')';
        const quoteString = text => JSON.stringify(text)
            .replace(/\u2028/g, '\\u2028')
            .replace(/\u2029/g, '\\u2029');
        const nullishTempNames = [];
        const allocatedTempNames = new Set();
        const prefixInitializers = new Map();
        const reservedNameText = typeof reservedCode === 'string' ? reservedCode : '';
        const nameConflicts = name => code.includes(name) ||
            reservedNameText.includes(name) || allocatedTempNames.has(name);
        const allocateTempName = () => {
            let name;
            do {
                name = '__seewx_nc_' + scriptTempCounter;
                scriptTempCounter += 1;
            } while (nameConflicts(name));
            allocatedTempNames.add(name);
            return name;
        };
        const allocateNullishTemp = () => {
            const name = allocateTempName();
            nullishTempNames.push(name);
            return name;
        };
        let reflectCaptureTemp = null;
        const allocateReflectCapture = () => {
            if (!reflectCaptureTemp) {
                reflectCaptureTemp = allocateNullishTemp();
                prefixInitializers.set(reflectCaptureTemp,
                    "(function(){try{return (function(){}).constructor('return Reflect')();}" +
                    'catch(__seewx_reflect_error){return null;}})()');
            }
            return reflectCaptureTemp;
        };
        const intrinsicCaptures = new Map();
        const allocateIntrinsicCapture = name => {
            if (!intrinsicCaptures.has(name)) {
                let expression;
                if (name === 'BigInt' || name === 'Symbol' || name === 'Proxy') {
                    expression = "(function(){try{return (function(){}).constructor('return " +
                        name + "')();}catch(__e){return typeof " + name + " === 'function' ? " +
                        name + ' : void 0;}})()';
                } else if (name === 'TypeError') {
                    expression = "(function(){try{(null).__seewx_intrinsic__}catch(__e){return __e.constructor}})()";
                } else {
                    const tdz = '__seewx_tdz_ref__';
                    expression = "(function(){try{" + tdz + ";let " + tdz +
                        ';}catch(__e){return __e.constructor}})()';
                }
                const temp = allocateNullishTemp();
                intrinsicCaptures.set(name, temp);
                prefixInitializers.set(temp, expression);
            }
            return intrinsicCaptures.get(name);
        };
        let restHelperTemp = null;
        const allocateRestHelper = () => {
            if (!restHelperTemp) {
                const reflectTemp = allocateReflectCapture();
                let name = '__seewx_rest';
                let suffix = 0;
                while (nameConflicts(name)) {
                    suffix += 1;
                    name = '__seewx_rest_' + suffix;
                }
                allocatedTempNames.add(name);
                nullishTempNames.push(name);
                restHelperTemp = name;
                prefixInitializers.set(restHelperTemp,
                    'function(__s,__e){' +
                    "if(__s===null||__s===undefined)throw new TypeError('Cannot destructure null or undefined');" +
                    'var __O=({}).constructor,__R=' + reflectTemp + ',__r={},__k,__ks,__ss,__i,__j,__ok,__d,__ex=[],__t,__box;' +
                    'for(__i=0;__i<(__e&&__e.length||0);__i++){' +
                    '__t=__e[__i];' +
                    'if(typeof __t==="symbol"){__ex.push(__t);continue;}' +
                    '__box={};' +
                    'try{__O.defineProperty(__box,__t,{value:1,enumerable:true});}catch(__err){}' +
                    '__ks=__O.keys(__box);' +
                    'if(__ks.length){__ex.push(__ks[0]);continue;}' +
                    'if(__O.getOwnPropertySymbols){__ss=__O.getOwnPropertySymbols(__box);if(__ss.length){__ex.push(__ss[0]);continue;}}' +
                    '__ex.push(String(__t));' +
                    '}' +
                    '__s=__O(__s);' +
                    'if(__R&&__R.ownKeys){' +
                    '__ks=__R.ownKeys(__s);' +
                    'for(__i=0;__i<__ks.length;__i++){' +
                    '__k=__ks[__i];__ok=true;' +
                    'for(__j=0;__j<__ex.length;__j++){if(__ex[__j]===__k){__ok=false;break;}}' +
                    'if(!__ok)continue;' +
                    '__d=__R.getOwnPropertyDescriptor(__s,__k);' +
                    'if(__d&&__d.enumerable)__O.defineProperty(__r,__k,{value:__s[__k],writable:true,enumerable:true,configurable:true});' +
                    '}' +
                    'return __r;' +
                    '}' +
                    '__ks=__O.getOwnPropertyNames(__s);' +
                    '__ss=__O.getOwnPropertySymbols?__O.getOwnPropertySymbols(__s):[];' +
                    '__ks=__ks.concat(__ss);' +
                    'for(__i=0;__i<__ks.length;__i++){' +
                    '__k=__ks[__i];__ok=true;' +
                    'for(__j=0;__j<__ex.length;__j++){if(__ex[__j]===__k){__ok=false;break;}}' +
                    'if(!__ok)continue;' +
                    '__d=__O.getOwnPropertyDescriptor(__s,__k);' +
                    'if(__d&&__d.enumerable)__O.defineProperty(__r,__k,{value:__s[__k],writable:true,enumerable:true,configurable:true});' +
                    '}' +
                    'return __r;' +
                    '}');
            }
            return restHelperTemp;
        };
        let keyHelperTemp = null;
        const allocateKeyHelper = () => {
            if (!keyHelperTemp) {
                let name = '__seewx_key';
                let suffix = 0;
                while (nameConflicts(name)) {
                    suffix += 1;
                    name = '__seewx_key_' + suffix;
                }
                allocatedTempNames.add(name);
                nullishTempNames.push(name);
                keyHelperTemp = name;
                prefixInitializers.set(keyHelperTemp,
                    'function(__k){' +
                    'var __O=({}).constructor,__t={},__ks;' +
                    '__O.defineProperty(__t,__k,{value:1,enumerable:true});' +
                    '__ks=__O.keys(__t);if(__ks.length)return __ks[0];' +
                    'if(__O.getOwnPropertySymbols){__ks=__O.getOwnPropertySymbols(__t);if(__ks.length)return __ks[0];}' +
                    'return String(__k);' +
                    '}');
            }
            return keyHelperTemp;
        };
        const patternHasObjectRest = pattern => {
            if (!pattern || typeof pattern !== 'object') return false;
            if (pattern.type === 'ObjectPattern') {
                return (pattern.properties || []).some(property => !property ||
                    property.type === 'RestElement' || patternHasObjectRest(property.value));
            }
            if (pattern.type === 'ArrayPattern') {
                return (pattern.elements || []).some(element => patternHasObjectRest(element));
            }
            if (pattern.type === 'AssignmentPattern') return patternHasObjectRest(pattern.left);
            if (pattern.type === 'RestElement') return patternHasObjectRest(pattern.argument);
            return false;
        };
        const collectBoundPatternNames = (pattern, names = new Set()) => {
            if (!pattern || typeof pattern !== 'object') return names;
            if (pattern.type === 'Identifier') {
                names.add(pattern.name);
            } else if (pattern.type === 'AssignmentPattern') {
                collectBoundPatternNames(pattern.left, names);
            } else if (pattern.type === 'RestElement') {
                collectBoundPatternNames(pattern.argument, names);
            } else if (pattern.type === 'ObjectPattern') {
                for (const property of pattern.properties || []) {
                    if (!property) continue;
                    if (property.type === 'RestElement') {
                        collectBoundPatternNames(property.argument, names);
                    } else {
                        collectBoundPatternNames(property.value || property, names);
                    }
                }
            } else if (pattern.type === 'ArrayPattern') {
                for (const element of pattern.elements || []) {
                    collectBoundPatternNames(element, names);
                }
            }
            return names;
        };
        const isSimpleNullishLeft = node => Boolean(node && (
            node.type === 'Literal' || node.type === 'NullLiteral' || node.type === 'StringLiteral' ||
            node.type === 'NumericLiteral' || node.type === 'BooleanLiteral' ||
            node.type === 'BigIntLiteral' || node.type === 'RegExpLiteral' ||
            node.type === 'ThisExpression'
        ));
        const sanitizeExpression = node => {
            if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') return null;
            const piece = code.slice(node.start, node.end);
            if (canParseExpression(piece)) return piece;
            if (node.type === 'NumericLiteral' ||
                (node.type === 'Literal' && typeof node.value === 'number')) {
                const raw = node.extra && typeof node.extra.raw === 'string'
                    ? node.extra.raw : (typeof node.raw === 'string' ? node.raw : '');
                const normalized = raw.replace(/_/g, '');
                if (normalized && canParseExpression(normalized)) return normalized;
                if (Number.isFinite(node.value)) return String(node.value);
                if (node.value === Infinity) return '1e400';
                if (node.value === -Infinity) return '-1e400';
                return modernPlaceholder;
            }
            if (node.type === 'BigIntLiteral' ||
                (node.type === 'Literal' && typeof node.value === 'bigint')) {
                const raw = node.extra && typeof node.extra.raw === 'string'
                    ? node.extra.raw : (typeof node.raw === 'string' ? node.raw : '');
                let digits = typeof node.value === 'string'
                    ? node.value : raw.replace(/_/g, '').replace(/n$/i, '');
                if (!digits) digits = raw.replace(/_/g, '').replace(/n$/i, '');
                return 'BigInt(' + quoteString(String(digits)) + ')';
            }
            if (node.type === 'ArrowFunctionExpression' && node.body) {
                if (node.body.type === 'BlockStatement') return sanitizeFunctionBody(node);
                const body = sanitizeExpression(node.body);
                if (body === null) return null;
                const prepared = prepareFunctionHeader(node);
                if (prepared.prelude) {
                    const arrowHeader = prepared.blockHeader !== null
                        ? prepared.blockHeader : prepared.header;
                    if (prepared.wrapBody) {
                        const isAsync = Boolean(node.async);
                        if (isAsync) {
                            return arrowHeader + '{' + prepared.prelude +
                                'return await (async () => ' + wrapExpression(body) + ')();}';
                        }
                        return arrowHeader + '{' + prepared.prelude +
                            'return (() => ' + wrapExpression(body) + ')();}';
                    }
                    return arrowHeader + '{' + prepared.prelude +
                        'return ' + wrapExpression(body) + ';}';
                }
                return prepared.header + body + code.slice(node.body.end, node.end);
            }
            if (node.type === 'FunctionExpression' &&
                node.body && node.body.type === 'BlockStatement') {
                return sanitizeFunctionBody(node);
            }
            if (node.type === 'CallExpression' && node.callee &&
                (node.callee.type === 'FunctionExpression' || node.callee.type === 'ArrowFunctionExpression') &&
                node.callee.body && node.callee.body.type === 'BlockStatement') {
                const callee = sanitizeFunctionBody(node.callee);
                return code.slice(node.start, node.callee.start) + callee + code.slice(node.callee.end, node.end);
            }
            if (node.type === 'AwaitExpression') {
                const argument = node.argument
                    ? (sanitizeExpression(node.argument) || modernPlaceholder)
                    : modernPlaceholder;
                return wrapExpression('await ' + wrapExpression(argument));
            }
            if (node.type === 'YieldExpression') {
                const argument = node.argument
                    ? wrapExpression(sanitizeExpression(node.argument) || modernPlaceholder)
                    : '';
                return wrapExpression('yield' + (node.delegate ? '*' : '') +
                    (argument ? ' ' + argument : ''));
            }
            if (node.type === 'Super') return 'super';
            if (node.type === 'OptionalMemberExpression' || node.type === 'OptionalCallExpression' ||
                node.type === 'ChainExpression' || node.type === 'ImportExpression') {
                return modernPlaceholder;
            }
            if (node.type === 'TemplateLiteral') {
                const quasis = node.quasis || [];
                const expressions = node.expressions || [];
                const parts = [];
                for (let index = 0; index < quasis.length; index += 1) {
                    const quasi = quasis[index];
                    const text = quasi && quasi.value
                        ? (quasi.value.cooked !== undefined ? quasi.value.cooked : quasi.value.raw)
                        : '';
                    parts.push(quoteString(text === undefined ? '' : text));
                    if (index < expressions.length) {
                        const expression = sanitizeExpression(expressions[index]) || modernPlaceholder;
                        parts.push(wrapExpression(expression));
                    }
                }
                return wrapExpression(parts.join(' + '));
            }
            if (node.type === 'UpdateExpression') {
                const argument = sanitizeExpression(node.argument);
                if (argument === null) return null;
                const argumentText = wrapExpression(argument);
                return wrapExpression(node.prefix
                    ? node.operator + argumentText
                    : argumentText + node.operator);
            }
            if (node.type === 'AssignmentExpression') {
                if ((node.left && node.left.type === 'ArrayPattern') ||
                    (node.left && node.left.type === 'ObjectPattern')) {
                    if (node.operator !== '=') return null;
                    if (patternHasObjectRest(node.left)) {
                        const right = sanitizeExpression(node.right);
                        if (right === null) return null;
                        const srcTemp = allocateNullishTemp();
                        let boundParts = null;
                        if (node.left.type === 'ObjectPattern') {
                            boundParts = buildObjectPatternRestParts(node.left, srcTemp,
                                {requirePrefixTemps: true});
                        } else {
                            const lowered = lowerObjectRestPattern(node.left,
                                {requirePrefixTemps: true});
                            boundParts = lowered
                                ? buildLoweredObjectRestParts(lowered, srcTemp,
                                    {requirePrefixTemps: true}) : null;
                        }
                        if (!boundParts) return null;
                        const parts = [srcTemp + ' = ' + wrapExpression(right)];
                        for (const part of boundParts) parts.push(wrapExpression(part));
                        parts.push(srcTemp);
                        return wrapExpression(parts.join(', '));
                    }
                    const pattern = sanitizePattern(node.left);
                    const right = sanitizeExpression(node.right);
                    if (pattern === null || right === null) return null;
                    return wrapExpression(pattern + ' = ' + wrapExpression(right));
                }
                if ((node.operator === '||=' || node.operator === '&&=' || node.operator === '??=') &&
                    node.left && node.left.type === 'MemberExpression' &&
                    node.left.object && node.left.object.type === 'Super') {
                    const valueTemp = allocateNullishTemp();
                    let keySetup = null;
                    let access;
                    if (node.left.computed) {
                        const keyTemp = allocateNullishTemp();
                        const keyExpression = sanitizeExpression(node.left.property) || modernPlaceholder;
                        keySetup = '(' + keyTemp + ' = ' + wrapExpression(keyExpression) + ')';
                        access = 'super[' + keyTemp + ']';
                    } else {
                        access = 'super.' + code.slice(node.left.property.start, node.left.property.end);
                    }
                    const right = sanitizeExpression(node.right) || modernPlaceholder;
                    let result;
                    if (node.operator === '||=') {
                        result = '((' + valueTemp + ' = ' + access + ') || (' +
                            access + ' = ' + wrapExpression(right) + '))';
                    } else if (node.operator === '&&=') {
                        result = '((' + valueTemp + ' = ' + access + ') && (' +
                            access + ' = ' + wrapExpression(right) + '))';
                    } else {
                        result = '(((' + valueTemp + ' = ' + access + ') !== null && ' +
                            valueTemp + ' !== void 0) ? ' + valueTemp + ' : (' +
                            access + ' = ' + wrapExpression(right) + '))';
                    }
                    if (keySetup) result = '(' + keySetup + ', ' + result + ')';
                    return wrapExpression(result);
                }
                if ((node.operator === '||=' || node.operator === '&&=' || node.operator === '??=') &&
                    node.left && node.left.type === 'MemberExpression') {
                    const objectTemp = allocateNullishTemp();
                    const keyTemp = allocateNullishTemp();
                    const valueTemp = allocateNullishTemp();
                    const objectText = sanitizeExpression(node.left.object) || modernPlaceholder;
                    const keyText = node.left.computed
                        ? (sanitizeExpression(node.left.property) || modernPlaceholder)
                        : JSON.stringify(code.slice(node.left.property.start, node.left.property.end));
                    const right = sanitizeExpression(node.right) || modernPlaceholder;
                    const access = objectTemp + '[' + keyTemp + ']';
                    let result;
                    if (node.operator === '||=') {
                        result = wrapExpression('(' + valueTemp + ' = ' + access + ') || (' +
                            access + ' = ' + wrapExpression(right) + ')');
                    } else if (node.operator === '&&=') {
                        result = wrapExpression('(' + valueTemp + ' = ' + access + ') && (' +
                            access + ' = ' + wrapExpression(right) + ')');
                    } else {
                        result = wrapExpression('((' + valueTemp + ' = ' + access + ') !== null && ' +
                            valueTemp + ' !== void 0) ? ' + valueTemp + ' : (' +
                            access + ' = ' + wrapExpression(right) + ')');
                    }
                    return wrapExpression(
                        '(' + objectTemp + ' = ' + wrapExpression(objectText) + '), (' +
                        keyTemp + ' = ' + wrapExpression(keyText) + '), ' + result
                    );
                }
                if ((node.operator === '||=' || node.operator === '&&=' || node.operator === '??=') &&
                    node.left && node.left.type === 'Identifier') {
                    const valueTemp = allocateNullishTemp();
                    const leftText = code.slice(node.left.start, node.left.end);
                    const right = sanitizeExpression(node.right) || modernPlaceholder;
                    const read = wrapExpression(valueTemp + ' = ' + wrapExpression(leftText));
                    if (node.operator === '||=') {
                        return wrapExpression(read + ' || (' + leftText + ' = ' + wrapExpression(right) + ')');
                    }
                    if (node.operator === '&&=') {
                        return wrapExpression(read + ' && (' + leftText + ' = ' + wrapExpression(right) + ')');
                    }
                    return wrapExpression(
                        '((' + valueTemp + ' = ' + wrapExpression(leftText) + ') !== null && ' +
                        valueTemp + ' !== void 0) ? ' + valueTemp + ' : (' +
                        leftText + ' = ' + wrapExpression(right) + ')'
                    );
                }
                const left = sanitizeExpression(node.left);
                if (!left) return null;
                const right = sanitizeExpression(node.right) || modernPlaceholder;
                const leftText = wrapExpression(left);
                const rightText = wrapExpression(right);
                if (node.operator === '||=') {
                    return wrapExpression('(' + leftText + ' = ' + wrapExpression('(' + leftText + ' || ' + rightText + ')') + ')');
                }
                if (node.operator === '&&=') {
                    return wrapExpression('(' + leftText + ' = ' + wrapExpression('(' + leftText + ' && ' + rightText + ')') + ')');
                }
                if (node.operator === '??=') {
                    const condition = '((' + leftText + ' !== null && ' + leftText + ' !== void 0) ? ' + leftText + ' : ' + rightText + ')';
                    return wrapExpression('(' + leftText + ' = ' + wrapExpression(condition) + ')');
                }
                return wrapExpression('(' + leftText + ') ' + node.operator + ' ' + wrapExpression(rightText));
            }
            if (node.type === 'ObjectExpression') {
                const entries = node.properties || [];
                if (entries.some(property => !property ||
                    (property.type !== 'ObjectProperty' && property.type !== 'SpreadElement'))) {
                    return modernPlaceholder;
                }
                const renderProperty = property => {
                    if (!property.computed && property.shorthand && property.value &&
                        property.value.type === 'Identifier') {
                        return property.key && property.key.name ? property.key.name : code.slice(property.key.start, property.key.end);
                    }
                    let key;
                    if (property.computed) {
                        key = '[' + wrapExpression(sanitizeExpression(property.key) || modernPlaceholder) + ']';
                    } else if (property.key && property.key.type === 'BigIntLiteral') {
                        key = '[' + (sanitizeExpression(property.key) || modernPlaceholder) + ']';
                    } else if (property.key && property.key.type === 'NumericLiteral') {
                        key = sanitizeExpression(property.key) ||
                            code.slice(property.key.start, property.key.end);
                    } else {
                        key = code.slice(property.key.start, property.key.end);
                    }
                    const value = sanitizeExpression(property.value);
                    if (value === null) return null;
                    return key + ':' + wrapExpression(value);
                };
                if (entries.some(property => property.type === 'SpreadElement')) {
                    const resultTemp = allocateNullishTemp();
                    const copyTemp = allocateNullishTemp();
                    const reflectTemp = allocateReflectCapture();
                    const needsKeyCoercion = entries.some(property =>
                        property.type === 'ObjectProperty' && property.computed);
                    const keyTempFunction = needsKeyCoercion ? allocateNullishTemp() : null;
                    const copySource = '(' + copyTemp + ' = function(__o, __s) {' +
                        'var __O = ({}).constructor, __R = ' + reflectTemp + ', __k, __ks, __ss, __i, __d, __ds;' +
                        'if (__s == null) return __o;' +
                        '__s = __O(__s);' +
                        'if (__R && __R.ownKeys) {' +
                        '__ks = __R.ownKeys(__s);' +
                        'for (__i = 0; __i < __ks.length; __i++) {' +
                        '__k = __ks[__i];' +
                        '__d = __R.getOwnPropertyDescriptor(__s, __k);' +
                        'if (__d && __d.enumerable) __O.defineProperty(__o, __k, {value: __s[__k], writable: true, enumerable: true, configurable: true});' +
                        '}' +
                        'return __o;' +
                        '}' +
                        '__ds = __O.getOwnPropertyDescriptors ? __O.getOwnPropertyDescriptors(__s) : null;' +
                        'if (__ds) {' +
                        '__ks = __O.getOwnPropertyNames(__ds);' +
                        '__ss = __O.getOwnPropertySymbols ? __O.getOwnPropertySymbols(__ds) : [];' +
                        '} else {' +
                        '__ks = __O.getOwnPropertyNames(__s);' +
                        '__ss = __O.getOwnPropertySymbols ? __O.getOwnPropertySymbols(__s) : [];' +
                        '}' +
                        'for (__i = 0; __i < __ks.length; __i++) {' +
                        '__k = __ks[__i];' +
                        '__d = __O.getOwnPropertyDescriptor(__s, __k);' +
                        'if (__d && __d.enumerable) __O.defineProperty(__o, __k, {value: __s[__k], writable: true, enumerable: true, configurable: true});' +
                        '}' +
                        'for (__i = 0; __i < __ss.length; __i++) {' +
                        '__k = __ss[__i];' +
                        '__d = __O.getOwnPropertyDescriptor(__s, __k);' +
                        'if (__d && __d.enumerable) __O.defineProperty(__o, __k, {value: __s[__k], writable: true, enumerable: true, configurable: true});' +
                        '}' +
                        'return __o; })';
                    const keySource = needsKeyCoercion
                        ? '(' + keyTempFunction + ' = function(__k) {' +
                            'var __O = ({}).constructor, __t = {}, __ks, __ss;' +
                            '__O.defineProperty(__t, __k, {value: 1, enumerable: true});' +
                            '__ks = __O.keys(__t);' +
                            'if (__ks.length) return __ks[0];' +
                            'if (__O.getOwnPropertySymbols) {' +
                            '__ss = __O.getOwnPropertySymbols(__t);' +
                            'if (__ss.length) return __ss[0];' +
                            '}' +
                            'return __k; })'
                        : null;
                    const pieces = [];
                    if (keySource) pieces.push(keySource);
                    pieces.push(copySource, '(' + resultTemp + ' = {})');
                    const defineData = (keyText, valueText) =>
                        '({}).constructor.defineProperty(' + resultTemp + ', ' + keyText + ', {' +
                        'value: ' + valueText + ', writable: true, enumerable: true, configurable: true})';
                    for (const property of entries) {
                        if (property.type === 'SpreadElement') {
                            const argument = sanitizeExpression(property.argument);
                            if (argument === null) return null;
                            pieces.push(copyTemp + '(' + resultTemp + ', ' + wrapExpression(argument) + ')');
                            continue;
                        }
                        const value = sanitizeExpression(property.value);
                        if (value === null) return null;
                        const valueText = wrapExpression(value);
                        const keyName = !property.computed && property.key
                            ? (property.key.type === 'Identifier' ? property.key.name
                                : (['Literal', 'StringLiteral', 'NumericLiteral', 'BooleanLiteral',
                                    'BigIntLiteral'].includes(property.key.type) &&
                                    property.key.value !== undefined
                                    ? String(property.key.value) : null))
                            : null;
                        if (!property.computed && !property.shorthand &&
                            (!property.kind || property.kind === 'init') &&
                            keyName === '__proto__') {
                            const protoTemp = allocateNullishTemp();
                            pieces.push('(' + protoTemp + ' = ' + valueText + ', ((' + protoTemp +
                                ' === null || typeof ' + protoTemp + " === 'object' || typeof " + protoTemp +
                                " === 'function') ? ({}).constructor.setPrototypeOf(" + resultTemp + ', ' +
                                protoTemp + ') : ' + resultTemp + '))');
                            continue;
                        }
                        if (property.computed) {
                            const keyExpression = sanitizeExpression(property.key);
                            if (keyExpression === null) return null;
                            const keyTemp = allocateNullishTemp();
                            pieces.push('(' + keyTemp + ' = ' + keyTempFunction + '(' +
                                wrapExpression(keyExpression) + '), ' +
                                defineData(keyTemp, valueText) + ')');
                            continue;
                        }
                        if (keyName === null) return null;
                        pieces.push(defineData(quoteString(keyName), valueText));
                    }
                    return wrapExpression('(' + pieces.join(', ') + ')');
                }
                const properties = entries.map(renderProperty);
                if (properties.some(property => property === null)) return null;
                return '{' + properties.join(',') + '}';
            }
            if (node.type === 'CallExpression') {
                if (node.optional) return modernPlaceholder;
                const callee = sanitizeExpression(node.callee);
                const calleeText = callee === null ? modernPlaceholder
                    : (node.callee && node.callee.type === 'Super' ? 'super' : wrapExpression(callee));
                const args = (node.arguments || []).map(argument => {
                    if (!argument) return '';
                    if (argument.type === 'SpreadElement') {
                        return '...' + wrapExpression(sanitizeExpression(argument.argument) || modernPlaceholder);
                    }
                    return wrapExpression(sanitizeExpression(argument) || modernPlaceholder);
                });
                return calleeText + '(' + args.join(',') + ')';
            }
            if (node.type === 'ArrayExpression') {
                const elements = (node.elements || []).map(element => {
                    if (!element) return '';
                    if (element.type === 'SpreadElement') {
                        return '...' + wrapExpression(sanitizeExpression(element.argument) || modernPlaceholder);
                    }
                    return wrapExpression(sanitizeExpression(element) || modernPlaceholder);
                });
                return '[' + elements.join(',') + ']';
            }
            if (node.type === 'MemberExpression') {
                if (node.optional) return modernPlaceholder;
                const object = sanitizeExpression(node.object) || modernPlaceholder;
                const objectText = node.object && node.object.type === 'Super'
                    ? 'super' : wrapExpression(object);
                if (node.computed) {
                    return wrapExpression(objectText + '[' + wrapExpression(sanitizeExpression(node.property) || modernPlaceholder) + ']');
                }
                return wrapExpression(objectText + '.' + code.slice(node.property.start, node.property.end));
            }
            if (node.type === 'UnaryExpression') {
                const argument = sanitizeExpression(node.argument) || modernPlaceholder;
                const gap = node.operator === 'typeof' || node.operator === 'void' || node.operator === 'delete' ? ' ' : '';
                return wrapExpression(node.operator + gap + wrapExpression(argument));
            }
            if (node.type === 'BinaryExpression' || node.type === 'LogicalExpression') {
                if (node.operator === '??') {
                    const left = sanitizeExpression(node.left) || modernPlaceholder;
                    const right = sanitizeExpression(node.right) || modernPlaceholder;
                    if (isSimpleNullishLeft(node.left)) {
                        const leftText = wrapExpression(left);
                        return wrapExpression(
                            '(' + leftText + ' !== null && ' + leftText + ' !== void 0) ? ' +
                            leftText + ' : ' + wrapExpression(right)
                        );
                    }
                    const tempName = allocateNullishTemp();
                    const condition = '(' + tempName + ' !== null && ' + tempName + ' !== void 0) ? ' +
                        tempName + ' : ' + wrapExpression(right);
                    return wrapExpression(
                        '(' + tempName + ' = ' + wrapExpression(left) + '), ' + wrapExpression(condition)
                    );
                }
                if (node.operator === '**' && node.left &&
                    node.left.type === 'UnaryExpression') {
                    const unary = node.left;
                    const argument = unary.argument;
                    const right = sanitizeExpression(node.right) || modernPlaceholder;
                    let leftText = null;
                    const isNumericLiteral = Boolean(argument) && (
                        argument.type === 'NumericLiteral' ||
                        (argument.type === 'Literal' &&
                            (typeof argument.value === 'number' ||
                                typeof argument.value === 'string' ||
                                typeof argument.value === 'boolean' ||
                                argument.value === null)));
                    const isBigIntLiteral = Boolean(argument) && (
                        argument.type === 'BigIntLiteral' ||
                        (argument.type === 'Literal' && typeof argument.value === 'bigint'));
                    if ((unary.operator === '-' || unary.operator === '+') &&
                        isNumericLiteral) {
                        const inner = sanitizeExpression(argument) || modernPlaceholder;
                        leftText = wrapExpression('0 ' + unary.operator + ' ' + wrapExpression(inner));
                    } else if (unary.operator === '-' && isBigIntLiteral) {
                        const raw = argument.extra && typeof argument.extra.raw === 'string'
                            ? argument.extra.raw
                            : (typeof argument.raw === 'string' ? argument.raw : '');
                        const source = typeof argument.value === 'string'
                            ? argument.value : raw.replace(/_/g, '').replace(/n$/i, '');
                        try {
                            const negated = -BigInt(source);
                            leftText = 'BigInt(' + quoteString(String(negated)) + ')';
                        } catch (error) {
                            leftText = null;
                        }
                    } else if ((unary.operator === '-' || unary.operator === '+') &&
                        argument && argument.type === 'Identifier') {
                        const inner = wrapExpression(
                            sanitizeExpression(argument) || modernPlaceholder);
                        if (unary.operator === '+') {
                            leftText = wrapExpression(inner + ' * 1');
                        } else {
                            leftText = wrapExpression(
                                '(typeof ' + inner + " === 'bigint') ? " +
                                inner + ' * BigInt(-1) : (0 - ' + inner + ')');
                        }
                    } else if (unary.operator === '!' && argument) {
                        const inner = wrapExpression(
                            sanitizeExpression(argument) || modernPlaceholder);
                        leftText = wrapExpression(inner + ' ? 0 : 1');
                    } else if (unary.operator === '~' && argument &&
                        argument.type === 'Identifier') {
                        const inner = wrapExpression(
                            sanitizeExpression(argument) || modernPlaceholder);
                        leftText = wrapExpression(
                            '(typeof ' + inner + " === 'bigint') ? " +
                            inner + ' ^ BigInt(-1) : ' + inner + ' ^ -1');
                    }
                    if (leftText === null) {
                        const inner = argument
                            ? (sanitizeExpression(argument) || modernPlaceholder)
                            : modernPlaceholder;
                        const gap = unary.operator === 'typeof' || unary.operator === 'void' ||
                            unary.operator === 'delete' ? ' ' : '';
                        const unaryText = wrapExpression(unary.operator + gap +
                            wrapExpression(inner));
                        leftText = '(function(__seewx_exp){return __seewx_exp;})(' +
                            unaryText + ')';
                    }
                    return wrapExpression(wrapExpression(leftText) + ' ** ' +
                        wrapExpression(right));
                }
                const left = sanitizeExpression(node.left) || modernPlaceholder;
                const right = sanitizeExpression(node.right) || modernPlaceholder;
                return wrapExpression(wrapExpression(left) + ' ' + node.operator + ' ' + wrapExpression(right));
            }
            if (node.type === 'ConditionalExpression') {
                const test = sanitizeExpression(node.test) || modernPlaceholder;
                const consequent = sanitizeExpression(node.consequent) || modernPlaceholder;
                const alternate = sanitizeExpression(node.alternate) || modernPlaceholder;
                return wrapExpression(wrapExpression(test) + ' ? ' + wrapExpression(consequent) + ' : ' + wrapExpression(alternate));
            }
            if (node.type === 'SequenceExpression') {
                const expressions = (node.expressions || [])
                    .map(expression => wrapExpression(sanitizeExpression(expression) || modernPlaceholder));
                return wrapExpression(expressions.join(', '));
            }
            if (node.type === 'NewExpression') {
                const callee = sanitizeExpression(node.callee);
                const calleeText = callee === null ? modernPlaceholder : wrapExpression(callee);
                const args = (node.arguments || []).map(argument => {
                    if (!argument) return '';
                    if (argument.type === 'SpreadElement') {
                        return '...' + wrapExpression(sanitizeExpression(argument.argument) || modernPlaceholder);
                    }
                    return wrapExpression(sanitizeExpression(argument) || modernPlaceholder);
                });
                return 'new ' + calleeText + '(' + args.join(',') + ')';
            }
            if (node.type === 'TaggedTemplateExpression' && node.quasi &&
                node.quasi.type === 'TemplateLiteral') {
                const tag = sanitizeExpression(node.tag);
                if (tag === null) return modernPlaceholder;
                const quasis = node.quasi.quasis || [];
                const cookedParts = [];
                const rawParts = [];
                for (const quasi of quasis) {
                    const value = quasi && quasi.value ? quasi.value : {};
                    cookedParts.push(value.cooked === undefined || value.cooked === null
                        ? 'void 0' : quoteString(String(value.cooked)));
                    rawParts.push(quoteString(String(value.raw === undefined ? '' : value.raw)));
                }
                const templateTemp = allocateNullishTemp();
                prefixInitializers.set(templateTemp,
                    '(function(){var __c=[' + cookedParts.join(',') +
                    '],__r=[' + rawParts.join(',') + '];' +
                    'var __O=({}).constructor;' +
                    'if(__O.defineProperty){__O.defineProperty(__c,"raw",{value:__r});}' +
                    'else{__c.raw=__r;}' +
                    'if(__O.freeze){__O.freeze(__r);__O.freeze(__c);}' +
                    'return __c;})()');
                const args = [templateTemp];
                for (const expression of node.quasi.expressions || []) {
                    args.push(wrapExpression(sanitizeExpression(expression) || modernPlaceholder));
                }
                return wrapExpression(tag) + '(' + args.join(',') + ')';
            }
            if (node.type === 'ClassExpression') {
                return sanitizeClass(node);
            }
            return null;
        };
        const allocatePatternTemp = options =>
            options && options.requirePrefixTemps ? allocateNullishTemp() : allocateTempName();
        const objectPatternPropertyKeyName = property => {
            if (!property || property.computed || !property.key) return null;
            if (property.key.type === 'Identifier') return property.key.name;
            if (['Literal', 'StringLiteral', 'NumericLiteral', 'BooleanLiteral',
                'BigIntLiteral'].includes(property.key.type) && property.key.value !== undefined) {
                return String(property.key.value);
            }
            return null;
        };
        const appendPatternTargetParts = (parts, target, valueRef, options) => {
            if (!target) return false;
            if (target.type === 'Identifier') {
                parts.push(target.name + ' = ' + valueRef);
                return true;
            }
            if (target.type === 'AssignmentPattern') {
                const right = sanitizeExpression(target.right);
                if (right === null) return false;
                const conditional = '(' + valueRef + ' === void 0 ? ' +
                    wrapExpression(right) + ' : ' + valueRef + ')';
                if (target.left && target.left.type === 'Identifier') {
                    parts.push(target.left.name + ' = ' + conditional);
                    return true;
                }
                const defaultTemp = allocatePatternTemp(options);
                parts.push(defaultTemp + ' = ' + conditional);
                return appendPatternTargetParts(parts, target.left, defaultTemp, options);
            }
            if (target.type === 'ObjectPattern') {
                if (patternHasObjectRest(target)) {
                    return compileObjectPatternParts(target, valueRef, options, parts);
                }
                const patternText = sanitizePattern(target);
                if (patternText === null) return false;
                parts.push(patternText + ' = ' + valueRef);
                return true;
            }
            if (target.type === 'ArrayPattern') {
                if (patternHasObjectRest(target)) {
                    const lowered = lowerObjectRestPattern(target, options);
                    if (!lowered) return false;
                    const nestedParts = buildLoweredObjectRestParts(lowered, valueRef, options);
                    if (!nestedParts) return false;
                    parts.push(...nestedParts);
                    return true;
                }
                const patternText = sanitizePattern(target);
                if (patternText === null) return false;
                parts.push(patternText + ' = ' + valueRef);
                return true;
            }
            if (target.type === 'MemberExpression') {
                const targetText = sanitizeExpression(target);
                if (targetText === null) return false;
                parts.push(targetText + ' = ' + valueRef);
                return true;
            }
            if (target.type === 'RestElement') {
                return appendPatternTargetParts(parts, target.argument, valueRef, options);
            }
            return false;
        };
        const compileObjectPatternParts = (pattern, sourceText, options, parts) => {
            if (!pattern || pattern.type !== 'ObjectPattern') return false;
            const exclusions = [];
            for (const property of pattern.properties || []) {
                if (!property) return false;
                if (property.type === 'RestElement') {
                    const helper = allocateRestHelper();
                    const restExpr = helper + '(' + sourceText + ', [' +
                        exclusions.join(', ') + '])';
                    if (!appendPatternTargetParts(parts, property.argument, restExpr, options)) {
                        return false;
                    }
                    continue;
                }
                let keyExprText;
                if (property.computed) {
                    const keyExpression = sanitizeExpression(property.key);
                    if (keyExpression === null) return false;
                    const keyTemp = allocatePatternTemp(options);
                    parts.push(keyTemp + ' = ' + allocateKeyHelper() + '(' +
                        wrapExpression(keyExpression) + ')');
                    keyExprText = keyTemp;
                } else {
                    const keyName = objectPatternPropertyKeyName(property);
                    if (keyName === null) return false;
                    keyExprText = quoteString(keyName);
                }
                exclusions.push(keyExprText);
                const valueTemp = allocatePatternTemp(options);
                parts.push(valueTemp + ' = ' + sourceText + '[' + keyExprText + ']');
                if (!appendPatternTargetParts(parts, property.value, valueTemp, options)) {
                    return false;
                }
            }
            return true;
        };
        const buildObjectPatternRestParts = (pattern, sourceText, options = {}) => {
            if (!pattern || pattern.type !== 'ObjectPattern' ||
                !patternHasObjectRest(pattern)) return null;
            const parts = [];
            if (!compileObjectPatternParts(pattern, sourceText, options, parts)) return null;
            return parts;
        };
        const splitBindingAssignmentPart = part => {
            if (typeof part !== 'string') return null;
            const trimmed = part.trim();
            if (/^[A-Za-z_$][\w$]*\s*=\s*[\s\S]*$/.test(trimmed)) {
                const eqIndex = trimmed.indexOf('=');
                return {
                    left: trimmed.slice(0, eqIndex).trim(),
                    right: trimmed.slice(eqIndex + 1).trim(),
                    names: [trimmed.slice(0, eqIndex).trim()],
                };
            }
            try {
                const ast = babelParser.parse('(' + trimmed + ');', {sourceType: 'script'});
                const statement = ast.program && ast.program.body && ast.program.body[0];
                const expression = statement && statement.type === 'ExpressionStatement'
                    ? statement.expression : null;
                if (!expression || expression.type !== 'AssignmentExpression' ||
                    expression.operator !== '=' || !expression.left) return null;
                const leftEnd = expression.left.end - 1;
                if (leftEnd < 0 || leftEnd > trimmed.length) return null;
                const left = trimmed.slice(0, leftEnd).trim();
                const eqIndex = trimmed.indexOf('=', leftEnd);
                if (eqIndex < 0) return null;
                return {
                    left,
                    right: trimmed.slice(eqIndex + 1).trim(),
                    names: Array.from(collectBoundPatternNames(expression.left)),
                };
            } catch (error) {
                return null;
            }
        };
        const transformBindingPartsToVarDeclarators = (parts, bindings) => {
            const declarators = [];
            for (const part of parts) {
                const split = splitBindingAssignmentPart(part);
                if (!split) {
                    declarators.push(part);
                    continue;
                }
                const names = split.names;
                const bound = names.filter(name => bindings.has(name));
                const fresh = names.filter(name => !bindings.has(name));
                if (bound.length === 0) {
                    declarators.push(split.left + ' = ' + split.right);
                } else {
                    for (const name of fresh) declarators.push(name);
                    const temp = allocateTempName();
                    declarators.push(temp + ' = (' + split.left + ' = ' + split.right + ')');
                }
            }
            return declarators;
        };
        const lowerPatternBindingParts = (pattern, sourceText, options = {}) => {
            if (pattern.type === 'ObjectPattern') {
                return buildObjectPatternRestParts(pattern, sourceText, options);
            }
            const lowered = lowerObjectRestPattern(pattern, options);
            return lowered ? buildLoweredObjectRestParts(lowered, sourceText, options) : null;
        };
        const lowerObjectRestPattern = (pattern, options = {}) => {
            if (!pattern || !['ObjectPattern', 'ArrayPattern'].includes(pattern.type) ||
                !patternHasObjectRest(pattern)) {
                return null;
            }
            const collector = {
                exclusions: [],
                restTarget: null,
                hasProperties: false,
                nested: [],
            };
            const patternText = sanitizePattern(pattern, {
                restCollector: collector,
                requirePrefixTemps: Boolean(options.requirePrefixTemps),
            });
            if (patternText === null) return null;
            if (!collector.restTarget && collector.nested.length === 0) return null;
            let restTarget = null;
            if (collector.restTarget) {
                restTarget = sanitizePattern(collector.restTarget);
                if (restTarget === null) return null;
            }
            return {
                patternText: collector.hasProperties ? patternText : null,
                exclusions: collector.exclusions,
                restTarget,
                nested: collector.nested,
            };
        };
        const buildLoweredObjectRestParts = (lowered, sourceText, options = {}) => {
            if (!lowered) return null;
            const parts = [];
            if (lowered.patternText) {
                parts.push(lowered.patternText + ' = ' + sourceText);
            }
            for (const nested of lowered.nested || []) {
                if (nested.pattern && nested.pattern.type === 'ObjectPattern') {
                    const nestedParts = buildObjectPatternRestParts(nested.pattern,
                        nested.source, options);
                    if (!nestedParts) return null;
                    parts.push(...nestedParts);
                    continue;
                }
                const nestedLowered = lowerObjectRestPattern(nested.pattern, options);
                if (!nestedLowered) return null;
                const nestedParts = buildLoweredObjectRestParts(nestedLowered, nested.source, options);
                if (!nestedParts) return null;
                parts.push(...nestedParts);
            }
            if (lowered.restTarget) {
                const helper = allocateRestHelper();
                parts.push(lowered.restTarget + ' = ' + helper + '(' + sourceText +
                    ', [' + lowered.exclusions.join(', ') + '])');
            }
            return parts;
        };
        const sanitizeDeclarator = declaration => {
            if (!declaration || typeof declaration.start !== 'number' || typeof declaration.end !== 'number') return null;
            const piece = code.slice(declaration.start, declaration.end);
            if (canParse('var ' + piece + ';')) return piece;
            if (!declaration.id) return null;
            if (declaration.id.type === 'Identifier') {
                if (!declaration.init) return null;
                const init = sanitizeExpression(declaration.init);
                if (init === null) return null;
                return code.slice(declaration.start, declaration.init.start) + init +
                    code.slice(declaration.init.end, declaration.end);
            }
            if (patternHasObjectRest(declaration.id)) {
                if (!declaration.init) return null;
                const init = sanitizeInitializer(declaration.init);
                if (init === null) return null;
                const srcTemp = allocateTempName();
                let boundParts = null;
                if (declaration.id.type === 'ObjectPattern') {
                    boundParts = buildObjectPatternRestParts(declaration.id, srcTemp, {});
                } else {
                    const lowered = lowerObjectRestPattern(declaration.id);
                    boundParts = lowered
                        ? buildLoweredObjectRestParts(lowered, srcTemp, {}) : null;
                }
                if (!boundParts) return null;
                return [srcTemp + ' = ' + init, ...boundParts].join(', ');
            }
            const pattern = sanitizePattern(declaration.id);
            if (pattern === null) return null;
            const prefix = code.slice(declaration.start, declaration.id.start) + pattern;
            if (!declaration.init) {
                return prefix + code.slice(declaration.id.end, declaration.end);
            }
            const init = sanitizeExpression(declaration.init);
            if (init === null) return null;
            return prefix + code.slice(declaration.id.end, declaration.init.start) + init +
                code.slice(declaration.init.end, declaration.end);
        };
        const sanitizeClass = node => {
            if (!node || !node.body || typeof node.start !== 'number' ||
                typeof node.body.start !== 'number') return null;
            let header = code.slice(node.start, node.body.start);
            if (node.superClass) {
                const superText = sanitizeExpression(node.superClass);
                if (superText === null) return null;
                const relStart = node.superClass.start - node.start;
                const relEnd = node.superClass.end - node.start;
                header = header.slice(0, relStart) + superText + header.slice(relEnd);
            }
            let body = '';
            let cursor = node.body.start + 1;
            for (const element of node.body.body || []) {
                if (!element || typeof element.start !== 'number' ||
                    typeof element.end !== 'number') return null;
                body += code.slice(cursor, element.start);
                if (element.type === 'ClassMethod' && element.body &&
                    element.body.type === 'BlockStatement') {
                    let methodText = sanitizeFunctionBody(element);
                    if (element.computed && element.key &&
                        typeof element.key.start === 'number' &&
                        typeof element.key.end === 'number') {
                        const rawKey = code.slice(element.key.start, element.key.end);
                        const sanitizedKey = sanitizeExpression(element.key);
                        if (sanitizedKey !== null && sanitizedKey !== rawKey) {
                            const relStart = element.key.start - element.start;
                            const relEnd = element.key.end - element.start;
                            if (methodText.slice(relStart, relEnd) === rawKey) {
                                methodText = methodText.slice(0, relStart) + sanitizedKey +
                                    methodText.slice(relEnd);
                            }
                        }
                    }
                    body += methodText;
                } else {
                    return null;
                }
                cursor = element.end;
            }
            body += code.slice(cursor, node.body.end);
            return header + '{' + body;
        };
        const sanitizeNode = (node, bindings = null) => {
            if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') return '';
            const piece = code.slice(node.start, node.end);
            const rewriteVarBindings = Boolean(bindings && bindings.size > 0 &&
                node.type === 'VariableDeclaration' && node.kind === 'var');
            const hasBindingScope = Boolean(bindings && bindings.size > 0);
            const compoundStatement = ['BlockStatement', 'IfStatement', 'ForStatement',
                'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement',
                'TryStatement', 'LabeledStatement', 'SwitchStatement'].includes(node.type);
            if (!rewriteVarBindings && !(hasBindingScope && compoundStatement) &&
                canParse(piece)) return piece;
            if (node.type === 'ReturnStatement' || node.type === 'ThrowStatement') {
                if (canParse('function __seewx__(){' + piece + '}')) return piece;
                if (node.argument) {
                    const argument = sanitizeExpression(node.argument);
                    if (argument !== null) {
                        let suffix = code.slice(node.argument.end, node.end);
                        if (!suffix.trim()) suffix = ';';
                        return code.slice(node.start, node.argument.start) + argument + suffix;
                    }
                    let suffix = code.slice(node.argument.end, node.end);
                    if (!suffix.trim()) suffix = ';';
                    return code.slice(node.start, node.argument.start) + modernPlaceholder + suffix;
                }
                return ';';
            }
            if (node.type === 'BreakStatement' || node.type === 'ContinueStatement') return piece;
            if (node.type === 'ClassDeclaration') {
                const sanitized = sanitizeClass(node);
                if (sanitized !== null) return sanitized;
                const name = node.id && node.id.type === 'Identifier' ? node.id.name : '';
                return name ? 'var ' + name + ' = ' + modernPlaceholder + ';' : ';';
            }
            if (node.type === 'VariableDeclaration') {
                if (rewriteVarBindings) {
                    const statements = [];
                    let valid = true;
                    for (const declaration of node.declarations || []) {
                        if (declaration && declaration.id &&
                            declaration.id.type === 'Identifier' &&
                            bindings.has(declaration.id.name)) {
                            if (declaration.init) {
                                const init = sanitizeInitializer(declaration.init);
                                if (init === null) {
                                    valid = false;
                                    break;
                                }
                                statements.push(declaration.id.name + ' = ' + init + ';');
                            } else {
                                statements.push(';');
                            }
                        } else if (declaration && declaration.id &&
                            ['ObjectPattern', 'ArrayPattern'].includes(declaration.id.type) &&
                            patternHasObjectRest(declaration.id) &&
                            Array.from(collectBoundPatternNames(declaration.id))
                                .some(name => bindings.has(name))) {
                            if (!declaration.init) {
                                valid = false;
                                break;
                            }
                            const init = sanitizeInitializer(declaration.init);
                            if (init === null) {
                                valid = false;
                                break;
                            }
                            const sourceTemp = allocateTempName();
                            const parts = lowerPatternBindingParts(declaration.id,
                                sourceTemp, {});
                            if (!parts) {
                                valid = false;
                                break;
                            }
                            const declarators = transformBindingPartsToVarDeclarators(
                                [sourceTemp + ' = ' + init, ...parts], bindings);
                            statements.push('var ' + declarators.join(', ') + ';');
                        } else if (declaration && declaration.id &&
                            ['ObjectPattern', 'ArrayPattern'].includes(declaration.id.type) &&
                            !patternHasObjectRest(declaration.id) &&
                            Array.from(collectBoundPatternNames(declaration.id))
                                .some(name => bindings.has(name))) {
                            const boundNames = Array.from(
                                collectBoundPatternNames(declaration.id));
                            const freshNames = boundNames.filter(name => !bindings.has(name));
                            if (freshNames.length > 0) {
                                statements.push('var ' + freshNames.join(', ') + ';');
                            }
                            if (!declaration.init) {
                                statements.push(';');
                            } else {
                                const patternText = sanitizePattern(declaration.id);
                                const init = sanitizeInitializer(declaration.init);
                                if (patternText === null || init === null) {
                                    valid = false;
                                    break;
                                }
                                statements.push('(' + patternText + ' = ' + init + ');');
                            }
                        } else {
                            const text = sanitizeDeclarator(declaration);
                            if (text === null) {
                                valid = false;
                                break;
                            }
                            statements.push('var ' + text + ';');
                        }
                    }
                    if (valid) {
                        if (statements.length > 1) return '{ ' + statements.join(' ') + ' }';
                        return statements.join(' ');
                    }
                }
                if (Array.isArray(node.declarations) && node.declarations.length > 1) {
                    const parts = [];
                    for (const declaration of node.declarations) {
                        let text = sanitizeDeclarator(declaration);
                        if (text === null) {
                            if (declaration && declaration.id && declaration.id.type === 'Identifier') {
                                text = declaration.id.name + ' = ' + modernPlaceholder;
                            } else if (declaration && declaration.id) {
                                const pattern = sanitizePattern(declaration.id);
                                if (pattern !== null) {
                                    text = pattern + (declaration.init ? ' = ' + modernPlaceholder : '');
                                }
                            }
                        }
                        if (text !== null) parts.push(text);
                    }
                    if (parts.length > 0) return node.kind + ' ' + parts.join(', ') + ';';
                    return ';';
                }
                if (node.declarations && node.declarations.length === 1) {
                    const text = sanitizeDeclarator(node.declarations[0]);
                    if (text !== null) return node.kind + ' ' + text + ';';
                }
                return ';';
            }
            if ((node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' ||
                 node.type === 'ArrowFunctionExpression') &&
                node.body && node.body.type === 'BlockStatement') {
                return sanitizeFunctionBody(node);
            }
            if (node.type === 'BlockStatement') {
                return '{' + sanitizeBlockBody(node, bindings);
            }
            if (node.type === 'ExpressionStatement') {
                const expression = sanitizeExpression(node.expression);
                if (expression === null) return ';';
                return code.slice(node.start, node.expression.start) + expression + code.slice(node.expression.end, node.end);
            }
            if (node.type === 'IfStatement') {
                const test = sanitizeExpression(node.test) || modernPlaceholder;
                const consequent = sanitizeNode(node.consequent, bindings);
                let output = code.slice(node.start, node.test.start) + test +
                    code.slice(node.test.end, node.consequent.start) + consequent;
                if (node.alternate) {
                    output += code.slice(node.consequent.end, node.alternate.start) + sanitizeNode(node.alternate, bindings);
                }
                return output;
            }
            if (node.type === 'WhileStatement') {
                if (!node.body) return ';';
                const test = sanitizeExpression(node.test) || modernPlaceholder;
                return code.slice(node.start, node.test.start) + test +
                    code.slice(node.test.end, node.body.start) + sanitizeNode(node.body, bindings);
            }
            if (node.type === 'DoWhileStatement') {
                if (!node.body) return ';';
                const test = sanitizeExpression(node.test) || modernPlaceholder;
                return code.slice(node.start, node.body.start) + sanitizeNode(node.body, bindings) +
                    code.slice(node.body.end, node.test.start) + test + code.slice(node.test.end, node.end);
            }
            if (node.type === 'ForStatement') {
                if (!node.body) return ';';
                let init = '';
                let handledInit = false;
                if (node.init && node.init.type === 'VariableDeclaration' &&
                    bindings && bindings.size > 0 && node.init.kind === 'var') {
                    const declarations = node.init.declarations || [];
                    const hasBoundDeclarator = declarations.some(declaration => {
                        if (!declaration || !declaration.id) return false;
                        const names = declaration.id.type === 'Identifier'
                            ? [declaration.id.name]
                            : Array.from(collectBoundPatternNames(declaration.id));
                        return names.some(name => bindings.has(name));
                    });
                    if (hasBoundDeclarator) {
                        const entries = [];
                        let valid = true;
                        for (const declaration of declarations) {
                            if (!declaration || !declaration.id) {
                                valid = false;
                                break;
                            }
                            const id = declaration.id;
                            const initExpr = declaration.init
                                ? sanitizeInitializer(declaration.init) : null;
                            if (declaration.init && initExpr === null) {
                                valid = false;
                                break;
                            }
                            if (id.type === 'Identifier') {
                                const name = id.name;
                                if (bindings.has(name)) {
                                    if (initExpr !== null) {
                                        entries.push({kind: 'boundExpr', text:
                                            '(' + name + ' = ' + wrapExpression(initExpr) + ')'});
                                    }
                                } else if (declaration.init) {
                                    entries.push({kind: 'varDecl', decl: name, init: initExpr});
                                } else {
                                    entries.push({kind: 'varDecl', decl: name, init: null});
                                }
                                continue;
                            }
                            if (!['ObjectPattern', 'ArrayPattern'].includes(id.type)) {
                                valid = false;
                                break;
                            }
                            if (patternHasObjectRest(id)) {
                                if (initExpr === null) {
                                    valid = false;
                                    break;
                                }
                                const sourceTemp = allocateTempName();
                                const parts = lowerPatternBindingParts(id, sourceTemp, {});
                                if (!parts) {
                                    valid = false;
                                    break;
                                }
                                entries.push({kind: 'varParts', parts:
                                    transformBindingPartsToVarDeclarators(
                                        [sourceTemp + ' = ' + initExpr, ...parts], bindings)});
                                continue;
                            }
                            const patternText = sanitizePattern(id);
                            if (patternText === null) {
                                valid = false;
                                break;
                            }
                            const boundNames = Array.from(collectBoundPatternNames(id));
                            const bound = boundNames.filter(name => bindings.has(name));
                            const fresh = boundNames.filter(name => !bindings.has(name));
                            if (bound.length === 0) {
                                if (initExpr === null) {
                                    valid = false;
                                    break;
                                }
                                entries.push({kind: 'varDecl',
                                    decl: patternText + ' = ' + wrapExpression(initExpr),
                                    init: null, rawDecl: true});
                            } else if (fresh.length === 0) {
                                if (initExpr !== null) {
                                    entries.push({kind: 'boundExpr', text:
                                        '(' + patternText + ' = ' +
                                        wrapExpression(initExpr) + ')'});
                                }
                            } else if (initExpr === null) {
                                valid = false;
                                break;
                            } else {
                                entries.push({kind: 'mixedPattern', fresh,
                                    patternText, initExpr});
                            }
                        }
                        if (valid) {
                            const needsVarList = entries.some(entry =>
                                entry.kind === 'varDecl' || entry.kind === 'mixedPattern' ||
                                entry.kind === 'varParts');
                            if (needsVarList) {
                                const varParts = [];
                                for (const entry of entries) {
                                    if (entry.kind === 'boundExpr') {
                                        const temp = allocateTempName();
                                        varParts.push(temp + ' = ' + entry.text);
                                    } else if (entry.kind === 'varDecl') {
                                        if (entry.rawDecl) varParts.push(entry.decl);
                                        else {
                                            varParts.push(entry.decl + (entry.init !== null
                                                ? ' = ' + wrapExpression(entry.init) : ''));
                                        }
                                    } else if (entry.kind === 'mixedPattern') {
                                        for (const name of entry.fresh) varParts.push(name);
                                        const temp = allocateTempName();
                                        varParts.push(temp + ' = (' + entry.patternText +
                                            ' = ' + wrapExpression(entry.initExpr) + ')');
                                    } else if (entry.kind === 'varParts') {
                                        varParts.push(...entry.parts);
                                    }
                                }
                                init = varParts.length > 0 ? 'var ' + varParts.join(', ') : '';
                                handledInit = true;
                            } else {
                                init = entries.map(entry => entry.text).join(', ');
                                handledInit = true;
                            }
                        }
                    }
                }
                if (node.init && !handledInit) {
                    if (node.init.type === 'VariableDeclaration') {
                        const parts = (node.init.declarations || []).map(declaration => {
                            const text = sanitizeDeclarator(declaration);
                            if (text !== null) return text;
                            if (declaration.id && declaration.id.type === 'Identifier') {
                                return declaration.id.name + '=' + modernPlaceholder;
                            }
                            return modernPlaceholder;
                        });
                        init = node.init.kind + ' ' + parts.join(', ');
                    } else {
                        const initExpression = sanitizeExpression(node.init);
                        init = initExpression === null ? modernPlaceholder : '(' + initExpression + ')';
                    }
                }
                const test = node.test ? (sanitizeExpression(node.test) || modernPlaceholder) : '';
                const update = node.update ? (sanitizeExpression(node.update) || modernPlaceholder) : '';
                return 'for (' + init + ';' + test + ';' + update + ') ' +
                    sanitizeNode(node.body, bindings);
            }
            if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
                if (!node.body) return ';';
                const right = sanitizeExpression(node.right) || modernPlaceholder;
                let leftText = node.left ? code.slice(node.left.start, node.left.end) : '';
                let restPrelude = null;
                if (node.left && node.left.type === 'VariableDeclaration') {
                    const declarations = node.left.declarations || [];
                    const bindingDeclaration = bindings && bindings.size > 0 &&
                        node.left.kind === 'var' && declarations.length === 1 &&
                        declarations[0] && declarations[0].id &&
                        ((declarations[0].id.type === 'Identifier' &&
                            bindings.has(declarations[0].id.name)) ||
                            (['ObjectPattern', 'ArrayPattern'].includes(declarations[0].id.type) &&
                                !patternHasObjectRest(declarations[0].id) &&
                                Array.from(collectBoundPatternNames(declarations[0].id))
                                    .some(name => bindings.has(name))));
                    if (bindingDeclaration) {
                        if (declarations[0].id.type === 'Identifier') {
                            leftText = declarations[0].id.name;
                        } else {
                            const pattern = sanitizePattern(declarations[0].id);
                            if (pattern !== null) leftText = pattern;
                            const freshNames = Array.from(
                                collectBoundPatternNames(declarations[0].id))
                                .filter(name => !bindings.has(name));
                            if (freshNames.length > 0) {
                                restPrelude = 'var ' + freshNames.join(', ') + ';';
                            }
                        }
                    } else if (declarations.length === 1 && declarations[0] &&
                        patternHasObjectRest(declarations[0].id) && !declarations[0].init) {
                        const synthetic = allocateTempName();
                        let parts = null;
                        if (declarations[0].id.type === 'ObjectPattern') {
                            parts = buildObjectPatternRestParts(declarations[0].id, synthetic, {});
                        } else {
                            const lowered = lowerObjectRestPattern(declarations[0].id);
                            parts = lowered
                                ? buildLoweredObjectRestParts(lowered, synthetic, {}) : null;
                        }
                        if (parts) {
                            leftText = node.left.kind + ' ' + synthetic;
                            const transformedParts = node.left.kind === 'var' &&
                                bindings && bindings.size > 0
                                ? transformBindingPartsToVarDeclarators(parts, bindings)
                                : parts;
                            restPrelude = node.left.kind + ' ' +
                                transformedParts.join(', ') + ';';
                        }
                    } else if (declarations.length === 1) {
                        const sanitizedDeclaration = sanitizeDeclarator(declarations[0]);
                        if (sanitizedDeclaration !== null) {
                            leftText = node.left.kind + ' ' + sanitizedDeclaration;
                        }
                    }
                } else if (node.left && node.left.type !== 'Identifier') {
                    if (patternHasObjectRest(node.left)) {
                        const synthetic = allocateNullishTemp();
                        let parts = null;
                        if (node.left.type === 'ObjectPattern') {
                            parts = buildObjectPatternRestParts(node.left, synthetic,
                                {requirePrefixTemps: true});
                        } else {
                            const lowered = lowerObjectRestPattern(node.left,
                                {requirePrefixTemps: true});
                            parts = lowered
                                ? buildLoweredObjectRestParts(lowered, synthetic,
                                    {requirePrefixTemps: true}) : null;
                        }
                        if (parts) {
                            leftText = synthetic;
                            restPrelude = parts.map(part => wrapExpression(part)).join(', ') + ';';
                        }
                    } else {
                        const pattern = sanitizePattern(node.left);
                        if (pattern !== null) leftText = pattern;
                    }
                }
                let bodyText = sanitizeNode(node.body, bindings);
                if (restPrelude) {
                    bodyText = '{' + restPrelude + bodyText + '}';
                }
                const prefix = node.left
                    ? code.slice(node.start, node.left.start) + leftText + code.slice(node.left.end, node.right.start)
                    : code.slice(node.start, node.right.start);
                return prefix + right + code.slice(node.right.end, node.body.start) + bodyText;
            }
            if (node.type === 'TryStatement') {
                if (!node.block) return ';';
                let output = code.slice(node.start, node.block.start) + sanitizeNode(node.block, bindings);
                let cursor = node.block.end;
                if (node.handler && node.handler.body) {
                    let handlerPrefix = '';
                    let catchPrelude = '';
                    if (node.handler.param &&
                        typeof node.handler.param.start === 'number' &&
                        typeof node.handler.param.end === 'number' &&
                        typeof node.handler.start === 'number') {
                        let replacement = null;
                        if (patternHasObjectRest(node.handler.param) &&
                            ['ObjectPattern', 'ArrayPattern'].includes(node.handler.param.type)) {
                            const synthetic = allocateTempName();
                            const declarations = node.handler.param.type === 'ObjectPattern'
                                ? buildObjectPatternRestParts(node.handler.param, synthetic, {})
                                : (() => {
                                    const lowered = lowerObjectRestPattern(node.handler.param);
                                    return lowered
                                        ? buildLoweredObjectRestParts(lowered, synthetic, {}) : null;
                                })();
                            if (declarations) {
                                catchPrelude = 'let ' + declarations.join(', ') + ';';
                                replacement = synthetic;
                            }
                        }
                        if (replacement === null) replacement = sanitizePattern(node.handler.param);
                        if (replacement !== null) {
                            const header = code.slice(node.handler.start, node.handler.body.start);
                            const relativeStart = node.handler.param.start - node.handler.start;
                            const relativeEnd = node.handler.param.end - node.handler.start;
                            handlerPrefix = code.slice(cursor, node.handler.start) +
                                header.slice(0, relativeStart) + replacement + header.slice(relativeEnd);
                        } else {
                            handlerPrefix = code.slice(cursor, node.handler.body.start);
                        }
                    } else {
                        handlerPrefix = code.slice(cursor, node.handler.body.start);
                        if (!node.handler.param && typeof node.handler.start === 'number') {
                            const relativeCatch = node.handler.start - cursor;
                            const afterCatch = relativeCatch + 'catch'.length;
                            handlerPrefix = handlerPrefix.slice(0, afterCatch) + ' (__seewx_error)' +
                                handlerPrefix.slice(afterCatch);
                        }
                    }
                    output += handlerPrefix;
                    const sanitizedBody = sanitizeNode(node.handler.body, bindings);
                    if (catchPrelude && sanitizedBody.startsWith('{')) {
                        output += '{' + catchPrelude + sanitizedBody.slice(1);
                    } else {
                        output += sanitizedBody;
                    }
                    cursor = node.handler.body.end;
                }
                if (node.finalizer) {
                    output += code.slice(cursor, node.finalizer.start) + sanitizeNode(node.finalizer, bindings);
                }
                return output;
            }
            if (node.type === 'LabeledStatement') {
                if (!node.body) return ';';
                return code.slice(node.start, node.body.start) + sanitizeNode(node.body, bindings);
            }
            if (node.type === 'SwitchStatement') {
                if (!node.discriminant) return ';';
                const discriminant = sanitizeExpression(node.discriminant);
                if (discriminant === null) return ';';
                let output = 'switch (' + discriminant + ') {\n';
                for (const switchCase of node.cases || []) {
                    if (switchCase.test) {
                        const test = sanitizeExpression(switchCase.test);
                        if (test === null) continue;
                        output += 'case ' + test + ':\n';
                    } else {
                        output += 'default:\n';
                    }
                    for (const statement of switchCase.consequent || []) {
                        output += sanitizeNode(statement, bindings) + '\n';
                    }
                }
                return output + '}';
            }
            return ';';
        };
        let output = '';
        let cursor = 0;
        let anyChanged = false;
        for (const node of ast.program.body) {
            if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') continue;
            if (node.start < cursor) continue;
            const original = code.slice(node.start, node.end);
            const replacement = sanitizeNode(node);
            output += code.slice(cursor, node.start) + replacement;
            if (replacement !== original) anyChanged = true;
            cursor = node.end;
        }
        if (anyChanged) {
            const prefix = nullishTempNames.length > 0
                ? 'var ' + nullishTempNames.map(name => prefixInitializers.has(name)
                    ? name + ' = ' + prefixInitializers.get(name) : name).join(', ') + ';\n'
                : '';
            let insertionPoint = 0;
            if (prefix) {
                for (const directive of ast.program.directives || []) {
                    if (directive && typeof directive.end === 'number') {
                        insertionPoint = Math.max(insertionPoint, directive.end);
                    }
                }
                if (insertionPoint === 0) {
                    for (const node of ast.program.body) {
                        if (!node || node.type !== 'ExpressionStatement') break;
                        const isDirective = node.directive !== undefined ||
                            (node.expression && (
                                node.expression.type === 'StringLiteral' ||
                                (node.expression.type === 'Literal' &&
                                 typeof node.expression.value === 'string')
                            ));
                        if (!isDirective || typeof node.end !== 'number') break;
                        insertionPoint = node.end;
                    }
                }
            }
            const candidate = insertionPoint > 0
                ? output.slice(0, insertionPoint) + '\n' + prefix +
                    output.slice(insertionPoint) + code.slice(cursor)
                : prefix + output + code.slice(cursor);
            if (canParse(candidate)) return candidate;
        }
        // Last resort: preserve the legacy statement-dropping behavior.
        let fallback = '';
        let fallbackCursor = 0;
        for (const node of ast.program.body) {
            if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') continue;
            if (node.start < fallbackCursor) continue;
            const piece = code.slice(node.start, node.end);
            fallback += code.slice(fallbackCursor, node.start) + (canParse(piece) ? piece : ';');
            fallbackCursor = node.end;
        }
        return fallback + code.slice(fallbackCursor);
    }
    return sanitizeModernScriptTokens(code);
}

function sanitizeModernScriptTokens(code) {
    let tokens;
    try {
        tokens = esprima.tokenize(code, { range: true });
    } catch (error) {
        return code;
    }
    if (tokens.length === 0) return code;
    const modernTokens = new Set();
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        const next = tokens[index + 1];
        if (token.type !== 'Punctuator' || !next || token.range[1] !== next.range[0]) continue;
        if (token.value === '?' && next.type === 'Punctuator' && (next.value === '.' || next.value === '?')) {
            modernTokens.add(token);
            modernTokens.add(next);
            continue;
        }
        if ((token.value === '||' || token.value === '&&') && next.value === '=') {
            modernTokens.add(token);
            modernTokens.add(next);
        }
    }
    if (modernTokens.size === 0) return code;

    const chunks = [];
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let chunkStart = 0;
    let chunkTokenStart = 0;
    const pushChunk = endIndex => {
        chunks.push({
            tokens: tokens.slice(chunkTokenStart, endIndex + 1),
            start: tokens[chunkTokenStart].range[0],
            end: tokens[endIndex].range[1],
        });
        chunkTokenStart = endIndex + 1;
    };
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        const value = token.value;
        if (token.type === 'Punctuator') {
            if (value === '(') parenDepth += 1;
            else if (value === ')' && parenDepth > 0) parenDepth -= 1;
            else if (value === '[') bracketDepth += 1;
            else if (value === ']' && bracketDepth > 0) bracketDepth -= 1;
            else if (value === '{') braceDepth += 1;
            else if (value === '}' && braceDepth > 0) braceDepth -= 1;
        }
        if (parenDepth !== 0 || bracketDepth !== 0 || braceDepth !== 0) continue;
        let endChunk = false;
        if (token.type === 'Punctuator' && value === ';') {
            endChunk = true;
        } else if (token.type === 'Punctuator' && value === '}') {
            const next = tokens[index + 1];
            const continues = next && (
                next.value === ';' ||
                (next.type === 'Keyword' && ['else', 'catch', 'finally', 'while'].includes(next.value))
            );
            if (!continues) endChunk = true;
        }
        if (endChunk) pushChunk(index);
    }
    if (chunkTokenStart < tokens.length) pushChunk(tokens.length - 1);

    let output = '';
    let cursor = 0;
    for (const chunk of chunks) {
        output += code.slice(cursor, chunk.start);
        if (chunk.tokens.some(token => modernTokens.has(token))) output += ';';
        else output += code.slice(chunk.start, chunk.end);
        cursor = chunk.end;
    }
    output += code.slice(cursor);
    return output;
}

function combineParseableScripts(scripts) {
    if (!Array.isArray(scripts)) return '';
    const reservedCode = scripts.filter(script => typeof script === 'string').join('\n');
    const parseable = [];
    for (const script of scripts) {
        if (typeof script !== 'string') continue;
        try {
            parseScript(script);
            parseable.push(script);
            continue;
        } catch (error) {
            // Fall through to a compatibility rewrite of modern-only syntax.
        }
        const sanitized = sanitizeModernScript(script, reservedCode);
        if (sanitized === script) continue;
        try {
            parseScript(sanitized);
            parseable.push(sanitized);
        } catch (error) {
            // Browsers execute script blocks independently; one unsupported
            // syntax block must not hide later parseable renderer scripts.
        }
    }
    return parseable.join('\n;\n');
}

function walk(node, visitor, parent = null) {
    if (!node || typeof node !== 'object') return;
    if (typeof node.type === 'string') visitor(node, parent);
    for (const key of Object.keys(node)) {
        if (key === 'loc' || key === 'range' || key === 'tokens' || key === 'comments') continue;
        const value = node[key];
        if (Array.isArray(value)) {
            for (const child of value) walk(child, visitor, node);
        } else if (value && typeof value === 'object') {
            walk(value, visitor, node);
        }
    }
}

function propertyName(node, env = Object.create(null)) {
    if (!node) throw new Error('Missing property node');
    if (!node.computed && node.property && node.property.type === 'Identifier') {
        const name = node.property.name;
        if (FORBIDDEN_KEYS.has(name)) throw new Error(`Forbidden property name: ${name}`);
        return name;
    }
    const value = staticEvaluate(node.property || node, env);
    if (typeof value !== 'string' && typeof value !== 'number') {
        throw new Error('Non-static property name');
    }
    const name = String(value);
    if (FORBIDDEN_KEYS.has(name)) throw new Error(`Forbidden property name: ${name}`);
    return name;
}

function staticEvaluate(node, env = Object.create(null)) {
    if (!node) return undefined;
    switch (node.type) {
        case 'Literal':
            return node.value;
        case 'Identifier':
            if (node.name === 'undefined') return undefined;
            if (Object.prototype.hasOwnProperty.call(env, node.name)) return env[node.name];
            throw new Error(`Unknown identifier: ${node.name}`);
        case 'ArrayExpression':
            return node.elements.map(element => element ? staticEvaluate(element, env) : undefined);
        case 'ObjectExpression': {
            const result = Object.create(null);
            for (const property of node.properties) {
                if (property.type !== 'Property' || property.kind !== 'init' || property.method) {
                    throw new Error('Unsupported object property');
                }
                const key = property.computed
                    ? String(staticEvaluate(property.key, env))
                    : String(property.key.name ?? property.key.value);
                if (FORBIDDEN_KEYS.has(key)) throw new Error(`Forbidden object key: ${key}`);
                result[key] = staticEvaluate(property.value, env);
            }
            return result;
        }
        case 'UnaryExpression': {
            const value = staticEvaluate(node.argument, env);
            switch (node.operator) {
                case '+': return +value;
                case '-': return -value;
                case '!': return !value;
                case '~': return ~value;
                case 'void': return undefined;
                case 'typeof': return typeof value;
                default: throw new Error(`Unsupported unary operator: ${node.operator}`);
            }
        }
        case 'BinaryExpression': {
            const left = staticEvaluate(node.left, env);
            const right = staticEvaluate(node.right, env);
            switch (node.operator) {
                case '+': return left + right;
                case '-': return left - right;
                case '*': return left * right;
                case '/': return left / right;
                case '%': return left % right;
                case '**': return left ** right;
                case '<<': return left << right;
                case '>>': return left >> right;
                case '>>>': return left >>> right;
                case '|': return left | right;
                case '^': return left ^ right;
                case '&': return left & right;
                case '==': return left == right; // Compiler-generated data can use coercive equality.
                case '!=': return left != right;
                case '===': return left === right;
                case '!==': return left !== right;
                case '<': return left < right;
                case '<=': return left <= right;
                case '>': return left > right;
                case '>=': return left >= right;
                default: throw new Error(`Unsupported binary operator: ${node.operator}`);
            }
        }
        case 'LogicalExpression': {
            const left = staticEvaluate(node.left, env);
            if (node.operator === '&&') return left && staticEvaluate(node.right, env);
            if (node.operator === '||') return left || staticEvaluate(node.right, env);
            if (node.operator === '??') return left ?? staticEvaluate(node.right, env);
            throw new Error(`Unsupported logical operator: ${node.operator}`);
        }
        case 'ConditionalExpression':
            return staticEvaluate(node.test, env)
                ? staticEvaluate(node.consequent, env)
                : staticEvaluate(node.alternate, env);
        case 'TemplateLiteral': {
            let result = '';
            for (let index = 0; index < node.quasis.length; index += 1) {
                result += node.quasis[index].value.cooked;
                if (index < node.expressions.length) result += String(staticEvaluate(node.expressions[index], env));
            }
            return result;
        }
        case 'MemberExpression': {
            const object = staticEvaluate(node.object, env);
            if (object === null || typeof object !== 'object') throw new Error('Invalid static member access');
            const key = propertyName(node, env);
            if (!Object.prototype.hasOwnProperty.call(object, key) && !(Array.isArray(object) && key === 'length')) {
                throw new Error(`Unknown static member: ${key}`);
            }
            return object[key];
        }
        case 'AssignmentExpression': {
            if (node.operator === '=' && node.left && node.left.type === 'Identifier' &&
                /^__seewx_nc_\d+$/.test(node.left.name)) {
                const value = staticEvaluate(node.right, env);
                env[node.left.name] = value;
                return value;
            }
            throw new Error(`Unsupported assignment expression: ${node.operator}`);
        }
        case 'SequenceExpression': {
            const localEnv = Object.create(null);
            for (const key of Object.keys(env)) {
                const descriptor = Object.getOwnPropertyDescriptor(env, key);
                if (descriptor) Object.defineProperty(localEnv, key, descriptor);
            }
            let result;
            for (const expression of node.expressions) result = staticEvaluate(expression, localEnv);
            return result;
        }
        case 'CallExpression': {
            if (node.optional) throw new Error('Unsupported optional call');
            const args = node.arguments || [];
            if (node.callee && node.callee.type === 'Identifier' &&
                node.callee.name === 'BigInt' &&
                !Object.prototype.hasOwnProperty.call(env, 'BigInt') &&
                args.length === 1 && args[0] && args[0].type !== 'SpreadElement') {
                const argument = staticEvaluate(args[0], env);
                try {
                    return BigInt(argument);
                } catch (error) {
                    throw new Error('Invalid BigInt conversion');
                }
            }
            throw new Error(`Unsupported static expression: ${node.type}`);
        }
        default:
            throw new Error(`Unsupported static expression: ${node.type}`);
    }
}

function extractDefineModules(code) {
    const ast = parseScript(code);
    const modules = [];
    walk(ast, node => {
        if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier' || node.callee.name !== 'define') return;
        if (node.arguments.length < 2 || node.arguments[0].type !== 'Literal' || typeof node.arguments[0].value !== 'string') return;
        const factory = [...node.arguments].reverse().find(argument =>
            argument.type === 'FunctionExpression' || argument.type === 'ArrowFunctionExpression');
        if (!factory || !factory.body || factory.body.type !== 'BlockStatement') return;
        modules.push({
            body: code.slice(factory.body.range[0] + 1, factory.body.range[1] - 1),
            name: node.arguments[0].value
        });
    });
    return modules;
}

function safeResolve(root, candidate) {
    if (typeof candidate !== 'string' || candidate.includes('\0')) {
        throw new Error('Invalid output path');
    }
    const normalized = candidate.replace(/\\/g, '/').replace(/^\/+/, '');
    const segments = normalized.split('/');
    if (segments.some(segment => segment === '..')) throw new Error(`Unsafe output path: ${candidate}`);
    const absoluteRoot = path.resolve(root);
    const output = path.resolve(absoluteRoot, normalized);
    if (output !== absoluteRoot && !output.startsWith(absoluteRoot + path.sep)) {
        throw new Error(`Unsafe output path: ${candidate}`);
    }
    return output;
}

module.exports = {
    combineParseableScripts,
    extractDefineModules,
    parseScript,
    propertyName,
    safeResolve,
    staticEvaluate,
    walk
};
