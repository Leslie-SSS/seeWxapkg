const wu = require("./wuLib.js");
const {getZ, isUnresolvedValue} = require("./wuRestoreZ.js");
const {wxsBeautify} = require("./wuJs.js");
const path = require("path");
const esprima = require('esprima');
const babelParser = require('@babel/parser');
const escodegen = require('escodegen');
const {combineParseableScripts, parseScript, propertyName, staticEvaluate} = require('./wuStatic.js');
const {packageJoin, relativeContained, resolveContained} = require('./wuPaths.js');
const diagnostics = require('./wuDiagnostics.js');

function resolveWxmlOutput(root, candidate, source) {
    return resolveContained(root, candidate, 'fallback.wxml.output_unsafe', source);
}

function sourceFunction(node, source, env) {
    let returnValue;
    if (node.body.type !== 'BlockStatement') {
        try {
            returnValue = staticEvaluate(node.body, env);
        } catch (error) {
            // A concise arrow may still depend on runtime data.
        }
        return {
            __staticFunction: true,
            returnValue,
            source: source.slice(node.range[0], node.range[1]),
            toString() {
                return this.source;
            }
        };
    }
    const localEnv = Object.assign(Object.create(null), env);
    let returnIsCertain = true;
    for (const statement of node.body.body) {
        if (statement.type === 'FunctionDeclaration' || statement.type === 'EmptyStatement') continue;
        if (statement.type === 'VariableDeclaration') {
            for (const declaration of statement.declarations) {
                if (declaration.id.type !== 'Identifier' || !declaration.init) {
                    returnIsCertain = false;
                    break;
                }
                try {
                    localEnv[declaration.id.name] = staticEvaluate(declaration.init, localEnv);
                } catch (error) {
                    returnIsCertain = false;
                    break;
                }
            }
            if (!returnIsCertain) break;
            continue;
        }
        if (statement.type === 'IfStatement') {
            try {
                if (staticEvaluate(statement.test, localEnv) === false && !statement.alternate) continue;
            } catch (error) {
                // Dynamic control flow means a later direct return is uncertain.
            }
            returnIsCertain = false;
            break;
        }
        if (statement.type === 'ReturnStatement') {
            if (!statement.argument) break;
            try {
                returnValue = staticEvaluate(statement.argument, localEnv);
            } catch (error) {
                // A dynamic return value is expected for renderer functions.
            }
            break;
        }
        // Do not infer across loops, try/catch, nested blocks, calls, or
        // assignments whose effect on the returned value is not proven.
        returnIsCertain = false;
        break;
    }
    if (!returnIsCertain) returnValue = undefined;
    return {
        __staticFunction: true,
        returnValue,
        source: source.slice(node.range[0], node.range[1]),
        toString() {
            return this.source;
        }
    };
}

function evaluateRegistryNode(node, source, env) {
    if (!node) return undefined;
    if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
        return sourceFunction(node, source, env);
    }
    if (node.type === 'ObjectExpression') {
        const result = Object.create(null);
        for (const property of node.properties) {
            if (property.type !== 'Property' || property.kind !== 'init') continue;
            try {
                const key = property.computed
                    ? String(staticEvaluate(property.key, env))
                    : String(property.key.name ?? property.key.value);
                if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
                result[key] = evaluateRegistryNode(property.value, source, env);
            } catch (error) {
                // A single dynamic value inside a registry initializer must not
                // discard the entries that did evaluate.
                console.warn('Skipping dynamic WXML registry entry:', error.message);
            }
        }
        return result;
    }
    if (node.type === 'ArrayExpression') {
        return node.elements.map(element => evaluateRegistryNode(element, source, env));
    }
    if (
        node.type === 'CallExpression' &&
        node.callee.type === 'Identifier' &&
        node.callee.name === 'nv_require' &&
        node.arguments.length > 0
    ) {
        return {
            __staticFunction: true,
            returnValue: staticEvaluate(node.arguments[0], env),
            source: '',
            toString() { return this.source; }
        };
    }
    return staticEvaluate(node, env);
}

// mergeRegistryInit merges an object-literal initializer into a d_/e_/f_
// registry entry by entry: one dynamic value must not fail the whole registry
// extraction, mirroring the per-entry tolerance of member assignments.
// Non-object inits (e.g. an undefined placeholder before member assignments)
// are tolerated and leave the registry untouched.
function mergeRegistryInit(registry, node, code, env, xPool = null) {
    if (!node) return;
    if (node.type === 'ObjectExpression') {
        for (const property of node.properties) {
            if (property.type !== 'Property' || property.kind !== 'init') continue;
            try {
                const key = property.computed
                    ? String(staticEvaluate(property.key, env))
                    : String(property.key.name ?? property.key.value);
                if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
                registry[key] = attachXPool(evaluateRegistryNode(property.value, code, env), xPool);
            } catch (error) {
                console.warn('Skipping dynamic WXML registry entry:', error.message);
            }
        }
        return;
    }
    try {
        const value = evaluateRegistryNode(node, code, env);
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            for (const key of Object.keys(value)) {
                if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
                registry[key] = attachXPool(value[key], xPool);
            }
        }
    } catch (error) {
        console.warn('Skipping dynamic WXML registry initializer:', error.message);
    }
}

// WeChat 4.x bundles may compile each page as an immediately invoked module
// wrapper that returns a function holding its own local d_/e_/f_ and x tables.
// The x table is module-local, so renderer entries carry a non-enumerable
// reference to the pool that was active when the entry was assigned.
function attachXPool(value, xPool) {
    if (!Array.isArray(xPool) || !value || typeof value !== 'object' || Array.isArray(value)) return value;
    try {
        Object.defineProperty(value, '__seewxXPool', {value: xPool, enumerable: false, configurable: true});
    } catch (error) {
        // A frozen or exotic static value simply falls back to the shared pool.
    }
    return value;
}

// collectTopLevelFunctions registers every top-level function declaration of
// the full bundle (e.g. wxs modules compiled as `function np_0(){...}`). The
// nnm require-map may reference them by bare identifier, and in some compiler
// layouts the declarations sit BEFORE the nv_require bootstrap that doFrame
// slices away, so registration must happen against the unsliced source.
// Best-effort: unsupported header syntax degrades to an empty env.
function collectTopLevelFunctions(code) {
    const env = Object.create(null);
    try {
        const ast = parseScript(code);
        for (const statement of ast.body) {
            if (statement.type === 'FunctionDeclaration' && statement.id) {
                env[statement.id.name] = sourceFunction(statement, code, env);
            }
        }
    } catch (error) {
        // Header syntax beyond the registry walker's support.
    }
    return env;
}

function extractWxmlRegistries(code, initialEnv) {
    const ast = parseScript(code);
    const env = initialEnv ? Object.assign(Object.create(null), initialEnv) : Object.create(null);
    const registries = {
        d_: Object.create(null),
        e_: Object.create(null),
        f_: Object.create(null)
    };

    const registryNames = new Set(Object.keys(registries));
    const processedFunctions = new Set();

    // Registry setup emitted by WeChat is straight-line code in either the
    // top-level bundle or an immediately invoked module wrapper that returns
    // the function containing the local registry tables. Arbitrary named
    // helper functions and branches are never traversed, so decoys remain
    // ignored and no package code is executed.
    function xPoolOf(scopeEnv) {
        return Array.isArray(scopeEnv.x) ? scopeEnv.x : null;
    }

    function processFunctionBody(fn, parentEnv) {
        if (!fn || !fn.body || fn.body.type !== 'BlockStatement' || processedFunctions.has(fn)) return;
        processedFunctions.add(fn);
        const localEnv = Object.assign(Object.create(null), parentEnv);
        for (const param of fn.params || []) {
            if (param.type === 'Identifier') localEnv[param.name] = undefined;
        }
        processStatements(fn.body.body, localEnv, true);
    }

    function functionExpressionOf(node) {
        if (!node) return null;
        if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') return node;
        return null;
    }

    function maybeProcessIIFE(expression, scopeEnv) {
        if (!expression || expression.type !== 'CallExpression') return;
        const callee = expression.callee;
        let fn = functionExpressionOf(callee);
        if (!fn && callee && callee.type === 'MemberExpression' &&
            callee.object && callee.property && callee.property.type === 'Identifier' &&
            (callee.property.name === 'call' || callee.property.name === 'apply')) {
            fn = functionExpressionOf(callee.object);
        }
        if (fn) processFunctionBody(fn, scopeEnv);
    }

    function processStatements(statements, scopeEnv, tolerateUnknown = false) {
        for (const statement of statements) {
            if (statement.type === 'FunctionDeclaration') {
                if (statement.id && registryNames.has(statement.id.name)) {
                    if (tolerateUnknown) continue;
                    throw new Error(`WXML registry is shadowed: ${statement.id.name}`);
                }
                if (statement.id) {
                    // WeChat 4.x bundles declare wxs modules as bare top-level
                    // function declarations (function np_0(){...}) that the nnm
                    // require-map and the f_ registry reference by name. Register
                    // them so those identifier references resolve during static
                    // evaluation instead of failing the whole extraction.
                    scopeEnv[statement.id.name] = sourceFunction(statement, code, scopeEnv);
                }
                continue;
            }
            if (statement.type === 'EmptyStatement') continue;
            if (statement.type === 'BlockStatement') {
                // A bare `{...}` at statement position is the nnm require-map data
                // block when the IIFE invocation cut was unavailable; it carries no
                // registry assignments.
                continue;
            }
            if (statement.type === 'IfStatement') {
                // Registry setup emitted by the compiler is straight-line.
                // Conditional statements (such as the path dispatcher at the end
                // of the bundle) carry no registry data, and a dynamic test must
                // not fail the whole extraction.
                continue;
            }
            if (statement.type === 'ReturnStatement') {
                const returnedFunction = functionExpressionOf(statement.argument);
                if (returnedFunction) {
                    processFunctionBody(returnedFunction, scopeEnv);
                } else if (statement.argument) {
                    maybeProcessIIFE(statement.argument, scopeEnv);
                }
                continue;
            }
            if (statement.type === 'VariableDeclaration') {
                for (const declaration of statement.declarations) {
                    if (declaration.id.type !== 'Identifier' || !declaration.init) continue;
                    if (registryNames.has(declaration.id.name)) {
                        // Some compiler shapes initialize a registry with an object
                        // literal (`var d_ = {...}`); merge it in instead of treating
                        // the declaration as a shadow.
                        mergeRegistryInit(
                            registries[declaration.id.name],
                            declaration.init,
                            code,
                            scopeEnv,
                            declaration.id.name === 'e_' ? xPoolOf(scopeEnv) : null
                        );
                        continue;
                    }
                    try {
                        scopeEnv[declaration.id.name] = evaluateRegistryNode(declaration.init, code, scopeEnv);
                    } catch (error) {
                        // Dynamic runtime variables are intentionally ignored.
                    }
                    maybeProcessIIFE(declaration.init, scopeEnv);
                }
                continue;
            }
            if (statement.type !== 'ExpressionStatement') {
                if (tolerateUnknown) continue;
                throw new Error(`Unsupported WXML registry statement: ${statement.type}`);
            }
            if (statement.expression.type !== 'AssignmentExpression') {
                // Real 4.x bundles interleave non-assignment expression statements
                // (e.g. renderer bootstrap calls) with the registry assignments.
                // They carry no registry data and must not fail the extraction.
                maybeProcessIIFE(statement.expression, scopeEnv);
                continue;
            }
            const node = statement.expression;
            if (node.operator !== '=') {
                if (tolerateUnknown) continue;
                throw new Error(`Unsupported WXML registry assignment: ${node.operator}`);
            }
            if (node.left.type === 'Identifier') {
                if (registryNames.has(node.left.name)) {
                    mergeRegistryInit(
                        registries[node.left.name],
                        node.right,
                        code,
                        scopeEnv,
                        node.left.name === 'e_' ? xPoolOf(scopeEnv) : null
                    );
                } else {
                    try {
                        scopeEnv[node.left.name] = evaluateRegistryNode(node.right, code, scopeEnv);
                    } catch (error) {
                        // Dynamic assignment.
                    }
                }
                maybeProcessIIFE(node.right, scopeEnv);
                continue;
            }
            if (node.left.type === 'MemberExpression' && node.left.object.type === 'Identifier') {
                const registry = registries[node.left.object.name];
                if (!registry) {
                    maybeProcessIIFE(node.right, scopeEnv);
                    continue;
                }
                try {
                    const key = propertyName(node.left, scopeEnv);
                    let value = evaluateRegistryNode(node.right, code, scopeEnv);
                    if (registry === registries.e_) value = attachXPool(value, xPoolOf(scopeEnv));
                    registry[key] = value;
                } catch (error) {
                    console.warn('Skipping dynamic WXML registry entry:', error.message);
                }
            }
            maybeProcessIIFE(node.right, scopeEnv);
        }
    }

    processStatements(ast.body, env);
    return {env, registries};
}

function analyze(core, z, namePool, xPool, fakePool = {}, zMulName = "0") {
    function anaRecursion(core, fakePool = {}) {
        return analyze(core, z, namePool, xPool, fakePool, zMulName);
    }

    function push(name, elem) {
        namePool[name] = elem;
    }

    function pushSon(pname, son) {
        if (fakePool[pname]) fakePool[pname].son.push(son);
        else namePool[pname].son.push(son);
    }

    for (let ei = 0; ei < core.length; ei++) {
        let e = core[ei];
        switch (e.type) {
            case "ExpressionStatement": {
                let f = e.expression;
                if (f.callee) {
                    if (f.callee.type == "Identifier") {
                        switch (f.callee.name) {
                            case "_r":
                                namePool[f.arguments[0].name].v[f.arguments[1].value] = z[f.arguments[2].value];
                                break;
                            case "_rz":
                                namePool[f.arguments[1].name].v[f.arguments[2].value] = z.mul[zMulName][f.arguments[3].value];
                                break;
                            case "_":
                                pushSon(f.arguments[0].name, namePool[f.arguments[1].name]);
                                break;
                            case "_2": {
                                let item = f.arguments[6].value;//def:item
                                let index = f.arguments[7].value;//def:index
                                let data = z[f.arguments[0].value];
                                let key = escodegen.generate(f.arguments[8]).slice(1, -1);//f.arguments[8].value;//def:""
                                let obj = namePool[f.arguments[5].name];
                                let gen = namePool[f.arguments[1].name];
                                if (gen.tag == "gen") {
                                    let ret = gen.func.body.body.pop().argument.name;
                                    anaRecursion(gen.func.body.body, {[ret]: obj});
                                }
                                obj.v["wx:for"] = data;
                                if (index != "index") obj.v["wx:for-index"] = index;
                                if (item != "item") obj.v["wx:for-item"] = item;
                                if (key != "") obj.v["wx:key"] = key;
                            }
                                break;
                            case "_2z": {
                                let item = f.arguments[7].value;//def:item
                                let index = f.arguments[8].value;//def:index
                                let data = z.mul[zMulName][f.arguments[1].value];
                                let key = escodegen.generate(f.arguments[9]).slice(1, -1);//f.arguments[9].value;//def:""
                                let obj = namePool[f.arguments[6].name];
                                let gen = namePool[f.arguments[2].name];
                                if (gen.tag == "gen") {
                                    let ret = gen.func.body.body.pop().argument.name;
                                    anaRecursion(gen.func.body.body, {[ret]: obj});
                                }
                                obj.v["wx:for"] = data;
                                if (index != "index") obj.v["wx:for-index"] = index;
                                if (item != "item") obj.v["wx:for-item"] = item;
                                if (key != "") obj.v["wx:key"] = key;
                            }
                                break;
                            case "_ic":
                                pushSon(f.arguments[5].name, {
                                    tag: "include",
                                    son: [],
                                    v: {src: xPool[f.arguments[0].property.value]}
                                });
                                break;
                            case "_ai": {//template import
                                let to = Object.keys(fakePool)[0];
                                if (to) pushSon(to, {
                                    tag: "import",
                                    son: [],
                                    v: {src: xPool[f.arguments[1].property.value]}
                                });
                                else throw Error("Unexpected fake pool");
                            }
                                break;
                            case "_af":
                                //ignore _af
                                break;
                            default:
                                throw Error("Unknown expression callee name " + f.callee.name);
                        }
                    } else if (f.callee.type == "MemberExpression") {
                        if (f.callee.object.name == "cs" || f.callee.property.name == "pop") break;
                        throw Error("Unknown member expression");
                    } else throw Error("Unknown callee type " + f.callee.type);
                } else if (f.type == "AssignmentExpression" && f.operator == "=") {
                    //no special use
                } else throw Error("Unknown expression statement.");
                break;
            }
            case "VariableDeclaration":
                for (let dec of e.declarations) {
                    if (dec.init.type == "CallExpression") {
                        switch (dec.init.callee.name) {
                            case "_n":
                                push(dec.id.name, {tag: dec.init.arguments[0].value, son: [], v: {}});
                                break;
                            case "_v":
                                push(dec.id.name, {tag: "block", son: [], v: {}});
                                break;
                            case "_o":
                                push(dec.id.name, {
                                    tag: "__textNode__",
                                    textNode: true,
                                    content: z[dec.init.arguments[0].value]
                                });
                                break;
                            case "_oz":
                                push(dec.id.name, {
                                    tag: "__textNode__",
                                    textNode: true,
                                    content: z.mul[zMulName][dec.init.arguments[1].value]
                                });
                                break;
                            case "_m": {
                                if (dec.init.arguments[2].elements.length > 0)
                                    throw Error("Noticable generics content: " + dec.init.arguments[2].toString());
                                let mv = {};
                                let name = null, base = 0;
                                for (let x of dec.init.arguments[1].elements) {
                                    let v = x.value;
                                    if (!v && typeof v != "number") {
                                        if (x.type == "UnaryExpression" && x.operator == "-") v = -x.argument.value;
                                        else throw Error("Unknown type of object in _m attrs array: " + x.type);
                                    }
                                    if (name === null) {
                                        name = v;
                                    } else {
                                        if (base + v < 0) mv[name] = null; else {
                                            mv[name] = z[base + v];
                                            if (base == 0) base = v;
                                        }
                                        name = null;
                                    }
                                }
                                push(dec.id.name, {tag: dec.init.arguments[0].value, son: [], v: mv});
                            }
                                break;
                            case "_mz": {
                                if (dec.init.arguments[3].elements.length > 0)
                                    throw Error("Noticable generics content: " + dec.init.arguments[3].toString());
                                let mv = {};
                                let name = null, base = 0;
                                for (let x of dec.init.arguments[2].elements) {
                                    let v = x.value;
                                    if (!v && typeof v != "number") {
                                        if (x.type == "UnaryExpression" && x.operator == "-") v = -x.argument.value;
                                        else throw Error("Unknown type of object in _mz attrs array: " + x.type);
                                    }
                                    if (name === null) {
                                        name = v;
                                    } else {
                                        if (base + v < 0) mv[name] = null; else {
                                            mv[name] = z.mul[zMulName][base + v];
                                            if (base == 0) base = v;
                                        }
                                        name = null;
                                    }
                                }
                                push(dec.id.name, {tag: dec.init.arguments[1].value, son: [], v: mv});
                            }
                                break;
                            case "_gd"://template use/is
                            {
                                let is = namePool[dec.init.arguments[1].name].content;
                                let data = null, obj = null;
                                ei++;
                                for (let e of core[ei].consequent.body) {
                                    if (e.type == "VariableDeclaration") {
                                        for (let f of e.declarations) {
                                            if (f.init.type == "LogicalExpression" && f.init.left.type == "CallExpression") {
                                                if (f.init.left.callee.name == "_1") data = z[f.init.left.arguments[0].value];
                                                else if (f.init.left.callee.name == "_1z") data = z.mul[zMulName][f.init.left.arguments[1].value];
                                            }
                                        }
                                    } else if (e.type == "ExpressionStatement") {
                                        let f = e.expression;
                                        if (f.type == "AssignmentExpression" && f.operator == "=" && f.left.property && f.left.property.name == "wxXCkey") {
                                            obj = f.left.object.name;
                                        }
                                    }
                                }
                                namePool[obj].tag = "template";
                                Object.assign(namePool[obj].v, {is: is, data: data});
                            }
                                break;
                            default: {
                                let funName = dec.init.callee.name;
                                if (funName.startsWith("gz$gwx")) {
                                    zMulName = funName.slice(6);
                                } else throw Error("Unknown init callee " + funName);
                            }
                        }
                    } else if (dec.init.type == "FunctionExpression") {
                        push(dec.id.name, {tag: "gen", func: dec.init});
                    } else if (dec.init.type == "MemberExpression") {
                        if (dec.init.object.type == "MemberExpression" && dec.init.object.object.name == "e_" && dec.init.object.property.type == "MemberExpression" && dec.init.object.property.object.name == "x") {
                            if (dec.init.property.name == "j") {//include
                                //do nothing
                            } else if (dec.init.property.name == "i") {//import
                                //do nothing
                            } else throw Error("Unknown member expression declaration.");
                        } else throw Error("Unknown member expression declaration.");
                    } else throw Error("Unknown declaration init type " + dec.init.type);
                }
                break;
            case "IfStatement":
                if (e.test.callee.name.startsWith("_o")) {
                    function parse_OFun(e) {
                        if (e.test.callee.name == "_o") return z[e.test.arguments[0].value];
                        else if (e.test.callee.name == "_oz") return z.mul[zMulName][e.test.arguments[1].value];
                        else throw Error("Unknown if statement test callee name:" + e.test.callee.name);
                    }

                    let vname = e.consequent.body[0].expression.left.object.name;
                    let nif = {tag: "block", v: {"wx:if": parse_OFun(e)}, son: []};
                    anaRecursion(e.consequent.body, {[vname]: nif});
                    pushSon(vname, nif);
                    if (e.alternate) {
                        while (e.alternate && e.alternate.type == "IfStatement") {
                            e = e.alternate;
                            nif = {tag: "block", v: {"wx:elif": parse_OFun(e)}, son: []};
                            anaRecursion(e.consequent.body, {[vname]: nif});
                            pushSon(vname, nif);
                        }
                        if (e.alternate && e.alternate.type == "BlockStatement") {
                            e = e.alternate;
                            nif = {tag: "block", v: {"wx:else": null}, son: []};
                            anaRecursion(e.body, {[vname]: nif});
                            pushSon(vname, nif);
                        }
                    }
                } else throw Error("Unknown if statement.");
                break;
            default:
                throw Error("Unknown type " + e.type);
        }
    }
}

const UNRESOLVED_TEXT_COMMENT = '<!-- seewx-recovery: unresolved text omitted -->';
const UNRESOLVED_ATTRIBUTES_COMMENT = '<!-- seewx-recovery: unresolved attributes omitted -->';

function createWxmlRecoveryContext() {
    return {
        unresolvedTextCount: 0,
        unresolvedAttributeCount: 0,
        unresolvedAttributes: Object.create(null),
        unresolvedEventAttributeCount: 0
    };
}

function isUnavailableValue(value) {
    return typeof value === 'undefined' || value === null || isUnresolvedValue(value);
}

function isEventAttribute(name) {
    return /^(?:(?:capture-)?(?:bind|catch)|mut-bind)(?::?[A-Za-z][\w-]*)$/i.test(name);
}

function recordUnresolvedText(context) {
    context.unresolvedTextCount += 1;
}

function recordUnresolvedAttribute(context, name) {
    context.unresolvedAttributeCount += 1;
    context.unresolvedAttributes[name] = (context.unresolvedAttributes[name] || 0) + 1;
    if (isEventAttribute(name)) context.unresolvedEventAttributeCount += 1;
}

function flushWxmlRecoveryDiagnostics(context, outputPath) {
    const unresolvedCount = context.unresolvedTextCount + context.unresolvedAttributeCount;
    if (unresolvedCount > 0) {
        diagnostics.partial(
            'fallback.wxml.unresolved_fragments',
            `该文件有 ${unresolvedCount} 处运行时值无法安全静态还原（文本 ${context.unresolvedTextCount}，属性 ${context.unresolvedAttributeCount}）；已省略可见占位并用不渲染的注释标记，原始运行时代码仍保留。`,
            outputPath,
            {
                count: unresolvedCount,
                textCount: context.unresolvedTextCount,
                attributeCount: context.unresolvedAttributeCount,
                eventAttributeCount: context.unresolvedEventAttributeCount,
                attributes: {...context.unresolvedAttributes},
                marker: 'seewx-recovery',
                runtimeSourcePreserved: true
            }
        );
    }
}

function wxmlify(str, isText) {
    if (isText) return String(str);//may have some bugs in some specific case(undocumented by tx)
    else return String(str).replace(/"/g, '\\"');
}

function elemToString(elem, dep, moreInfo = false, recoveryContext = createWxmlRecoveryContext()) {
    const longerList = [];//put tag name which can't be <x /> style.
    const indent = ' '.repeat(4);

    function isTextTag(elem) {
        return elem.tag == "__textNode__" && elem.textNode;
    }

    function elemRecursion(elem, dep) {
        return elemToString(elem, dep, moreInfo, recoveryContext);
    }

    function trimMerge(rets) {
        let needTrimLeft = false, ans = "";
        for (let ret of rets) {
            if (ret.textNode == 1) {
                if (!needTrimLeft) {
                    needTrimLeft = true;
                    ans = ans.trimRight();
                }
            } else if (needTrimLeft) {
                needTrimLeft = false;
                ret = ret.trimLeft();
            }
            ans += ret;
        }
        return ans;
    }

    if (isTextTag(elem)) {
        if (isUnavailableValue(elem.content)) {
            recordUnresolvedText(recoveryContext);
            // A recovery comment is not a text node. Treating it as one would
            // activate trimMerge's whitespace folding and remove known spaces
            // immediately before or after an unresolved fragment.
            return UNRESOLVED_TEXT_COMMENT;
        }
        //In comment, you can use typify text node, which beautify its code, but may destroy ui.
        //So, we use a "hack" way to solve this problem by letting typify program stop when face textNode
        let str = new String(wxmlify(elem.content, true));
        str.textNode = 1;
        return wxmlify(str, true);//indent.repeat(dep)+wxmlify(elem.content.trim(),true)+"\n";
    }
    if (elem.tag == "block" && !moreInfo) {
        if (elem.son.length == 1 && !isTextTag(elem.son[0])) {
            let ok = true, s = elem.son[0];
            for (let x in elem.v) if (x in s.v) {
                ok = false;
                break;
            }
            if (ok && !(("wx:for" in s.v || "wx:if" in s.v) && ("wx:if" in elem.v || "wx:else" in elem.v || "wx:elif" in elem.v))) {//if for and if in one tag, the default result is an if in for. And we should block if nested in elif/else been combined.
                Object.assign(s.v, elem.v);
                return elemRecursion(s, dep);
            }
        } else if (Object.keys(elem.v).length == 0) {
            let ret = [];
            for (let s of elem.son) ret.push(elemRecursion(s, dep));
            return trimMerge(ret);
        }
    }
    const unresolvedAttributes = [];
    let ret = indent.repeat(dep) + "<" + elem.tag;
    for (let v in elem.v) {
        const value = elem.v[v];
        // A null attribute is the compiler's representation for a genuine
        // boolean WXML attribute. Undefined values and explicit unresolved
        // opcode markers, however, must not be presented as recovered source.
        if (typeof value === 'undefined' || isUnresolvedValue(value)) {
            unresolvedAttributes.push(v);
            recordUnresolvedAttribute(recoveryContext, v);
            continue;
        }
        // Dynamic event handlers such as bindtap="{{ handlerName }}" are valid
        // WXML and are preserved without lowering recovery quality.
        ret += " " + v + (value !== null ? "=\"" + wxmlify(value) + "\"" : "");
    }
    if (unresolvedAttributes.length > 0) {
        ret = indent.repeat(dep) + UNRESOLVED_ATTRIBUTES_COMMENT + "\n" + ret;
    }
    if (elem.son.length == 0) {
        if (longerList.includes(elem.tag)) return ret + " />\n";
        else return ret + "></" + elem.tag + ">\n";
    }
    ret += ">\n";
    let rets = [ret];
    for (let s of elem.son) rets.push(elemRecursion(s, dep + 1));
    rets.push(indent.repeat(dep) + "</" + elem.tag + ">\n");
    return trimMerge(rets);
}

function doWxml(state, outputPath, code, z, xPool, rDs, wxsList, moreInfo, diagnosticPath = outputPath) {
    const recoveryContext = createWxmlRecoveryContext();
    let rname = code.slice(code.lastIndexOf("return") + 6).replace(/[\;\}]/g, "").trim();
    code = code.slice(code.indexOf("\n"), code.lastIndexOf("return")).trim();
    let r = {son: []};
    analyze(esprima.parseScript(code).body, z, {[rname]: r}, xPool, {[rname]: r});
    let ans = [];
    for (let elem of r.son) ans.push(elemToString(elem, 0, moreInfo, recoveryContext));
    let result = [ans.join("")];
    for (let v in rDs) {
        state[0] = v;
        let oriCode = rDs[v].toString();
        let rname = oriCode.slice(oriCode.lastIndexOf("return") + 6).replace(/[\;\}]/g, "").trim();
        let tryPtr = oriCode.indexOf("\ntry{");
        let zPtr = oriCode.indexOf("var z=gz$gwx");
        let code = oriCode.slice(tryPtr + 5, oriCode.lastIndexOf("\n}catch(")).trim();
        if (zPtr != -1 && tryPtr > zPtr) {
            let attach = oriCode.slice(zPtr);
            attach = attach.slice(0, attach.indexOf("()")) + "()\n";
            code = attach + code;
        }
        let r = {tag: "template", v: {name: v}, son: []};
        analyze(esprima.parseScript(code).body, z, {[rname]: r}, xPool, {[rname]: r});
        result.unshift(elemToString(r, 0, moreInfo, recoveryContext));
    }
    if (wxsList[outputPath]) result.push(wxsList[outputPath]);
    wu.save(outputPath, result.join(""));
    flushWxmlRecoveryDiagnostics(recoveryContext, diagnosticPath);
}

function tryWxml(root, outputPath, code, z, xPool, rDs, ...args) {
    console.log("Decompile " + outputPath + "...");
    let state = [null];
    const relativeOutput = path.relative(path.resolve(root), outputPath).split(path.sep).join('/');
    try {
        doWxml(state, outputPath, code, z, xPool, rDs, ...args, relativeOutput);
        console.log("Decompile success!");
    } catch (e) {
        console.log("error on " + outputPath + "(" + (state[0] === null ? "Main" : "Template-" + state[0]) + ")\nerr: ", e);
        diagnostics.partial('fallback.wxml.render_failed', `WXML render failed; static renderer source was preserved: ${e.message}`, relativeOutput);
        const debugOutput = resolveContained(
            root,
            relativeOutput + (state[0] === null ? '.ori.js' : '.template.ori.js'),
            'fallback.wxml.debug_output_unsafe',
            outputPath
        );
        if (!debugOutput) return;
        const debugContent = state[0] === null
            ? code
            : (rDs[state[0]] && typeof rDs[state[0]].toString === 'function' ? rDs[state[0]].toString() : code);
        wu.save(debugOutput, debugContent);
    }
}

function doWxs(code, name) {
    name = name || '';
    name = name.substring(0, name.lastIndexOf('/') + 1);
    const before = 'nv_module={nv_exports:{}};';
    const prefix = 'p_' + name;
    const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return wxsBeautify(code.slice(code.indexOf(before) + before.length, code.lastIndexOf('return nv_module.nv_exports;}')).replace(new RegExp(escapedPrefix, 'g'), '').replace(/nv\_/g, '').replace(/(require\(.*?\))\(\)/g,'$1'));
}

// stripLeadingBraceStatement best-effort removes a leading `{...}` data block
// (the nnm require-map literal) that would otherwise fail the script parse at
// statement position. Returns the input unchanged on any uncertainty so the
// caller falls back to the existing failure diagnostics.
function skipStringLike(code, start) {
    const quote = code[start];
    if (quote !== '`') {
        let i = start + 1;
        while (i < code.length) {
            if (code[i] === '\\') {
                i += 2;
                continue;
            }
            if (code[i] === quote) return i + 1;
            i += 1;
        }
        return i;
    }
    let i = start + 1;
    while (i < code.length) {
        const ch = code[i];
        if (ch === '\\') {
            i += 2;
            continue;
        }
        if (ch === '`') return i + 1;
        if (ch === '$' && code[i + 1] === '{') {
            i += 2;
            const exprStart = i;
            let depth = 1;
            let exprExpectValue = true;
            let exprExpectProperty = false;
            let exprBlockExpected = false;
            let exprExpectDeclarator = false;
            let exprLastIdentifier = '';
            let exprLastWasProperty = false;
            let exprInDeclaration = false;
            let exprDeclarationPhase = 'bind';
            let exprDeclParenBase = 0;
            let exprDeclBraceBase = 0;
            let exprDeclBracketBase = 0;
            let exprBracketDepth = 0;
            let exprPatternDepth = 0;
            let exprPatternDefaultActive = false;
            let exprPatternDefaultDepth = 0;
            let exprPatternDefaultDeclDepth = 0;
            let exprPatternDefaultParenDepth = 0;
            let exprFunctionHeader = false;
            let exprFunctionAsync = false;
            let exprFunctionGenerator = false;
            let exprLastMethodPrefix = false;
            let exprLastMethodAsync = false;
            let exprLastMethodGenerator = false;
            let exprModifierPending = null;
            let exprFunctionExpression = false;
            let exprStatementPosition = false;
            let exprNewlinePending = false;
            let exprPreviousCanEndStatement = false;
            const exprClassPendingStack = [];
            let exprTernaryDepth = 0;
            const exprComputedMethodStack = [];
            const exprComputedKeyStack = [];
            const exprBraceParenDepths = [];
            const exprBraceBracketDepths = [];
            const exprTernaryStack = [];
            let exprPendingScope = null;
            const exprFunctionContexts = [];
            let exprContextSeq = 0;
            const exprCurrentFunctionContext = () => exprFunctionContexts.length > 0
                ? exprFunctionContexts[exprFunctionContexts.length - 1]
                : {async: false, generator: false};
            const exprDeclaredSets = [new Set()];
            const exprScopeBraceDepths = [];
            const exprIsDeclared = name => exprDeclaredSets.some(set => set.has(name));
            const exprAddDeclared = name => {
                const current = exprDeclaredSets[exprDeclaredSets.length - 1];
                if (current) current.add(name);
            };
            const exprDeclPatternStack = [];
            const exprBraceStack = [];
            const exprParenStack = [];
            const exprSkipSpace = position => {
                let pos = position;
                while (pos < code.length && /\s/.test(code[pos])) pos += 1;
                return pos;
            };
            const exprSkipTrivia = position => {
                let pos = position;
                while (pos < code.length) {
                    if (/\s/.test(code[pos])) {
                        pos += 1;
                    } else if (code[pos] === '/' && code[pos + 1] === '/') {
                        pos += 2;
                        while (pos < code.length && !/[\n\r\u2028\u2029]/.test(code[pos])) pos += 1;
                    } else if (code[pos] === '/' && code[pos + 1] === '*') {
                        pos += 2;
                        while (pos < code.length && !(code[pos] === '*' && code[pos + 1] === '/')) pos += 1;
                        pos += 2;
                    } else {
                        break;
                    }
                }
                return pos;
            };
            const findLineCommentStart = (text, targetOffset = 0) => {
                let index = 0;
                const regexPrefixKeywords = new Set([
                    'return', 'case', 'throw', 'typeof', 'void', 'delete', 'new', 'in', 'of',
                    'instanceof', 'else', 'do', 'try', 'finally', 'yield', 'await',
                ]);
                const controlKeywords = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);
                const skipQuoted = quote => {
                    index += 1;
                    while (index < text.length) {
                        if (text[index] === '\\') {
                            index += 2;
                        } else if (text[index] === quote) {
                            index += 1;
                            return;
                        } else {
                            index += 1;
                        }
                    }
                };
                const skipRegex = () => {
                    const start = index;
                    index += 1;
                    let inClass = false;
                    while (index < text.length) {
                        const ch = text[index];
                        if (ch === '\\') {
                            index += 2;
                        } else if (ch === '\n' || ch === '\r') {
                            index = start;
                            return false;
                        } else if (ch === '[') {
                            inClass = true;
                            index += 1;
                        } else if (ch === ']') {
                            inClass = false;
                            index += 1;
                        } else if (ch === '/' && !inClass) {
                            index += 1;
                            while (index < text.length && /[A-Za-z]/.test(text[index])) index += 1;
                            return true;
                        } else {
                            index += 1;
                        }
                    }
                    index = start;
                    return false;
                };
                const scanTemplate = () => {
                    index += 1;
                    while (index < text.length) {
                        const ch = text[index];
                        if (ch === '\\') {
                            index += 2;
                        } else if (ch === '`') {
                            index += 1;
                            return -1;
                        } else if (ch === '$' && text[index + 1] === '{') {
                            index += 2;
                            const commentIndex = scanCode(true);
                            if (commentIndex >= 0) return commentIndex;
                        } else {
                            index += 1;
                        }
                    }
                    return -1;
                };
                const scanCode = stopAtBrace => {
                    let braceDepth = stopAtBrace ? 1 : 0;
                    let lastWasValue = false;
                    let lastKeyword = '';
                    let lastWasDot = false;
                    let lastClosedParen = false;
                    let lastWasBlockClose = false;
                    const classHeaders = [];
                    let bracketDepth = 0;
                    const parenControlStack = [];
                    const braceBlockStack = [];
                    const classHeaderMatches = entry => Boolean(entry &&
                        entry.parenDepth === parenControlStack.length &&
                        entry.bracketDepth === bracketDepth &&
                        entry.braceDepth === braceBlockStack.length);
                    while (index < text.length) {
                        const ch = text[index];
                        if (/\s/.test(ch)) {
                            index += 1;
                            continue;
                        }
                        if (ch === '"' || ch === "'" || ch === '`') {
                            if (ch === '`') {
                                const commentIndex = scanTemplate();
                                if (commentIndex >= 0) return commentIndex;
                            } else {
                                skipQuoted(ch);
                            }
                            lastWasValue = true;
                            lastKeyword = '';
                            lastWasDot = false;
                            lastClosedParen = false;
                            lastWasBlockClose = false;
                            continue;
                        }
                        if (ch === '/' && text[index + 1] === '*') {
                            const end = text.indexOf('*/', index + 2);
                            if (end < 0) {
                                index = text.length;
                                return -1;
                            }
                            index = end + 2;
                            continue;
                        }
                        if (ch === '/' && text[index + 1] === '/') {
                            if (index >= targetOffset) return index;
                            while (index < text.length && !/[\n\r\u2028\u2029]/.test(text[index])) {
                                index += 1;
                            }
                            lastWasValue = false;
                            lastKeyword = '';
                            lastWasDot = false;
                            lastWasBlockClose = false;
                            continue;
                        }
                        if (ch === '/' && (!lastWasValue || regexPrefixKeywords.has(lastKeyword))) {
                            if (skipRegex()) {
                                lastWasValue = true;
                                lastKeyword = '';
                                lastWasDot = false;
                                lastClosedParen = false;
                                lastWasBlockClose = false;
                                continue;
                            }
                        }
                        if (/[A-Za-z_$]/.test(ch)) {
                            const wordStart = index;
                            index += 1;
                            while (index < text.length && /[A-Za-z0-9_$]/.test(text[index])) index += 1;
                            const word = text.slice(wordStart, index);
                            if (!lastWasDot) {
                                if (word === 'class') {
                                    classHeaders.push({
                                        parenDepth: parenControlStack.length,
                                        bracketDepth,
                                        braceDepth: braceBlockStack.length,
                                        stage: 1,
                                    });
                                } else if (classHeaders.length > 0) {
                                    classHeaders[classHeaders.length - 1].stage = 2;
                                }
                            }
                            lastKeyword = lastWasDot ? '' : word;
                            lastWasValue = lastWasDot || !regexPrefixKeywords.has(word);
                            lastWasDot = false;
                            lastClosedParen = false;
                            lastWasBlockClose = false;
                            continue;
                        }
                        if (/[0-9]/.test(ch)) {
                            index += 1;
                            while (index < text.length && /[A-Za-z0-9_.]/.test(text[index])) index += 1;
                            lastWasValue = true;
                            lastKeyword = '';
                            lastWasDot = false;
                            lastClosedParen = false;
                            lastWasBlockClose = false;
                            continue;
                        }
                        if (ch === '(') {
                            if (classHeaders.length > 0) {
                                const top = classHeaders[classHeaders.length - 1];
                                if (top.stage === 1 && classHeaderMatches(top)) classHeaders.pop();
                            }
                            parenControlStack.push(controlKeywords.has(lastKeyword));
                            index += 1;
                            lastWasValue = false;
                            lastKeyword = '';
                            lastWasDot = false;
                            lastClosedParen = false;
                            lastWasBlockClose = false;
                            continue;
                        }
                        if (ch === ')') {
                            const wasControl = parenControlStack.pop() || false;
                            index += 1;
                            lastWasValue = !wasControl;
                            lastKeyword = '';
                            lastWasDot = false;
                            lastClosedParen = true;
                            lastWasBlockClose = false;
                            continue;
                        }
                        if (ch === '[') {
                            bracketDepth += 1;
                            index += 1;
                            lastWasValue = false;
                            lastKeyword = '';
                            lastWasDot = false;
                            lastClosedParen = false;
                            lastWasBlockClose = false;
                            continue;
                        }
                        if (ch === ']') {
                            if (bracketDepth > 0) bracketDepth -= 1;
                            index += 1;
                            lastWasValue = true;
                            lastKeyword = '';
                            lastWasDot = false;
                            lastClosedParen = false;
                            lastWasBlockClose = false;
                            continue;
                        }
                        if (ch === '{') {
                            let classBody = false;
                            if (classHeaders.length > 0 &&
                                classHeaderMatches(classHeaders[classHeaders.length - 1])) {
                                classBody = true;
                                classHeaders.pop();
                            }
                            const isBlock = classBody || lastClosedParen || (!lastWasValue && (
                                lastWasBlockClose ||
                                lastKeyword === 'else' || lastKeyword === 'do' ||
                                lastKeyword === 'try' || lastKeyword === 'finally' ||
                                lastKeyword === 'static' || lastKeyword === '=>'
                            ));
                            if (stopAtBrace) braceDepth += 1;
                            braceBlockStack.push(isBlock);
                            index += 1;
                            lastWasValue = false;
                            lastKeyword = '';
                            lastWasDot = false;
                            lastClosedParen = false;
                            lastWasBlockClose = false;
                            continue;
                        }
                        if (ch === '}') {
                            const wasBlock = braceBlockStack.pop() || false;
                            if (stopAtBrace) braceDepth -= 1;
                            index += 1;
                            if (stopAtBrace && braceDepth === 0) return -1;
                            lastWasValue = !wasBlock;
                            lastKeyword = '';
                            lastWasDot = false;
                            lastClosedParen = false;
                            lastWasBlockClose = wasBlock;
                            continue;
                        }
                        if (ch === '=' && text[index + 1] === '>') {
                            index += 2;
                            lastWasValue = false;
                            lastKeyword = '=>';
                            lastWasDot = false;
                            lastClosedParen = false;
                            lastWasBlockClose = false;
                            continue;
                        }
                        if ((ch === '+' && text[index + 1] === '+') ||
                            (ch === '-' && text[index + 1] === '-')) {
                            index += 2;
                            lastWasValue = true;
                            lastKeyword = '';
                            lastWasDot = false;
                            lastClosedParen = false;
                            lastWasBlockClose = false;
                            continue;
                        }
                        if (ch === '.') {
                            index += 1;
                            lastWasDot = true;
                            lastWasValue = false;
                            lastKeyword = '';
                            lastClosedParen = false;
                            lastWasBlockClose = false;
                            continue;
                        }
                        if (ch === '/') {
                            index += 1;
                            lastWasValue = false;
                            lastKeyword = '';
                            lastWasDot = false;
                            lastClosedParen = false;
                            lastWasBlockClose = false;
                            continue;
                        }
                        if (classHeaders.length > 0) {
                            const top = classHeaders[classHeaders.length - 1];
                            if (top.stage === 1 && classHeaderMatches(top)) classHeaders.pop();
                        }
                        index += 1;
                        lastWasValue = false;
                        lastKeyword = '';
                        lastWasDot = false;
                        lastClosedParen = false;
                        lastWasBlockClose = false;
                    }
                    return -1;
                };
                return scanCode(false);
            };
            const exprSkipTriviaBackward = position => {
                let pos = position;
                let crossedLineBreak = false;
                while (pos > 0) {
                    const ch = code[pos - 1];
                    if (/\s/.test(ch)) {
                        if (/[\n\r\u2028\u2029]/.test(ch)) crossedLineBreak = true;
                        pos -= 1;
                    } else if (pos >= 2 && code[pos - 2] === '*' && code[pos - 1] === '/') {
                        const open = code.lastIndexOf('/*', pos - 3);
                        if (open < 0) break;
                        pos = open;
                    } else if (crossedLineBreak) {
                        let lineStart = pos;
                        while (lineStart > 0 && !/[\n\r\u2028\u2029]/.test(code[lineStart - 1])) lineStart -= 1;
                        const commentIndex = findLineCommentStart(
                            code.slice(exprStart, pos), lineStart - exprStart);
                        if (commentIndex < 0) break;
                        pos = exprStart + commentIndex;
                    } else {
                        break;
                    }
                }
                return pos;
            };
            const exprIsPlainMethodKeyStart = position => {
                const stackIndex = exprBraceStack.length - 1;
                const kind = stackIndex >= 0 ? exprBraceStack[stackIndex] : null;
                if (kind !== 'object' && kind !== 'classExpression' && kind !== 'classDeclaration') {
                    return false;
                }
                if (exprBraceParenDepths[stackIndex] !== exprParenStack.length ||
                    exprBraceBracketDepths[stackIndex] !== exprBracketDepth) {
                    return false;
                }
                const previous = exprSkipTriviaBackward(position);
                const previousChar = previous > 0 ? code[previous - 1] : '';
                if (previousChar === '{' || previousChar === ',' ||
                    previousChar === ';' || previousChar === '}' ||
                    previousChar === '#') {
                    return true;
                }
                if (kind === 'classExpression' || kind === 'classDeclaration') {
                    if (isIdentifierPartAt(code, previous - 1)) {
                        let wordStart = previous - 1;
                        while (wordStart > 0 && isIdentifierPartAt(code, wordStart - 1)) wordStart -= 1;
                        const previousWord = code.slice(wordStart, previous);
                        if (previousWord === 'static') return true;
                    }
                    if (/[\r\n\u2028\u2029]/.test(code.slice(previous, position))) {
                        if (isIdentifierPartAt(code, previous - 1) ||
                            (previousChar >= '0' && previousChar <= '9') ||
                            previousChar === ')' || previousChar === ']' || previousChar === '}' ||
                            previousChar === '"' || previousChar === "'" || previousChar === '`') {
                            return true;
                        }
                        if ((previousChar === '+' || previousChar === '-') &&
                            previous >= 2 && code[previous - 2] === previousChar) {
                            return true;
                        }
                        if (previousChar === '/' && exprLineEndsWithRegexLiteral(previous)) {
                            return true;
                        }
                    }
                }
                return false;
            };
            const exprLineEndsWithRegexLiteral = endPosition => {
                let lineStart = endPosition;
                while (lineStart > 0 && !/[\n\r\u2028\u2029]/.test(code[lineStart - 1])) lineStart -= 1;
                const closeIndex = endPosition - 1;
                for (let cursor = closeIndex - 1; cursor >= lineStart; cursor -= 1) {
                    if (code[cursor] !== '/') continue;
                    let slashCount = 0;
                    for (let prev = cursor - 1; prev >= lineStart && code[prev] === '\\'; prev -= 1) {
                        slashCount += 1;
                    }
                    if (slashCount % 2 === 1) continue;
                    let context = cursor - 1;
                    while (context >= lineStart && /\s/.test(code[context])) context -= 1;
                    if (context < lineStart) return true;
                    const previousContext = code[context];
                    if ('=(:,[!&|?{;+-*%~^<>'.includes(previousContext)) {
                        return true;
                    }
                    if (isIdentifierPartAt(code, context)) {
                        let wordStart = context;
                        while (wordStart > lineStart && isIdentifierPartAt(code, wordStart - 1)) {
                            wordStart -= 1;
                        }
                        const previousWord = code.slice(wordStart, context + 1);
                        if (['return', 'case', 'throw', 'typeof', 'void', 'delete', 'new',
                            'in', 'of', 'instanceof', 'await', 'yield', 'else', 'do']
                            .includes(previousWord)) {
                            return true;
                        }
                    }
                }
                return false;
            };
            const exprPopConciseContextsAtLineBreak = () => {
                while (exprFunctionContexts.length > 0) {
                    const top = exprFunctionContexts[exprFunctionContexts.length - 1];
                    if (top.kind !== 'concise' ||
                        top.parenDepth !== exprParenStack.length ||
                        top.braceDepth !== exprBraceStack.length ||
                        top.bracketDepth !== exprBracketDepth ||
                        top.ternaryDepth !== exprTernaryDepth) {
                        break;
                    }
                    exprFunctionContexts.pop();
                }
            };
            while (i < code.length && depth > 0) {
                const exprChar = code[i];
                const exprNext = code[i + 1];
                if (/\s/.test(exprChar)) {
                    if (exprChar === '\n' || exprChar === '\r' ||
                        exprChar === '\u2028' || exprChar === '\u2029') exprNewlinePending = true;
                    i += 1;
                    continue;
                }
                if (exprChar === '/' && exprNext === '/') {
                    while (i < code.length && !/[\n\r\u2028\u2029]/.test(code[i])) i += 1;
                    continue;
                }
                if (exprChar === '/' && exprNext === '*') {
                    const commentStart = i;
                    i += 2;
                    while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
                    i += 2;
                    if (/[\r\n\u2028\u2029]/.test(code.slice(commentStart, i))) exprNewlinePending = true;
                    continue;
                }
                const exprLineBreakBeforeToken = exprNewlinePending;
                exprNewlinePending = false;
                if (exprModifierPending) {
                    const pending = exprModifierPending;
                    const between = code.slice(pending.end, i);
                    if (/[\r\n\u2028\u2029]/.test(between) && !pending.generator && !pending.static) {
                        exprModifierPending = null;
                    } else if (!(isIdentifierStartAt(code, i) || exprChar === '[' || exprChar === '#' ||
                        exprChar === '"' || exprChar === "'" || exprChar === '`' ||
                        (exprChar >= '0' && exprChar <= '9') ||
                        (exprChar === '.' && exprNext >= '0' && exprNext <= '9') ||
                        (exprChar === '*' && (pending.async || pending.static)))) {
                        exprModifierPending = null;
                    }
                }
                let isTernaryColon = false;
                if (exprChar === ':' && exprTernaryStack.length > 0) {
                    const marker = exprTernaryStack[exprTernaryStack.length - 1];
                    if (marker.braceDepth === exprBraceStack.length &&
                        marker.parenDepth === exprParenStack.length &&
                        marker.bracketDepth === exprBracketDepth) {
                        isTernaryColon = true;
                    }
                }
                if ((exprChar === ',' || exprChar === ';' || exprChar === ')' ||
                    exprChar === ']' || exprChar === '}' || (exprChar === ':' && isTernaryColon)) &&
                    exprFunctionContexts.length > 0) {
                    while (exprFunctionContexts.length > 0) {
                        const topContext = exprFunctionContexts[exprFunctionContexts.length - 1];
                        if (topContext.kind !== 'concise' ||
                            topContext.parenDepth !== exprParenStack.length ||
                            topContext.braceDepth !== exprBraceStack.length ||
                            topContext.bracketDepth !== exprBracketDepth ||
                            (exprChar === ':' && topContext.ternaryDepth !== exprTernaryDepth)) {
                            break;
                        }
                        exprFunctionContexts.pop();
                    }
                }
                const exprPropertyExpected = exprExpectProperty;
                const exprBlockExpectedHere = exprBlockExpected;
                exprExpectProperty = false;
                exprBlockExpected = false;
                if (exprChar === '"' || exprChar === "'" || exprChar === '`') {
                    const stringStart = i;
                    i = skipStringLike(code, i);
                    const followsParen = code[exprSkipTrivia(i)] === '(';
                    if (exprModifierPending) {
                        const prefix = exprModifierPending;
                        exprModifierPending = null;
                        exprLastMethodPrefix = Boolean(followsParen && prefix.methodKeyPosition &&
                            (prefix.async || prefix.generator || prefix.accessor || prefix.static));
                        exprLastMethodAsync = Boolean(followsParen && prefix.async);
                        exprLastMethodGenerator = Boolean(followsParen && prefix.generator);
                    } else if (followsParen && exprIsPlainMethodKeyStart(stringStart)) {
                        exprLastMethodPrefix = true;
                        exprLastMethodAsync = false;
                        exprLastMethodGenerator = false;
                    } else {
                        exprLastMethodPrefix = false;
                        exprLastMethodAsync = false;
                        exprLastMethodGenerator = false;
                    }
                    exprExpectValue = false;
                    exprStatementPosition = false;
                    exprPreviousCanEndStatement = true;
                    exprLastIdentifier = '';
                    exprExpectDeclarator = false;
                    continue;
                }
                if (exprChar === '/') {
                    exprLastMethodPrefix = false;
                    exprLastMethodAsync = false;
                    exprLastMethodGenerator = false;
                    if (exprExpectValue) {
                        const regexEnd = findRegexLiteralEnd(code, i);
                        if (regexEnd >= 0) {
                            i = regexEnd;
                            exprExpectValue = false;
                            exprStatementPosition = false;
                            exprPreviousCanEndStatement = true;
                            exprLastIdentifier = '';
                            exprExpectDeclarator = false;
                            continue;
                        }
                    }
                    i += 1;
                    exprExpectValue = true;
                    exprStatementPosition = false;
                    exprPreviousCanEndStatement = false;
                    exprLastIdentifier = '';
                    exprExpectDeclarator = false;
                    continue;
                }
                if (isIdentifierStartAt(code, i)) {
                    let width = identifierCodePointAt(code, i);
                    const startIndex = i;
                    let end = i + width;
                    while (end < code.length && isIdentifierPartAt(code, end)) {
                        width = identifierCodePointAt(code, end);
                        end += width;
                    }
                    const word = code.slice(startIndex, end);
                    const wasProperty = exprPropertyExpected;
                    const previousIdentifier = exprLastIdentifier;
                    const wasStatementPosition = exprStatementPosition;
                    const atStatementStart = wasStatementPosition ||
                        (exprLineBreakBeforeToken && exprPreviousCanEndStatement);
                    const consumedModifier = exprModifierPending;
                    exprModifierPending = null;
                    const methodAsync = Boolean(consumedModifier && consumedModifier.async);
                    const methodGenerator = Boolean(consumedModifier && consumedModifier.generator);
                    const methodAccessor = Boolean(consumedModifier && consumedModifier.accessor);
                    const methodFollowsParen = code[exprSkipTrivia(end)] === '(';
                    const plainMethodKey = methodFollowsParen && !consumedModifier &&
                        exprIsPlainMethodKeyStart(startIndex);
                    if (methodFollowsParen) {
                        const modifierMethod = consumedModifier && consumedModifier.methodKeyPosition &&
                            (methodAsync || methodGenerator || methodAccessor || consumedModifier.static);
                        exprLastMethodPrefix = Boolean(plainMethodKey || modifierMethod);
                        exprLastMethodAsync = methodAsync;
                        exprLastMethodGenerator = methodGenerator;
                    } else {
                        exprLastMethodPrefix = false;
                        exprLastMethodAsync = false;
                        exprLastMethodGenerator = false;
                    }
                    const nextCharIndex = exprSkipSpace(end);
                    const nextChar = code[nextCharIndex];
                    const exprParenTop = exprParenStack.length ? exprParenStack[exprParenStack.length - 1] : null;
                    i = end;
                    if (word === 'await' && previousIdentifier === 'for' && !wasProperty) {
                        exprLastIdentifier = 'for';
                        exprLastWasProperty = false;
                        exprExpectValue = false;
                        exprExpectDeclarator = false;
                        continue;
                    }
                    if (word === 'function' && !wasProperty) {
                        exprFunctionHeader = true;
                        exprFunctionAsync = methodAsync;
                        exprFunctionGenerator = false;
                        exprFunctionExpression = consumedModifier
                            ? Boolean(consumedModifier.expression)
                            : !atStatementStart;
                    }
                    if (word === 'class' && !wasProperty) {
                        const afterClass = exprSkipTrivia(end);
                        if (isIdentifierStartAt(code, afterClass) || code[afterClass] === '{') {
                            exprClassPendingStack.push({
                                braceDepth: exprBraceStack.length,
                                parenDepth: exprParenStack.length,
                                bracketDepth: exprBracketDepth,
                                expression: !atStatementStart,
                            });
                        }
                    }
                    if (word === 'var' || word === 'let' || word === 'const') {
                        exprInDeclaration = true;
                        exprDeclarationPhase = 'bind';
                        exprExpectDeclarator = true;
                        exprDeclParenBase = exprParenStack.length;
                        exprDeclBraceBase = exprBraceStack.length;
                        exprDeclBracketBase = exprBracketDepth;
                        exprPatternDepth = 0;
                        exprPatternDefaultActive = false;
                        exprDeclPatternStack.length = 0;
                    } else if (exprInDeclaration && exprDeclarationPhase === 'bind' && !wasProperty &&
                        word !== 'in' && word !== 'of' && word !== 'instanceof') {
                        const isPatternPropertyKey = nextChar === ':';
                        if (!exprPatternDefaultActive && !isPatternPropertyKey) exprAddDeclared(word);
                        if (exprPatternDepth === 0 && nextChar !== ',' && nextChar !== '}' &&
                            nextChar !== ']' && nextChar !== ':' && nextChar !== '=') {
                            exprDeclarationPhase = 'init';
                        }
                    } else if (exprInDeclaration && exprExpectDeclarator) {
                        exprAddDeclared(word);
                    }
                    const followedByOf = nextCharIndex < code.length &&
                        code.startsWith('of', nextCharIndex) &&
                        !isIdentifierPartAt(code, nextCharIndex + 2);
                    if (exprParenTop && exprParenTop.control && exprParenTop.keyword === 'for' &&
                        !exprParenTop.hasSemicolon && followedByOf && word !== 'of' && !wasProperty) {
                        exprAddDeclared(word);
                    }
                    if (exprParenTop && !exprParenTop.paramDefaultActive && nextChar !== ':') {
                        exprParenTop.candidates.push(word);
                    }
                    if (nextChar === '=' && code[nextCharIndex + 1] === '>') {
                        exprAddDeclared(word);
                        const arrowAsync = methodAsync;
                        const arrowBodyPosition = exprSkipTrivia(nextCharIndex + 2);
                        if (code[arrowBodyPosition] === '{') {
                            exprPendingScope = {
                                names: [],
                                functionContext: {async: arrowAsync, generator: false},
                                expressionBlock: true,
                            };
                        } else {
                            exprFunctionContexts.push({
                                kind: 'concise',
                                parenDepth: exprParenStack.length,
                                braceDepth: exprBraceStack.length,
                                bracketDepth: exprBracketDepth,
                                ternaryDepth: exprTernaryDepth,
                                async: arrowAsync,
                                generator: false,
                                contextSeq: ++exprContextSeq,
                            });
                        }
                    }
                    const forOfOperator = word === 'of' && !wasProperty && exprParenTop &&
                        exprParenTop.control && exprParenTop.keyword === 'for' && !exprParenTop.hasSemicolon;
                    if (exprLineBreakBeforeToken && exprPreviousCanEndStatement &&
                        word !== 'in' && word !== 'instanceof') {
                        exprPopConciseContextsAtLineBreak();
                    }
                    const activeFunctionContext = exprFunctionContexts.length > 0
                        ? exprFunctionContexts[exprFunctionContexts.length - 1] : null;
                    const activeFunctionSeq = activeFunctionContext ? activeFunctionContext.contextSeq : -1;
                    let currentFunctionContext = null;
                    for (let parenIndex = exprParenStack.length - 1; parenIndex >= 0; parenIndex -= 1) {
                        const entry = exprParenStack[parenIndex];
                        if (entry.params || entry.methodPrefix || entry.methodAsync || entry.methodGenerator) {
                            if (entry.contextSeq > activeFunctionSeq) {
                                currentFunctionContext = entry.functionContext || {
                                    async: Boolean(entry.methodPrefix && entry.methodAsync),
                                    generator: Boolean(entry.methodPrefix && entry.methodGenerator),
                                };
                            }
                            break;
                        }
                    }
                    if (!currentFunctionContext) {
                        currentFunctionContext = activeFunctionContext || {async: false, generator: false};
                    }
                    const contextualKeyword = !wasProperty && (
                        (word === 'await' && currentFunctionContext.async) ||
                        (word === 'yield' && currentFunctionContext.generator)
                    );
                    exprExpectDeclarator = false;
                    exprLastIdentifier = word;
                    exprLastWasProperty = wasProperty;
                    if (!wasProperty && (word === 'async' || word === 'get' || word === 'set' || word === 'static')) {
                        exprModifierPending = {
                            async: word === 'async',
                            generator: false,
                            accessor: word === 'get' || word === 'set',
                            static: word === 'static',
                            methodKeyPosition: exprIsPlainMethodKeyStart(startIndex),
                            expression: !atStatementStart,
                            end,
                        };
                    }
                    exprExpectValue = forOfOperator || contextualKeyword ||
                        (!wasProperty && REGEX_PRECEDING_KEYWORDS.has(word));
                    exprStatementPosition = word === 'else' || word === 'do';
                    if (!wasProperty && (word === 'else' || word === 'do')) exprBlockExpected = true;
                    const contextualNonEnding = word === 'await' && currentFunctionContext.async;
                    exprPreviousCanEndStatement = !STATEMENT_NON_ENDING_KEYWORDS.has(word) &&
                        !contextualNonEnding && !forOfOperator;
                    continue;
                }
                if ((exprChar >= '0' && exprChar <= '9') ||
                    (exprChar === '.' && exprNext && exprNext >= '0' && exprNext <= '9')) {
                    const numberStart = i;
                    let end = i + 1;
                    while (end < code.length && /[0-9A-Za-z_.]/.test(code[end])) end += 1;
                    i = end;
                    const followsParen = code[exprSkipTrivia(i)] === '(';
                    if (exprModifierPending) {
                        const prefix = exprModifierPending;
                        exprModifierPending = null;
                        exprLastMethodPrefix = Boolean(followsParen && prefix.methodKeyPosition &&
                            (prefix.async || prefix.generator || prefix.accessor || prefix.static));
                        exprLastMethodAsync = Boolean(followsParen && prefix.async);
                        exprLastMethodGenerator = Boolean(followsParen && prefix.generator);
                    } else if (followsParen && exprIsPlainMethodKeyStart(numberStart)) {
                        exprLastMethodPrefix = true;
                        exprLastMethodAsync = false;
                        exprLastMethodGenerator = false;
                    } else {
                        exprLastMethodPrefix = false;
                        exprLastMethodAsync = false;
                        exprLastMethodGenerator = false;
                    }
                    exprExpectValue = false;
                    exprStatementPosition = false;
                    exprPreviousCanEndStatement = true;
                    exprLastIdentifier = '';
                    exprExpectDeclarator = false;
                    continue;
                }
                if (exprChar === '{') {
                    if (exprLineBreakBeforeToken && exprPreviousCanEndStatement) {
                        exprPopConciseContextsAtLineBreak();
                    }
                    if (exprInDeclaration) {
                        const kind = exprDeclarationPhase === 'bind' && !exprPatternDefaultActive ? 'pattern' : 'expr';
                        exprDeclPatternStack.push({delim: '{', kind});
                        if (kind === 'pattern') exprPatternDepth += 1;
                    }
                    const opensFunctionScope = exprPendingScope !== null;
                    let pendingScope = null;
                    if (opensFunctionScope) {
                        pendingScope = exprPendingScope;
                        exprPendingScope = null;
                        exprDeclaredSets.push(new Set(pendingScope.names || []));
                    }
                    let openedBraceKind = null;
                    if (exprClassPendingStack.length > 0) {
                        const classPending = exprClassPendingStack[exprClassPendingStack.length - 1];
                        if (classPending.braceDepth === exprBraceStack.length &&
                            classPending.parenDepth === exprParenStack.length &&
                            classPending.bracketDepth === exprBracketDepth) {
                            exprClassPendingStack.pop();
                            openedBraceKind = classPending.expression ? 'classExpression' : 'classDeclaration';
                        }
                    }
                    if (!openedBraceKind) {
                        if (opensFunctionScope) {
                            openedBraceKind = pendingScope && pendingScope.expressionBlock
                                ? 'functionExpression' : 'block';
                        } else {
                            const statementBraceStart = exprStatementPosition ||
                                (exprLineBreakBeforeToken && exprPreviousCanEndStatement);
                            openedBraceKind = exprExpectValue && !exprBlockExpectedHere && !statementBraceStart
                                ? 'object' : 'block';
                        }
                    }
                    exprBraceStack.push(openedBraceKind);
                    exprBraceParenDepths.push(exprParenStack.length);
                    exprBraceBracketDepths.push(exprBracketDepth);
                    exprStatementPosition = openedBraceKind === 'block' || openedBraceKind === 'functionExpression';
                    exprPreviousCanEndStatement = false;
                    if (opensFunctionScope) {
                        exprScopeBraceDepths.push(exprBraceStack.length);
                        if (pendingScope.functionContext) {
                            exprFunctionContexts.push({
                                kind: 'block',
                                braceDepth: exprBraceStack.length,
                                async: pendingScope.functionContext.async,
                                generator: pendingScope.functionContext.generator,
                                contextSeq: ++exprContextSeq,
                            });
                        }
                    }
                    depth += 1;
                    exprExpectValue = true;
                    exprLastIdentifier = '';
                    exprExpectDeclarator = false;
                } else if (exprChar === '}') {
                    const closedBraceDepth = exprBraceStack.length;
                    const closedKind = exprBraceStack.pop() || 'block';
                    exprBraceParenDepths.pop();
                    exprBraceBracketDepths.pop();
                    if (exprScopeBraceDepths.length > 0 &&
                        exprScopeBraceDepths[exprScopeBraceDepths.length - 1] === closedBraceDepth) {
                        exprScopeBraceDepths.pop();
                        if (exprDeclaredSets.length > 1) exprDeclaredSets.pop();
                    }
                    if (exprFunctionContexts.length > 0 &&
                        exprFunctionContexts[exprFunctionContexts.length - 1].kind === 'block' &&
                        exprFunctionContexts[exprFunctionContexts.length - 1].braceDepth === closedBraceDepth) {
                        exprFunctionContexts.pop();
                    }
                    depth -= 1;
                    if (exprInDeclaration && exprDeclPatternStack.length > 0) {
                        const top = exprDeclPatternStack[exprDeclPatternStack.length - 1];
                        if (top.delim === '{') {
                            exprDeclPatternStack.pop();
                            if (top.kind === 'pattern') {
                                exprPatternDepth -= 1;
                                if (exprPatternDefaultActive && exprPatternDepth < exprPatternDefaultDepth) {
                                    exprPatternDefaultActive = false;
                                }
                            }
                        }
                    }
                    if (depth === 0) {
                        i += 1;
                        break;
                    }
                    const closedStatementBoundary = closedKind === 'block' || closedKind === 'classDeclaration';
                    exprExpectValue = closedStatementBoundary;
                    exprStatementPosition = closedStatementBoundary;
                    exprPreviousCanEndStatement = true;
                    exprLastIdentifier = '';
                } else if (exprChar === '(') {
                    const params = exprFunctionHeader || exprLastIdentifier === 'function';
                    const functionContext = exprFunctionHeader
                        ? {async: exprFunctionAsync, generator: exprFunctionGenerator}
                        : null;
                    const hasParameterContext = params || exprLastMethodPrefix ||
                        exprLastMethodAsync || exprLastMethodGenerator;
                    exprParenStack.push({
                        control: CONTROL_HEADER_KEYWORDS.has(exprLastIdentifier) && !exprLastWasProperty,
                        keyword: exprLastIdentifier,
                        hasSemicolon: false,
                        params,
                        asyncCandidate: !exprFunctionHeader && exprLastIdentifier === 'async' && !exprLastWasProperty,
                        functionContext,
                        functionExpression: exprFunctionHeader ? exprFunctionExpression : false,
                        methodPrefix: exprLastMethodPrefix,
                        methodAsync: exprLastMethodAsync,
                        methodGenerator: exprLastMethodGenerator,
                        contextSeq: hasParameterContext ? ++exprContextSeq : 0,
                        candidates: [],
                        paramDefaultActive: false,
                        defaultBraceBase: 0,
                        defaultBracketBase: 0,
                        defaultParenDepth: 0,
                    });
                    exprFunctionHeader = false;
                    exprFunctionExpression = false;
                    exprFunctionAsync = false;
                    exprFunctionGenerator = false;
                    exprLastMethodPrefix = false;
                    exprLastMethodAsync = false;
                    exprLastMethodGenerator = false;
                    exprExpectValue = true;
                    exprStatementPosition = false;
                    exprPreviousCanEndStatement = false;
                    exprExpectProperty = false;
                    exprLastIdentifier = '';
                    exprExpectDeclarator = false;
                } else if (exprChar === ')') {
                    const closedParen = exprParenStack.pop();
                    const closedControl = Boolean(closedParen && closedParen.control);
                    const afterParen = exprSkipTrivia(i + 1);
                    const isArrow = code[afterParen] === '=' && code[afterParen + 1] === '>';
                    const looksLikeBody = code[afterParen] === '{' && !closedControl;
                    if (closedParen && (closedParen.params || isArrow || looksLikeBody ||
                        closedParen.keyword === 'catch')) {
                        const scopedBlock = isArrow
                            ? code[exprSkipTrivia(afterParen + 2)] === '{'
                            : code[afterParen] === '{' &&
                                (closedParen.params || closedParen.keyword === 'catch' || looksLikeBody);
                        if (scopedBlock) {
                            let functionContext = null;
                            if (isArrow) {
                                functionContext = {async: Boolean(closedParen.asyncCandidate), generator: false};
                            } else if (closedParen.params) {
                                functionContext = closedParen.functionContext ||
                                    {async: false, generator: false};
                            } else if (closedParen.methodPrefix ||
                                (looksLikeBody && !/[\r\n\u2028\u2029]/.test(code.slice(i + 1, afterParen)))) {
                                functionContext = {
                                    async: Boolean(closedParen.methodAsync),
                                    generator: Boolean(closedParen.methodGenerator),
                                };
                            }
                            const expressionBlock = isArrow
                                ? false
                                : Boolean(closedParen && closedParen.params && closedParen.functionExpression);
                            exprPendingScope = {
                                names: closedParen.candidates.slice(),
                                functionContext,
                                expressionBlock,
                            };
                        } else {
                            for (const candidate of closedParen.candidates) exprAddDeclared(candidate);
                            if (isArrow) {
                                exprFunctionContexts.push({
                                    kind: 'concise',
                                    parenDepth: exprParenStack.length,
                                    braceDepth: exprBraceStack.length,
                                    bracketDepth: exprBracketDepth,
                                    ternaryDepth: exprTernaryDepth,
                                    async: Boolean(closedParen.asyncCandidate),
                                    generator: false,
                                    contextSeq: ++exprContextSeq,
                                });
                            }
                        }
                    }
                    exprExpectValue = closedControl;
                    exprStatementPosition = closedControl;
                    exprPreviousCanEndStatement = true;
                    exprBlockExpected = closedControl;
                    exprExpectProperty = false;
                    exprLastIdentifier = '';
                    exprExpectDeclarator = false;
                } else if (exprChar === '[') {
                    const hasModifierPending = Boolean(exprModifierPending);
                    const plainComputedKey = !hasModifierPending && exprIsPlainMethodKeyStart(i);
                    if (exprModifierPending) {
                        exprComputedMethodStack.push({
                            prefix: exprModifierPending,
                            depth: exprBracketDepth,
                        });
                        exprModifierPending = null;
                    }
                    exprComputedKeyStack.push({
                        depth: exprBracketDepth,
                        plainKey: plainComputedKey,
                    });
                    exprLastMethodPrefix = false;
                    exprLastMethodAsync = false;
                    exprLastMethodGenerator = false;
                    if (exprInDeclaration) {
                        const kind = exprDeclarationPhase === 'bind' && !exprPatternDefaultActive ? 'pattern' : 'expr';
                        exprDeclPatternStack.push({delim: '[', kind});
                        if (kind === 'pattern') exprPatternDepth += 1;
                    }
                    exprBracketDepth += 1;
                    exprExpectValue = true;
                    exprStatementPosition = false;
                    exprPreviousCanEndStatement = false;
                    exprExpectProperty = false;
                    exprLastIdentifier = '';
                    exprExpectDeclarator = false;
                } else if (exprChar === ']') {
                    if (exprBracketDepth > 0) exprBracketDepth -= 1;
                    const followsParen = code[exprSkipTrivia(i + 1)] === '(';
                    let methodHandled = false;
                    if (exprComputedMethodStack.length > 0 &&
                        exprComputedMethodStack[exprComputedMethodStack.length - 1].depth === exprBracketDepth) {
                        const computed = exprComputedMethodStack.pop();
                        const prefix = computed.prefix;
                        exprLastMethodPrefix = Boolean(followsParen && prefix.methodKeyPosition &&
                            (prefix.async || prefix.generator || prefix.accessor || prefix.static));
                        exprLastMethodAsync = Boolean(followsParen && prefix.async);
                        exprLastMethodGenerator = Boolean(followsParen && prefix.generator);
                        methodHandled = true;
                    }
                    if (exprComputedKeyStack.length > 0 &&
                        exprComputedKeyStack[exprComputedKeyStack.length - 1].depth === exprBracketDepth) {
                        const computedKey = exprComputedKeyStack.pop();
                        if (!methodHandled && computedKey.plainKey && followsParen) {
                            exprLastMethodPrefix = true;
                            exprLastMethodAsync = false;
                            exprLastMethodGenerator = false;
                            methodHandled = true;
                        }
                    }
                    if (!methodHandled) {
                        exprLastMethodPrefix = false;
                        exprLastMethodAsync = false;
                        exprLastMethodGenerator = false;
                    }
                    if (exprInDeclaration && exprDeclPatternStack.length > 0) {
                        const top = exprDeclPatternStack[exprDeclPatternStack.length - 1];
                        if (top.delim === '[') {
                            exprDeclPatternStack.pop();
                            if (top.kind === 'pattern') {
                                exprPatternDepth -= 1;
                                if (exprPatternDefaultActive && exprPatternDepth < exprPatternDefaultDepth) {
                                    exprPatternDefaultActive = false;
                                }
                            }
                        }
                    }
                    exprExpectValue = false;
                    exprStatementPosition = false;
                    exprPreviousCanEndStatement = true;
                    exprExpectProperty = false;
                    exprLastIdentifier = '';
                    exprExpectDeclarator = false;
                } else if (exprChar === ';') {
                    const topParen = exprParenStack.length ? exprParenStack[exprParenStack.length - 1] : null;
                    if (topParen && topParen.control && topParen.keyword === 'for') topParen.hasSemicolon = true;
                    exprInDeclaration = false;
                    exprDeclarationPhase = 'bind';
                    exprPatternDepth = 0;
                    exprPatternDefaultActive = false;
                    exprDeclPatternStack.length = 0;
                    exprExpectValue = true;
                    exprStatementPosition = true;
                    exprPreviousCanEndStatement = true;
                    exprExpectProperty = false;
                    exprLastIdentifier = '';
                    exprExpectDeclarator = false;
                } else if (exprChar === ',') {
                    if (exprInDeclaration && exprDeclarationPhase === 'init' &&
                        exprParenStack.length === exprDeclParenBase &&
                        exprBraceStack.length === exprDeclBraceBase &&
                        exprBracketDepth === exprDeclBracketBase) {
                        exprDeclarationPhase = 'bind';
                        exprExpectDeclarator = true;
                    }
                    if (exprPatternDefaultActive && exprPatternDepth === exprPatternDefaultDepth &&
                        exprDeclPatternStack.length === exprPatternDefaultDeclDepth &&
                        exprParenStack.length === exprPatternDefaultParenDepth) {
                        exprPatternDefaultActive = false;
                    }
                    const topParen = exprParenStack.length ? exprParenStack[exprParenStack.length - 1] : null;
                    if (topParen && topParen.paramDefaultActive &&
                        exprParenStack.length === topParen.defaultParenDepth &&
                        exprBraceStack.length === topParen.defaultBraceBase &&
                        exprBracketDepth === topParen.defaultBracketBase) {
                        topParen.paramDefaultActive = false;
                    }
                    exprExpectValue = true;
                    exprStatementPosition = false;
                    exprPreviousCanEndStatement = false;
                    exprExpectProperty = false;
                    exprLastIdentifier = '';
                } else if (exprChar === '=') {
                    if (exprInDeclaration && exprDeclarationPhase === 'bind' && exprPatternDepth > 0) {
                        if (!exprPatternDefaultActive) {
                            exprPatternDefaultActive = true;
                            exprPatternDefaultDepth = exprPatternDepth;
                            exprPatternDefaultDeclDepth = exprDeclPatternStack.length;
                            exprPatternDefaultParenDepth = exprParenStack.length;
                        }
                    } else if (exprInDeclaration && exprDeclarationPhase !== 'init') {
                        exprDeclarationPhase = 'init';
                    }
                    const topParen = exprParenStack.length ? exprParenStack[exprParenStack.length - 1] : null;
                    if (exprNext !== '>' && topParen && !topParen.paramDefaultActive) {
                        topParen.paramDefaultActive = true;
                        topParen.defaultBraceBase = exprBraceStack.length;
                        topParen.defaultBracketBase = exprBracketDepth;
                        topParen.defaultParenDepth = exprParenStack.length;
                    }
                    exprExpectValue = true;
                    exprStatementPosition = false;
                    exprPreviousCanEndStatement = false;
                    exprExpectProperty = false;
                    exprLastIdentifier = '';
                    exprExpectDeclarator = false;
                } else if (exprChar === '+' && exprNext === '+' || exprChar === '-' && exprNext === '-') {
                    i += 2;
                    exprPreviousCanEndStatement = true;
                    exprExpectProperty = false;
                    exprLastIdentifier = '';
                    exprExpectDeclarator = false;
                    continue;
                } else {
                    const previousExpectValue = exprExpectValue;
                    exprExpectValue = true;
                    exprExpectProperty = exprChar === '.';
                    if (exprChar === '*') {
                        if (exprFunctionHeader) exprFunctionGenerator = true;
                        if (code[i - 1] !== '*') {
                            if (exprModifierPending &&
                                (exprModifierPending.async || exprModifierPending.static)) {
                                exprModifierPending.generator = true;
                                exprModifierPending.end = i + 1;
                            } else if (!exprModifierPending && previousExpectValue) {
                                exprModifierPending = {
                                    async: false,
                                    generator: true,
                                    accessor: false,
                                    static: false,
                                    methodKeyPosition: exprIsPlainMethodKeyStart(i),
                                    end: i + 1,
                                };
                            }
                        }
                    }
                    if (exprChar === '?' && exprNext !== '?' && exprNext !== '.') {
                        exprTernaryStack.push({
                            braceDepth: exprBraceStack.length,
                            parenDepth: exprParenStack.length,
                            bracketDepth: exprBracketDepth,
                        });
                        exprTernaryDepth += 1;
                    } else if (exprChar === ':' && isTernaryColon) {
                        if (exprTernaryStack.length > 0) exprTernaryStack.pop();
                        if (exprTernaryDepth > 0) exprTernaryDepth -= 1;
                    }
                    const topBraceKind = exprBraceStack.length > 0
                        ? exprBraceStack[exprBraceStack.length - 1] : 'block';
                    const isPropertyBrace = topBraceKind === 'object' ||
                        topBraceKind === 'classExpression' || topBraceKind === 'classDeclaration';
                    const isStatementColon = exprChar === ':' && !isTernaryColon && !isPropertyBrace;
                    if (exprChar !== '*') {
                        exprFunctionHeader = false;
                        exprFunctionAsync = false;
                        exprFunctionGenerator = false;
                    }
                    exprLastMethodPrefix = false;
                    exprLastMethodAsync = false;
                    exprLastMethodGenerator = false;
                    exprLastIdentifier = '';
                    exprExpectDeclarator = false;
                    exprStatementPosition = isStatementColon;
                    exprPreviousCanEndStatement = false;
                }
                i += 1;
            }

            continue;
        }
        i += 1;
    }
    return i;
}
function findRegexLiteralEnd(code, start) {
    let i = start + 1;
    let inClass = false;
    while (i < code.length) {
        const ch = code[i];
        if (ch === '\\') {
            i += 2;
            continue;
        }
        if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') return -1;
        if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) {
            i += 1;
            while (i < code.length && /[A-Za-z]/.test(code[i])) i += 1;
            return i;
        }
        i += 1;
    }
    return -1;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
    'return', 'case', 'throw', 'typeof', 'instanceof', 'in',
    'delete', 'void', 'new', 'else', 'do',
]);
const CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);
const STATEMENT_NON_ENDING_KEYWORDS = new Set([
    'var', 'const', 'function', 'class', 'if', 'else', 'for', 'while', 'do', 'switch',
    'case', 'default', 'try', 'catch', 'finally', 'with', 'new', 'typeof', 'void', 'delete',
    'in', 'instanceof', 'throw', 'extends', 'import', 'export',
]);
const VALUE_END_KEYWORDS = new Set(['true', 'false', 'null', 'undefined', 'this']);

function identifierCodePointAt(code, index) {
    const cp = code.codePointAt(index);
    if (cp === undefined) return null;
    return cp > 0xFFFF ? 2 : 1;
}

function isIdentifierStartAt(code, index) {
    const width = identifierCodePointAt(code, index);
    if (!width) return false;
    const ch = String.fromCodePoint(code.codePointAt(index));
    if (ch === '$' || ch === '_') return true;
    return /\p{ID_Start}/u.test(ch);
}

function isIdentifierPartAt(code, index) {
    const width = identifierCodePointAt(code, index);
    if (!width) return false;
    const ch = String.fromCodePoint(code.codePointAt(index));
    if (ch === '$' || ch === '_' || (ch >= '0' && ch <= '9')) return true;
    return /\p{ID_Continue}/u.test(ch);
}

const LEADING_BRACE_PARSE_OPTIONS = [
    {sourceType: 'script', allowReturnOutsideFunction: true},
    {sourceType: 'script', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true},
    {sourceType: 'script', allowReturnOutsideFunction: true, allowSuperOutsideMethod: true},
];

function parseLeadingBraceScript(text) {
    for (const options of LEADING_BRACE_PARSE_OPTIONS) {
        try {
            return babelParser.parse(text, options);
        } catch (error) {
            // Try the next compatibility option set.
        }
    }
    return null;
}

function stripLeadingBraceStatementWithParser(code, start) {
    const prefix = 'var __seewx__=';
    const prefixedAst = parseLeadingBraceScript(code.slice(0, start) + prefix + code.slice(start));
    if (prefixedAst) {
        const first = prefixedAst.program.body[0];
        const declaration = first && first.type === 'VariableDeclaration' && first.declarations.length === 1
            ? first.declarations[0] : null;
        if (declaration && declaration.id && declaration.id.name === '__seewx__' && declaration.init &&
            declaration.init.type === 'ObjectExpression' &&
            declaration.init.start === start + prefix.length) {
            let end = declaration.init.end - prefix.length;
            if (end > start && code[end - 1] === '}') {
                while (end < code.length && (code[end] === ';' || /\s/.test(code[end]))) end++;
                return code.slice(end);
            }
        }
    }
    const plainAst = parseLeadingBraceScript(code);
    if (plainAst) {
        const first = plainAst.program.body[0];
        if (first && first.type === 'BlockStatement' && typeof first.end === 'number') {
            let end = first.end;
            while (end < code.length && (code[end] === ';' || /\s/.test(code[end]))) end++;
            return code.slice(end);
        }
    }
    return null;
}

function stripLeadingBraceStatement(code) {
    let i = 0;
    while (i < code.length && /\s/.test(code[i])) i++;
    if (code[i] !== '{') return code;
    const parsed = stripLeadingBraceStatementWithParser(code, i);
    if (parsed !== null) return parsed;
    let depth = 0;
    let expectValue = true;
    let expectProperty = false;
    let objectLiteralAllowed = false;
    let blockExpected = false;
    let ternaryDepth = 0;
    let expectDeclaratorName = false;
    let inDeclaration = false;
    let declarationAssigned = false;
    let declarationKind = 'var';
    let declarationNesting = 0;
    let patternDepth = 0;
    let patternDefaultDepth = 0;
    let functionKeywordSeen = false;
    let functionKeywordAsync = false;
    let functionKeywordGenerator = false;
    let expectFunctionBody = false;
    let pendingFunctionBodyAsync = false;
    let pendingFunctionBodyGenerator = false;
    let pendingParamDeclarations = null;
    let pendingCatchDeclarations = null;
    let lastIdentifier = '';
    let lastIdentifierWasProperty = false;
    let lastBareArrowParam = false;
    let lastBareArrowAsync = false;
    let lastIdentifierAsyncPrefix = false;
    const declaredScopes = [{names: new Set(), isFunction: true, async: false, generator: false}];
    const parenStack = [];
    const bracketStack = [];
    const braceStack = [];
    const declarationSnapshots = [];
    const conciseArrowScopes = [];
    const resetIdentifier = () => {
        lastIdentifier = '';
        lastIdentifierWasProperty = false;
        lastBareArrowParam = false;
        lastBareArrowAsync = false;
        lastIdentifierAsyncPrefix = false;
        functionKeywordSeen = false;
        functionKeywordAsync = false;
        functionKeywordGenerator = false;
    };
    const markDeclared = (name, kind = 'var') => {
        if (!name) return;
        let target = null;
        if (kind === 'var' || kind === 'function') {
            for (let index = declaredScopes.length - 1; index >= 0; index -= 1) {
                if (declaredScopes[index].isFunction) {
                    target = declaredScopes[index];
                    break;
                }
            }
        }
        if (!target) target = declaredScopes[declaredScopes.length - 1];
        if (target) target.names.add(name);
    };
    const isDeclared = name => declaredScopes.some(scope => scope.names.has(name));
    const currentFunctionScope = () => {
        for (let index = declaredScopes.length - 1; index >= 0; index -= 1) {
            if (declaredScopes[index].isFunction) return declaredScopes[index];
        }
        return null;
    };
    const skipSpaceForward = position => {
        let pos = position;
        while (pos < code.length && /\s/.test(code[pos])) pos += 1;
        return pos;
    };
    const skipSpaceAndCommentsForward = position => {
        let pos = position;
        while (pos < code.length) {
            if (/\s/.test(code[pos])) {
                pos += 1;
                continue;
            }
            if (code[pos] === '/' && code[pos + 1] === '/') {
                pos += 2;
                while (pos < code.length && !/[\n\r\u2028\u2029]/.test(code[pos])) pos += 1;
                continue;
            }
            if (code[pos] === '/' && code[pos + 1] === '*') {
                pos += 2;
                while (pos < code.length && !(code[pos] === '*' && code[pos + 1] === '/')) pos += 1;
                pos += 2;
                continue;
            }
            break;
        }
        return pos;
    };
    const pushConciseArrowScope = (names, isAsync) => {
        const scope = {names: new Set(names || []), isFunction: true, async: Boolean(isAsync), generator: false};
        declaredScopes.push(scope);
        conciseArrowScopes.push({
            scope,
            parenDepth: parenStack.length,
            bracketDepth: bracketStack.length,
            braceDepth: depth,
        });
    };
    const popConciseArrowScope = entry => {
        conciseArrowScopes.pop();
        const index = declaredScopes.lastIndexOf(entry.scope);
        if (index >= 0) declaredScopes.splice(index, 1);
    };
    const popConciseArrowScopes = () => {
        while (conciseArrowScopes.length) {
            const top = conciseArrowScopes[conciseArrowScopes.length - 1];
            if (top.parenDepth > parenStack.length || top.bracketDepth > bracketStack.length ||
                top.braceDepth > depth) {
                popConciseArrowScope(top);
            } else {
                break;
            }
        }
    };
    const popConciseArrowScopesAtSeparator = kind => {
        while (conciseArrowScopes.length) {
            const top = conciseArrowScopes[conciseArrowScopes.length - 1];
            if (kind === 'comma' && top.parenDepth === parenStack.length &&
                top.bracketDepth === bracketStack.length && top.braceDepth === depth) {
                popConciseArrowScope(top);
                continue;
            }
            if (kind === 'semicolon' && top.braceDepth === depth) {
                popConciseArrowScope(top);
                continue;
            }
            break;
        }
    };
    const resetDeclarationState = () => {
        inDeclaration = false;
        declarationAssigned = false;
        expectDeclaratorName = false;
        declarationKind = 'var';
        declarationNesting = 0;
        patternDepth = 0;
        patternDefaultDepth = 0;
    };
    while (i < code.length) {
        const ch = code[i];
        const next = code[i + 1];
        if (/\s/.test(ch)) {
            i += 1;
            continue;
        }
        if (ch === '/' && next === '/') {
            while (i < code.length && !/[\n\r\u2028\u2029]/.test(code[i])) i += 1;
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
            i += 2;
            continue;
        }
        const propertyExpected = expectProperty;
        const blockWasExpected = blockExpected;
        expectProperty = false;
        blockExpected = false;
        if (ch === '"' || ch === "'" || ch === '`') {
            i = skipStringLike(code, i);
            expectValue = false;
            objectLiteralAllowed = false;
            resetIdentifier();
            continue;
        }
        if (ch === '/') {
            if (expectValue) {
                const regexEnd = findRegexLiteralEnd(code, i);
                if (regexEnd >= 0) {
                    i = regexEnd;
                    expectValue = false;
                    objectLiteralAllowed = false;
                    resetIdentifier();
                    continue;
                }
            }
            i += 1;
            expectValue = true;
            objectLiteralAllowed = false;
            resetIdentifier();
            continue;
        }
        if (isIdentifierStartAt(code, i)) {
            const start = i;
            let width = identifierCodePointAt(code, i);
            let end = i + width;
            while (end < code.length && isIdentifierPartAt(code, end)) {
                width = identifierCodePointAt(code, end);
                end += width;
            }
            const word = code.slice(start, end);
            const previousIdentifier = lastIdentifier;
            const previousWasProperty = lastIdentifierWasProperty;
            const wasProperty = propertyExpected;
            let lineBreakAfter = false;
            const asiCandidate = !wasProperty && (
                word === 'break' || word === 'continue' || word === 'debugger' || word === 'return' ||
                previousIdentifier === 'break' || previousIdentifier === 'continue'
            );
            if (asiCandidate) {
                let look = end;
                while (look < code.length) {
                    const c = code[look];
                    if (c === ' ' || c === '\t' || c === '\f' || c === '\v') {
                        look += 1;
                        continue;
                    }
                    if (c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029') {
                        lineBreakAfter = true;
                        break;
                    }
                    if (c === '/' && code[look + 1] === '/') {
                        lineBreakAfter = true;
                        break;
                    }
                    if (c === '/' && code[look + 1] === '*') {
                        look += 2;
                        while (look < code.length && !(code[look] === '*' && code[look + 1] === '/')) {
                            if (/[\n\r\u2028\u2029]/.test(code[look])) lineBreakAfter = true;
                            look += 1;
                        }
                        look += 2;
                        continue;
                    }
                    break;
                }
            }
            const afterWord = skipSpaceAndCommentsForward(end);
            const isBareArrowParam = !wasProperty && code[afterWord] === '=' && code[afterWord + 1] === '>';
            lastBareArrowParam = isBareArrowParam;
            lastBareArrowAsync = previousIdentifier === 'async' && !previousWasProperty;
            const identifierAsyncPrefix = previousIdentifier === 'async' && !previousWasProperty;
            if (parenStack.length > 0) {
                parenStack[parenStack.length - 1].candidates.push(word);
            }
            const nextAfterWord = skipSpaceForward(end);
            const patternPropertyKey = !wasProperty && patternDepth > 0 && code[nextAfterWord] === ':';
            const inPatternDefault = patternDefaultDepth > 0 && patternDepth >= patternDefaultDepth;
            const declaratorName = inDeclaration && declarationNesting === 0 && !wasProperty &&
                !patternPropertyKey && !inPatternDefault &&
                (expectDeclaratorName || patternDepth > 0);
            if (word === 'var' || word === 'let' || word === 'const') {
                inDeclaration = true;
                declarationKind = word;
                declarationAssigned = false;
                expectDeclaratorName = true;
                declarationNesting = 0;
                patternDepth = 0;
                patternDefaultDepth = 0;
            } else {
                if (declaratorName) markDeclared(word, declarationKind);
                if (expectDeclaratorName) expectDeclaratorName = false;
            }
            const declared = isDeclared(word);
            i = end;
            const parenTop = parenStack.length ? parenStack[parenStack.length - 1] : null;
            const forOfOperator = word === 'of' && !wasProperty && !declaratorName &&
                !declared && parenTop && parenTop.control && parenTop.keyword === 'for';
            const forAwaitKeyword = word === 'await' && previousIdentifier === 'for' && !wasProperty;
            const functionContext = currentFunctionScope();
            const contextualKeyword = (word === 'await' && functionContext && functionContext.async) ||
                (word === 'yield' && functionContext && functionContext.generator);
            const deferredKeyword = !forAwaitKeyword && !wasProperty &&
                (contextualKeyword || ((word === 'await' || word === 'yield') && !declared));
            if (forAwaitKeyword) {
                lastIdentifier = 'for';
                lastIdentifierWasProperty = false;
                lastBareArrowParam = false;
                lastIdentifierAsyncPrefix = false;
                expectValue = false;
            } else {
                lastIdentifier = word;
                lastIdentifierWasProperty = wasProperty;
                lastIdentifierAsyncPrefix = identifierAsyncPrefix;
                if (lineBreakAfter) expectValue = true;
                else if (forOfOperator || deferredKeyword ||
                    (!wasProperty && REGEX_PRECEDING_KEYWORDS.has(word))) expectValue = true;
                else expectValue = false;
            }
            if (word === 'function' && !wasProperty) {
                functionKeywordSeen = true;
                functionKeywordAsync = previousIdentifier === 'async' && !previousWasProperty;
                functionKeywordGenerator = false;
            }
            if (word === 'else' || word === 'do' || word === 'try' || word === 'finally') {
                blockExpected = true;
            }
            objectLiteralAllowed = !wasProperty && !blockWasExpected && !lineBreakAfter &&
                !forAwaitKeyword && (deferredKeyword ||
                ['return', 'throw', 'case', 'new', 'delete', 'void', 'typeof', 'in', 'instanceof']
                    .includes(word));
            continue;
        }
        if ((ch >= '0' && ch <= '9') || (ch === '.' && next && next >= '0' && next <= '9')) {
            let end = i + 1;
            while (end < code.length && /[0-9A-Za-z_.]/.test(code[end])) end += 1;
            i = end;
            expectValue = false;
            objectLiteralAllowed = false;
            resetIdentifier();
            continue;
        }
        if (ch === '*') {
            if (functionKeywordSeen) {
                functionKeywordGenerator = true;
                lastIdentifier = '';
                lastIdentifierWasProperty = false;
                lastBareArrowParam = false;
                lastIdentifierAsyncPrefix = false;
            } else {
                resetIdentifier();
            }
            i += 1;
            expectValue = true;
            objectLiteralAllowed = true;
            continue;
        }
        if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
            i += 2;
            objectLiteralAllowed = false;
            resetIdentifier();
            continue;
        }
        if (ch === '=' && next === '>') {
            i += 2;
            expectValue = true;
            blockExpected = true;
            objectLiteralAllowed = true;
            const bodyStart = skipSpaceAndCommentsForward(i);
            if (lastBareArrowParam && lastIdentifier) {
                if (code[bodyStart] === '{') {
                    pendingParamDeclarations = [lastIdentifier];
                    pendingFunctionBodyAsync = lastBareArrowAsync;
                    pendingFunctionBodyGenerator = false;
                    expectFunctionBody = true;
                } else {
                    pushConciseArrowScope([lastIdentifier], lastBareArrowAsync);
                    pendingParamDeclarations = null;
                    pendingFunctionBodyAsync = false;
                    pendingFunctionBodyGenerator = false;
                }
            } else if (pendingParamDeclarations) {
                if (code[bodyStart] === '{') {
                    expectFunctionBody = true;
                } else {
                    pushConciseArrowScope(pendingParamDeclarations, pendingFunctionBodyAsync);
                    pendingParamDeclarations = null;
                    pendingFunctionBodyAsync = false;
                    pendingFunctionBodyGenerator = false;
                }
            }
            resetIdentifier();
            continue;
        }
        if (ch === '(') {
            const headerParams = functionKeywordSeen;
            const asyncPrefix = lastIdentifier === 'async' && !lastIdentifierWasProperty;
            parenStack.push({
                control: CONTROL_HEADER_KEYWORDS.has(lastIdentifier) && !lastIdentifierWasProperty,
                keyword: lastIdentifier,
                params: headerParams,
                async: headerParams ? functionKeywordAsync : (asyncPrefix || lastIdentifierAsyncPrefix),
                generator: headerParams ? functionKeywordGenerator : false,
                candidates: [],
                declarationNestingIncrement: inDeclaration,
            });
            if (inDeclaration) declarationNesting += 1;
            i += 1;
            expectValue = true;
            objectLiteralAllowed = true;
            resetIdentifier();
            continue;
        }
        if (ch === ')') {
            const closedParen = parenStack.pop();
            if (closedParen && closedParen.declarationNestingIncrement && declarationNesting > 0) {
                declarationNesting -= 1;
            }
            const wasControlHeader = Boolean(closedParen && closedParen.control);
            const candidates = closedParen ? closedParen.candidates.slice() : [];
            const look = skipSpaceAndCommentsForward(i + 1);
            const lookChar = code[look];
            if (closedParen && wasControlHeader && closedParen.keyword === 'catch') {
                if (lookChar === '{') {
                    pendingCatchDeclarations = candidates;
                } else {
                    for (const name of candidates) markDeclared(name, 'let');
                }
            } else if (lookChar === '=' && code[look + 1] === '>') {
                const bodyStart = skipSpaceAndCommentsForward(look + 2);
                if (code[bodyStart] === '{') {
                    pendingParamDeclarations = candidates;
                    pendingFunctionBodyAsync = Boolean(closedParen.async);
                    pendingFunctionBodyGenerator = false;
                    expectFunctionBody = true;
                } else {
                    pushConciseArrowScope(candidates, closedParen.async);
                }
            } else if (closedParen && (closedParen.params || (lookChar === '{' && !closedParen.control))) {
                if (lookChar === '{') {
                    pendingParamDeclarations = candidates;
                    pendingFunctionBodyAsync = Boolean(closedParen.async);
                    pendingFunctionBodyGenerator = Boolean(closedParen.generator);
                    expectFunctionBody = true;
                }
            }
            i += 1;
            expectValue = Boolean(wasControlHeader);
            blockExpected = Boolean(wasControlHeader);
            objectLiteralAllowed = false;
            resetIdentifier();
            popConciseArrowScopes();
            continue;
        }
        if (ch === '[') {
            let kind = 'other';
            if (inDeclaration && !declarationAssigned && (expectDeclaratorName || patternDepth > 0)) {
                patternDepth += 1;
                expectDeclaratorName = false;
                kind = 'pattern';
            } else if (inDeclaration) {
                declarationNesting += 1;
                kind = 'declaration';
            }
            bracketStack.push(kind);
            i += 1;
            expectValue = true;
            objectLiteralAllowed = true;
            resetIdentifier();
            continue;
        }
        if (ch === ']') {
            const kind = bracketStack.pop();
            if (kind === 'pattern' && patternDepth > 0) {
                patternDepth -= 1;
                if (patternDefaultDepth > patternDepth) patternDefaultDepth = 0;
            } else if (kind === 'declaration' && declarationNesting > 0) {
                declarationNesting -= 1;
            }
            i += 1;
            expectValue = false;
            objectLiteralAllowed = false;
            resetIdentifier();
            popConciseArrowScopes();
            continue;
        }
        if (ch === '{') {
            const isFunctionBody = expectFunctionBody;
            const isPattern = !isFunctionBody && inDeclaration && !declarationAssigned &&
                (expectDeclaratorName || patternDepth > 0);
            const kind = isFunctionBody ? 'block' :
                (isPattern || (!blockWasExpected && objectLiteralAllowed) ? 'object' : 'block');
            let patternIncrement = false;
            let declarationNestingIncrement = false;
            if (isPattern) {
                patternDepth += 1;
                expectDeclaratorName = false;
                patternIncrement = true;
            } else if (!isFunctionBody && kind === 'object' && inDeclaration) {
                declarationNesting += 1;
                declarationNestingIncrement = true;
            }
            const entry = {
                kind,
                ternaryBase: ternaryDepth,
                functionScope: isFunctionBody,
                scopePushed: false,
                declarationSnapshot: false,
                patternIncrement,
                declarationNestingIncrement,
                objectOpening: kind === 'object' && !inDeclaration,
            };
            braceStack.push(entry);
            if (isFunctionBody) {
                declaredScopes.push({
                    names: new Set(pendingParamDeclarations || []),
                    isFunction: true,
                    async: pendingFunctionBodyAsync,
                    generator: pendingFunctionBodyGenerator,
                });
                pendingParamDeclarations = null;
                pendingFunctionBodyAsync = false;
                pendingFunctionBodyGenerator = false;
                expectFunctionBody = false;
                entry.scopePushed = true;
            } else if (kind !== 'object') {
                declaredScopes.push({
                    names: new Set(pendingCatchDeclarations || []),
                    isFunction: false,
                    async: false,
                    generator: false,
                });
                pendingCatchDeclarations = null;
                entry.scopePushed = true;
            }
            if (entry.scopePushed) {
                declarationSnapshots.push({
                    inDeclaration,
                    declarationAssigned,
                    expectDeclaratorName,
                    declarationKind,
                    declarationNesting,
                    patternDepth,
                    patternDefaultDepth,
                });
                entry.declarationSnapshot = true;
                resetDeclarationState();
            }
            depth += 1;
            i += 1;
            expectValue = true;
            objectLiteralAllowed = false;
            resetIdentifier();
            continue;
        }
        if (ch === '}') {
            const closed = braceStack.pop() || {
                kind: 'block', ternaryBase: 0, functionScope: false, scopePushed: false,
                declarationSnapshot: false, patternIncrement: false, declarationNestingIncrement: false,
            };
            if (closed.patternIncrement && patternDepth > 0) {
                patternDepth -= 1;
                if (patternDefaultDepth > patternDepth) patternDefaultDepth = 0;
            } else if (closed.declarationNestingIncrement && declarationNesting > 0) {
                declarationNesting -= 1;
            }
            if (closed.scopePushed && declaredScopes.length > 1) declaredScopes.pop();
            if (closed.declarationSnapshot && declarationSnapshots.length > 0) {
                const snapshot = declarationSnapshots.pop();
                inDeclaration = snapshot.inDeclaration;
                declarationAssigned = snapshot.declarationAssigned;
                expectDeclaratorName = snapshot.expectDeclaratorName;
                declarationKind = snapshot.declarationKind;
                declarationNesting = snapshot.declarationNesting;
                patternDepth = snapshot.patternDepth;
                patternDefaultDepth = snapshot.patternDefaultDepth;
            }
            depth -= 1;
            i += 1;
            resetIdentifier();
            popConciseArrowScopes();
            if (depth === 0) {
                while (i < code.length && (code[i] === ';' || /\s/.test(code[i]))) i += 1;
                return code.slice(i);
            }
            expectValue = closed.kind === 'object' ? false : true;
            objectLiteralAllowed = false;
            continue;
        }
        expectProperty = ch === '.';
        expectValue = true;
        if (ch === '?' && next === '?') {
            i += 2;
            objectLiteralAllowed = true;
            resetIdentifier();
            continue;
        }
        if (ch === '?' && next !== '.') {
            ternaryDepth += 1;
            objectLiteralAllowed = true;
        } else if (ch === ':') {
            const braceTop = braceStack.length ? braceStack[braceStack.length - 1] : null;
            const baseDepth = braceTop ? braceTop.ternaryBase : 0;
            if (ternaryDepth > baseDepth) {
                ternaryDepth -= 1;
                objectLiteralAllowed = true;
            } else {
                objectLiteralAllowed = Boolean(braceTop && braceTop.kind === 'object');
            }
        } else if (ch === ';') {
            resetDeclarationState();
            objectLiteralAllowed = false;
            popConciseArrowScopesAtSeparator('semicolon');
        } else if (ch === ',') {
            if (patternDepth > 0) {
                if (patternDefaultDepth > 0 && patternDefaultDepth === patternDepth) patternDefaultDepth = 0;
            } else if (inDeclaration && declarationNesting === 0) {
                declarationAssigned = false;
                expectDeclaratorName = true;
            }
            objectLiteralAllowed = true;
            popConciseArrowScopesAtSeparator('comma');
        } else if (ch === '=') {
            if (inDeclaration && patternDepth > 0 && patternDefaultDepth === 0) {
                patternDefaultDepth = patternDepth;
            }
            if (inDeclaration && !declarationAssigned) declarationAssigned = true;
            objectLiteralAllowed = true;
        } else {
            objectLiteralAllowed = /[+\-*%!~&|^<>]/.test(ch);
        }
        resetIdentifier();
        i += 1;
    }
    return code;
}
function cutRequireBootstrap(code, searchFrom) {
    if (searchFrom === -1) return stripLeadingBraceStatement(code);
    const crlf = code.indexOf('()\r\n', searchFrom);
    const lf = code.indexOf('()\n', searchFrom);
    let endOfRequire = -1;
    if (crlf !== -1 && (lf === -1 || crlf < lf)) {
        endOfRequire = crlf;
    } else {
        endOfRequire = lf;
    }
    if (endOfRequire === -1) return stripLeadingBraceStatement(code);
    const newline = code.indexOf('\n', endOfRequire);
    return code.slice(newline + 1);
}

function frameScriptSource(code) {
    if (!code.trimStart().startsWith('<')) {
        try {
            parseScript(code);
            return code;
        } catch (error) {
            // Fall through to the compatibility rewrite for modern-only syntax.
        }
        const sanitized = combineParseableScripts([code]);
        return sanitized || code;
    }
    return combineParseableScripts(wu.extractInlineScripts(code));
}

function doFrame(name, cb, order, mainDir) {
    let moreInfo = order.includes("m");
    let wxsList = {};
    wu.get(name, code => {
        const scope = diagnostics.beginScope();
        const finish = result => {
            diagnostics.endScope(scope);
            diagnostics.attachScope(result, scope);
            cb(result);
        };
        try {
            // The nnm require-map object literal, `var nnm={<path>: <module fn>}`,
            // may reference top-level function declarations (np_%d); the registry
            // walk below resolves those from env.
            const oriCode = frameScriptSource(code);
            let json = '';
            const nnmIdx = oriCode.lastIndexOf('var nnm=');
            if (nnmIdx !== -1) {
                const jsonEnd = oriCode.indexOf('};', nnmIdx + 'var nnm='.length);
                if (jsonEnd !== -1) json = oriCode.slice(nnmIdx + 'var nnm='.length, jsonEnd + 1);
            }
            let rD = {}, rE = {}, rF = {}, requireInfo = {}, x = {};
            const topEnv = collectTopLevelFunctions(oriCode);
            let extracted = null;
            let extractionError = null;
            // First try the full bundle: WeChat 4.x wraps page modules in
            // immediately invoked functions whose returned bodies hold local
            // d_/e_/f_/x tables. The walker enters those wrappers structurally
            // instead of relying on text slicing boundaries.
            try {
                const full = extractWxmlRegistries(oriCode, topEnv);
                if (Object.keys(full.registries.e_).length > 0) extracted = full;
            } catch (err) {
                extractionError = err;
            }
            if (!extracted) {
                // Fallback for legacy bundles that need the nv_require
                // bootstrap and trailing path dispatcher sliced away. When a
                // marker is absent the whole file is kept; extractWxmlRegistries
                // tolerates the dispatcher instead of failing the extraction.
                let slicedCode = oriCode;
                const before = "\nvar nv_require=function(){var nnm=";
                const beforeIdx = oriCode.lastIndexOf(before);
                if (beforeIdx !== -1) slicedCode = slicedCode.slice(beforeIdx + before.length);
                const pathIdx = slicedCode.lastIndexOf("if(path&&e_[path]){");
                if (pathIdx !== -1) slicedCode = slicedCode.slice(0, pathIdx);
                // Cut through the nv_require IIFE invocation (`...}()`) so the
                // walk starts at the d_/e_/f_ assignments. The search starts after
                // the nnm map (offset by its length in the sliced code, or by its
                // absolute position when the bootstrap marker is absent) so that
                // a `()\n` inside a renderer body is never mistaken for the
                // invocation. Without an nnm map the data block is stripped instead.
                const searchFrom = beforeIdx !== -1
                    ? json.length + 1
                    : (nnmIdx !== -1 ? nnmIdx + json.length + 1 : -1);
                // String.prototype.search ignores a fromIndex argument; the helper
                // uses indexOf so the search really starts after the nnm map.
                slicedCode = cutRequireBootstrap(slicedCode, searchFrom);
                try {
                    extracted = extractWxmlRegistries(slicedCode, topEnv);
                    extractionError = null;
                } catch (err) {
                    extractionError = err;
                }
            }
            if (extracted) {
                rD = extracted.registries.d_;
                rE = extracted.registries.e_;
                rF = extracted.registries.f_;
                if (extracted.env.x && typeof extracted.env.x === 'object') x = extracted.env.x;
                if (json) {
                    try {
                        const wrapped = parseScript('(' + json + ')');
                        requireInfo = evaluateRegistryNode(wrapped.body[0].expression, '(' + json + ')', extracted.env) || {};
                    } catch (error) {
                        requireInfo = {};
                        diagnostics.partial('fallback.wxml.registry_parse_failed', `WXML static registry extraction failed: ${error.message}`, name);
                    }
                }
            } else {
                const message = extractionError ? extractionError.message : 'unknown extraction error';
                diagnostics.partial('fallback.wxml.registry_parse_failed', `WXML static registry extraction failed: ${message}`, name);
                console.error("WXML static extraction failed. WXML files might be missing. Error:", message);
            }
            let z = [];
            if (Object.keys(rE).length > 0) {
                try {
                    getZ(oriCode, value => { z = value; });
                } catch (error) {
                    diagnostics.partial('fallback.wxml.opcode_parse_failed', `Unable to statically recover WXML opcodes: ${error.message}`, name);
                }
            }
            let dir = mainDir || path.dirname(name), pF = [];
            for (let info in rF) if (rF[info] && rF[info].__staticFunction) {
                const safeInfo = relativeContained(dir, info, 'fallback.wxml.wxs_output_unsafe', name);
                if (!safeInfo) continue;
                const output = resolveContained(dir, safeInfo, 'fallback.wxml.wxs_output_unsafe', name);
                if (!output) continue;
                let ref = rF[info].returnValue;
                if (typeof ref !== 'string') continue;
                pF[ref] = safeInfo;
                if (requireInfo[ref] && typeof requireInfo[ref].toString === 'function') {
                    wu.save(output, doWxs(requireInfo[ref].toString(), safeInfo));
                }
            }
            for (let info in rF) if (rF[info] && typeof rF[info] == "object" && !rF[info].__staticFunction) {
                const safeInfo = relativeContained(dir, info, 'fallback.wxml.wxs_group_output_unsafe', name);
                if (!safeInfo) continue;
                const output = resolveContained(dir, safeInfo, 'fallback.wxml.wxs_group_output_unsafe', name);
                if (!output) continue;
                let res = [], now = rF[info];
                for (let deps in now) {
                    let ref = now[deps] && now[deps].__staticFunction ? now[deps].returnValue : undefined;
                    if (typeof ref !== 'string') continue;
                    const safeModuleName = String(deps).replace(/[&"<>]/g, character => ({'&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;'}[character]));
                    if (ref.includes(":") && requireInfo[ref] && typeof requireInfo[ref].toString === 'function') {
                        res.push("<wxs module=\"" + safeModuleName + "\">\n" + doWxs(requireInfo[ref].toString()) + "\n</wxs>");
                    } else if (pF[ref]) {
                        res.push("<wxs module=\"" + safeModuleName + "\" src=\"" + wu.toDir(pF[ref], safeInfo) + "\" />");
                    } else {
                        const reference = relativeContained(
                            dir,
                            packageJoin(safeInfo, ref.startsWith('./') ? ref.slice(2) : ref),
                            'fallback.wxml.wxs_reference_unsafe',
                            name
                        );
                        if (!reference) continue;
                        res.push("<wxs module=\"" + safeModuleName + "\" src=\"" + wu.toDir(reference, safeInfo) + "\" />");
                    }
                    wxsList[output] = res.join("\n");
                }
            }
            for (let entryName in rE) {
                const entry = rE[entryName];
                const renderer = entry && entry.f;
                if (!renderer || typeof renderer.toString !== 'function') continue;
                const output = resolveWxmlOutput(dir, entryName, name);
                if (!output) continue;
                const entryX = entry && Array.isArray(entry.__seewxXPool) ? entry.__seewxXPool : x;
                tryWxml(dir, output, renderer.toString(), z, entryX, rD[entryName] || {}, wxsList, moreInfo);
            }
            if (Object.keys(rE).length === 0) {
                diagnostics.partial('fallback.wxml.no_static_entries', 'No statically recoverable WXML renderer entries were found; runtime bundle was preserved.', name);
                // Signal an empty frame so the caller can fall back to another
                // renderer source (4.x main packages may ship a placeholder
                // page-frame.js with the real registry in app-wxss.js).
                finish({[name]: 4, empty: true});
                return;
            }
            finish({[name]: 4});
        } finally {
            diagnostics.endScope(scope);
        }
    });
}

module.exports = {
    doFrame: doFrame,
    resolveWxmlOutput,
    _internals: {
        createWxmlRecoveryContext,
        elemToString,
        evaluateRegistryNode,
        extractWxmlRegistries,
        flushWxmlRecoveryDiagnostics,
        isEventAttribute,
        sourceFunction,
        cutRequireBootstrap,
        stripLeadingBraceStatement,
        collectTopLevelFunctions,
        frameScriptSource
    }
};
if (require.main === module) {
    wu.commandExecute(doFrame, "Restore wxml files.\n\n<files...>\n\n<files...> restore wxml file from page-frame.html or app-wxss.js.");
}
