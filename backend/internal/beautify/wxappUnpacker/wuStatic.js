/*
 * Small, deliberately incomplete static-analysis helpers for the legacy
 * unpacker. Nothing in this module evaluates package code.
 */

const esprima = require('esprima');
const babelParser = require('@babel/parser');
const path = require('path');

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseScript(code) {
    return esprima.parseScript(code, {
        comment: false,
        range: true,
        tolerant: true
    });
}

function sanitizeModernScript(code) {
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
        const canParse = text => {
            try {
                parseScript(text);
                return true;
            } catch (error) {
                return false;
            }
        };
        const canParseExpression = text => canParse('var __seewx__ = (' + text + ');');
        const sanitizeBlockBody = bodyNode => {
            let inner = '';
            let cursor = bodyNode.start + 1;
            for (const statement of bodyNode.body || []) {
                if (!statement || typeof statement.start !== 'number' || typeof statement.end !== 'number') continue;
                if (statement.start < cursor) continue;
                inner += code.slice(cursor, statement.start);
                inner += sanitizeNode(statement);
                cursor = statement.end;
            }
            inner += code.slice(cursor, bodyNode.end);
            return inner;
        };
        const sanitizePattern = pattern => {
            if (!pattern || typeof pattern.start !== 'number' || typeof pattern.end !== 'number') return null;
            const piece = code.slice(pattern.start, pattern.end);
            if (canParse('function __seewx__(' + piece + '){}')) return piece;
            if (pattern.type === 'AssignmentPattern') {
                const left = sanitizePattern(pattern.left);
                const right = sanitizeExpression(pattern.right);
                if (left === null || right === null) return null;
                return left + ' = ' + right;
            }
            if (pattern.type === 'RestElement') {
                const argument = sanitizePattern(pattern.argument);
                return argument === null ? null : '...' + argument;
            }
            if (pattern.type === 'ArrayPattern') {
                const elements = (pattern.elements || []).map(element =>
                    element === null ? '' : sanitizePattern(element));
                if (elements.some(element => element === null)) return null;
                return '[' + elements.join(', ') + ']';
            }
            if (pattern.type === 'ObjectPattern') {
                const parts = [];
                for (const property of pattern.properties || []) {
                    if (!property) continue;
                    if (property.type === 'RestElement') {
                        // Esprima 4 cannot parse object rest patterns. Keep a
                        // same-named binding so local shadowing is preserved.
                        if (property.argument && property.argument.type === 'Identifier') {
                            parts.push(property.argument.name);
                        }
                        continue;
                    }
                    let keyText;
                    if (property.computed) {
                        const keyExpression = sanitizeExpression(property.key);
                        if (keyExpression === null) return null;
                        keyText = '[' + keyExpression + ']';
                    } else {
                        keyText = code.slice(property.key.start, property.key.end);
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
                        const right = sanitizeExpression(property.value.right);
                        if (right === null) return null;
                        parts.push(keyText + ' = ' + right);
                        continue;
                    }
                    const valueText = sanitizePattern(property.value);
                    if (valueText === null) return null;
                    parts.push(keyText + ': ' + valueText);
                }
                return '{' + parts.join(', ') + '}';
            }
            if (pattern.type === 'MemberExpression') {
                return sanitizeExpression(pattern);
            }
            return null;
        };
        const sanitizeFunctionHeader = node => {
            let header = code.slice(node.start, node.body.start);
            const params = Array.isArray(node.params) ? node.params : [];
            for (let index = params.length - 1; index >= 0; index -= 1) {
                const param = params[index];
                if (!param || typeof param.start !== 'number' || typeof param.end !== 'number') continue;
                const piece = code.slice(param.start, param.end);
                const replacement = sanitizePattern(param);
                if (replacement === null || replacement === piece) continue;
                const relativeStart = param.start - node.start;
                const relativeEnd = param.end - node.start;
                header = header.slice(0, relativeStart) + replacement + header.slice(relativeEnd);
            }
            return header;
        };
        const sanitizeFunctionBody = node => {
            return sanitizeFunctionHeader(node) + '{' + sanitizeBlockBody(node.body);
        };
        const modernPlaceholder = '__seewx_modern__';
        const wrapExpression = text => '(' + text + ')';
        const quoteString = text => JSON.stringify(text)
            .replace(/\u2028/g, '\\u2028')
            .replace(/\u2029/g, '\\u2029');
        let nullishTempCounter = 0;
        const nullishTempNames = [];
        const prefixInitializers = new Map();
        const allocateNullishTemp = () => {
            let name;
            do {
                name = '__seewx_nc_' + nullishTempCounter;
                nullishTempCounter += 1;
            } while (code.includes(name));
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
            if (node.type === 'ArrowFunctionExpression' && node.body) {
                if (node.body.type === 'BlockStatement') return sanitizeFunctionBody(node);
                const body = sanitizeExpression(node.body);
                if (body === null) return null;
                return sanitizeFunctionHeader(node) + body + code.slice(node.body.end, node.end);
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
            if (node.type === 'AssignmentExpression') {
                if ((node.left && node.left.type === 'ArrayPattern') ||
                    (node.left && node.left.type === 'ObjectPattern')) {
                    if (node.operator !== '=') return null;
                    const pattern = sanitizePattern(node.left);
                    const right = sanitizeExpression(node.right);
                    if (pattern === null || right === null) return null;
                    return wrapExpression(pattern + ' = ' + wrapExpression(right));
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
                    const key = property.computed
                        ? '[' + wrapExpression(sanitizeExpression(property.key) || modernPlaceholder) + ']'
                        : code.slice(property.key.start, property.key.end);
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
                const calleeText = callee === null ? modernPlaceholder : wrapExpression(callee);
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
                if (node.computed) {
                    return wrapExpression(wrapExpression(object) + '[' + wrapExpression(sanitizeExpression(node.property) || modernPlaceholder) + ']');
                }
                return wrapExpression(wrapExpression(object) + '.' + code.slice(node.property.start, node.property.end));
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
            return null;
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
        const sanitizeNode = node => {
            if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') return '';
            const piece = code.slice(node.start, node.end);
            if (canParse(piece)) return piece;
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
            if (node.type === 'VariableDeclaration') {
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
                return '{' + sanitizeBlockBody(node);
            }
            if (node.type === 'ExpressionStatement') {
                const expression = sanitizeExpression(node.expression);
                if (expression === null) return ';';
                return code.slice(node.start, node.expression.start) + expression + code.slice(node.expression.end, node.end);
            }
            if (node.type === 'IfStatement') {
                const test = sanitizeExpression(node.test) || modernPlaceholder;
                const consequent = sanitizeNode(node.consequent);
                let output = code.slice(node.start, node.test.start) + test +
                    code.slice(node.test.end, node.consequent.start) + consequent;
                if (node.alternate) {
                    output += code.slice(node.consequent.end, node.alternate.start) + sanitizeNode(node.alternate);
                }
                return output;
            }
            if (node.type === 'WhileStatement') {
                if (!node.body) return ';';
                const test = sanitizeExpression(node.test) || modernPlaceholder;
                return code.slice(node.start, node.test.start) + test +
                    code.slice(node.test.end, node.body.start) + sanitizeNode(node.body);
            }
            if (node.type === 'DoWhileStatement') {
                if (!node.body) return ';';
                const test = sanitizeExpression(node.test) || modernPlaceholder;
                return code.slice(node.start, node.body.start) + sanitizeNode(node.body) +
                    code.slice(node.body.end, node.test.start) + test + code.slice(node.test.end, node.end);
            }
            if (node.type === 'ForStatement') {
                if (!node.body) return ';';
                let init = '';
                if (node.init) {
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
                        init = sanitizeExpression(node.init) || modernPlaceholder;
                    }
                }
                const test = node.test ? (sanitizeExpression(node.test) || modernPlaceholder) : '';
                const update = node.update ? (sanitizeExpression(node.update) || modernPlaceholder) : '';
                return 'for (' + init + ';' + test + ';' + update + ') ' + sanitizeNode(node.body);
            }
            if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
                if (!node.body) return ';';
                const right = sanitizeExpression(node.right) || modernPlaceholder;
                let leftText = node.left ? code.slice(node.left.start, node.left.end) : '';
                if (node.left && node.left.type === 'VariableDeclaration') {
                    const declarations = node.left.declarations || [];
                    if (declarations.length === 1) {
                        const sanitizedDeclaration = sanitizeDeclarator(declarations[0]);
                        if (sanitizedDeclaration !== null) {
                            leftText = node.left.kind + ' ' + sanitizedDeclaration;
                        }
                    }
                } else if (node.left && node.left.type !== 'Identifier') {
                    const pattern = sanitizePattern(node.left);
                    if (pattern !== null) leftText = pattern;
                }
                const prefix = node.left
                    ? code.slice(node.start, node.left.start) + leftText + code.slice(node.left.end, node.right.start)
                    : code.slice(node.start, node.right.start);
                return prefix + right + code.slice(node.right.end, node.body.start) + sanitizeNode(node.body);
            }
            if (node.type === 'TryStatement') {
                if (!node.block) return ';';
                let output = code.slice(node.start, node.block.start) + sanitizeNode(node.block);
                let cursor = node.block.end;
                if (node.handler && node.handler.body) {
                    let handlerPrefix = '';
                    if (node.handler.param &&
                        typeof node.handler.param.start === 'number' &&
                        typeof node.handler.param.end === 'number' &&
                        typeof node.handler.start === 'number') {
                        const pattern = sanitizePattern(node.handler.param);
                        if (pattern !== null) {
                            const header = code.slice(node.handler.start, node.handler.body.start);
                            const relativeStart = node.handler.param.start - node.handler.start;
                            const relativeEnd = node.handler.param.end - node.handler.start;
                            handlerPrefix = code.slice(cursor, node.handler.start) +
                                header.slice(0, relativeStart) + pattern + header.slice(relativeEnd);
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
                    output += sanitizeNode(node.handler.body);
                    cursor = node.handler.body.end;
                }
                if (node.finalizer) {
                    output += code.slice(cursor, node.finalizer.start) + sanitizeNode(node.finalizer);
                }
                return output;
            }
            if (node.type === 'LabeledStatement') {
                if (!node.body) return ';';
                return code.slice(node.start, node.body.start) + sanitizeNode(node.body);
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
                        output += sanitizeNode(statement) + '\n';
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
        const sanitized = sanitizeModernScript(script);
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
