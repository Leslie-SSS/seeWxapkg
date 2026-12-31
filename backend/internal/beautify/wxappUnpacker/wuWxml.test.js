const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {parseScript, staticEvaluate, walk} = require('./wuStatic.js');
const diagnostics = require('./wuDiagnostics.js');
const {doFrame, _internals} = require('./wuWxml.js');

const {collectTopLevelFunctions, cutRequireBootstrap, evaluateRegistryNode, extractWxmlRegistries, stripLeadingBraceStatement} = _internals;

// A WeChat 4.x-style page-frame bundle: wxs modules are bare top-level
// function declarations (np_%d) referenced by name from the nnm require-map
// and the f_ registry. The pre-fix code skipped the declarations and failed
// the whole extraction with "Unknown identifier: np_0".
function fourXBundle() {
    return [
        'function np_0(){var nv_module={nv_exports:{}};nv_module.nv_exports=({nv_msg:"hello"});return nv_module.nv_exports;}',
        'function np_1(){var nv_module={nv_exports:{}};nv_module.nv_exports=({nv_tag:"x"});return nv_module.nv_exports;}',
        'var nv_require=function(){var nnm={"p_utils/format.wxs":np_0,"p_utils/tag.wxs":np_1};var path="pages/index/index";return function(p){return nnm[p]}}()',
        'var d_={};',
        'd_["pages/index/index"]="pages/index/index.wxml";',
        'd_["pages/detail/index"]="pages/detail/index.wxml";',
        'var f_={};',
        'f_["utils/format.wxs"]=np_0;',
        'f_["utils/tag.wxs"]=np_1;',
        'var e_={};',
        'e_["pages/index/index"]=function(e,t,n){var v=e[0];n._n("view","",{});n._o(1)};',
        'if(path&&e_[path]){e_[path].call(null)}'
    ].join('\n');
}

test('extractWxmlRegistries registers np_%d declarations and resolves references', () => {
    const {env, registries} = extractWxmlRegistries(fourXBundle());
    assert.ok(env.np_0, 'np_0 must be registered from the function declaration');
    assert.ok(env.np_1, 'np_1 must be registered from the function declaration');
    assert.equal(typeof env.np_0.toString, 'function');
    assert.match(env.np_0.toString(), /function np_0\(\)/);

    assert.equal(registries.e_['pages/index/index'].__staticFunction, true, 'e_ renderer must be captured');
    assert.equal(registries.d_['pages/index/index'], 'pages/index/index.wxml');
    assert.equal(registries.f_['utils/format.wxs'].__staticFunction, true, 'f_ entry referencing np_0 must resolve');
});

test('nnm require-map referencing np_%d evaluates without crashing', () => {
    const {env} = extractWxmlRegistries(fourXBundle());
    // This is the exact expression that previously threw
    // "Unknown identifier: np_0" and failed the whole registry extraction.
    const wrapped = parseScript('({"p_utils/format.wxs":np_0,"p_utils/tag.wxs":np_1})');
    const requireInfo = evaluateRegistryNode(wrapped.body[0].expression, '{"p_utils/format.wxs":np_0}', env);
    assert.equal(typeof requireInfo['p_utils/format.wxs'].toString, 'function');
    assert.match(requireInfo['p_utils/format.wxs'].toString(), /function np_0\(\)/);
});

test('extractWxmlRegistries tolerates the trailing path dispatcher', () => {
    const code = [
        'var d_={};',
        'd_["a"]="a.wxml";',
        'var e_={"a":function(e,t,n){}};',
        'if(path&&e_[path]){e_[path].call(null)}'
    ].join('\n');
    const {registries} = extractWxmlRegistries(code);
    assert.ok(registries.e_.a, 'dispatcher must not fail extraction');
});

test('the nnm data block is stripped before registry parsing', () => {
    // When the nv_require IIFE invocation marker is unavailable, doFrame
    // strips the leading `{...}` require-map literal (unparseable at statement
    // position) before walking the registries.
    const code = [
        '{"p_utils/format.wxs":np_0,"p_utils/tag.wxs":np_1};',
        'function np_0(){return {}}',
        'var d_={"a":"a.wxml"};',
        'var e_={"a":function(e,t,n){}};'
    ].join('\n');
    const stripped = stripLeadingBraceStatement(code);
    assert.ok(!stripped.startsWith('{'), 'leading data block must be stripped');
    const {registries} = extractWxmlRegistries(stripped);
    assert.ok(registries.e_.a, 'registry walk must succeed after the strip');
});

test('a dynamic entry in an object-literal registry initializer does not fail extraction', () => {
    // `var e_ = {a: np_0, b: <dynamic>}` — entry "a" must survive even when
    // "b" cannot be statically evaluated; the whole extraction must not throw.
    const code = [
        'function np_0(){return {}}',
        'var d_={};',
        'd_["pages/index/index.wxml"]={};',
        'var e_={"pages/index/index.wxml":{f:function(e,t,n){var a=_v();return a;}, j:runtime_value}};'
    ].join('\n');
    const {registries} = extractWxmlRegistries(code);
    assert.ok(registries.e_['pages/index/index.wxml'].f, 'static entry must survive a dynamic sibling');
});

test('non-assignment expression statements between registry entries are tolerated', () => {
    // Real 4.x bundles interleave calls (e.g. renderer bootstrap) with the
    // d_/e_/f_ assignments; the walk must skip them, not fail the extraction.
    const code = [
        'var d_={};',
        'd_["pages/index/index.wxml"]={};',
        'bootstrapCall();',
        'var e_={};',
        'e_["pages/index/index.wxml"]={f:function(e,t,n){var a=_v();return a;}};',
        'register(e_, "pages/index/index.wxml");'
    ].join('\n');
    const {registries} = extractWxmlRegistries(code);
    assert.ok(registries.e_['pages/index/index.wxml'].f, 'registry must survive interleaved calls');
});

test('generated non-assignment statements preserve registry output without execution', () => {
    const expressions = [
        'bootstrapCall()',
        'void 0',
        '1 + 2',
        'globalThis.__wxmlStatementProbe++',
        '(() => { globalThis.__wxmlStatementProbe += 10 })()',
        '"renderer bootstrap"',
        'new Date()'
    ];
    const baseline = [
        'var d_={};',
        'd_["pages/a/index"]="pages/a/index.wxml";',
        'var e_={};',
        'e_["pages/a/index"]={f:function(e,t,n){var a=_v();return a;}};',
        'var f_={};',
        'f_["pages/a/index.wxs"]={value:1};'
    ].join('\n');
    const signature = (source) => {
        const {registries} = extractWxmlRegistries(source);
        return {
            d: registries.d_,
            e: Object.keys(registries.e_).sort(),
            f: Object.keys(registries.f_).sort()
        };
    };
    const expected = signature(baseline);
    globalThis.__wxmlStatementProbe = 0;
    try {
        for (let seed = 0; seed < 32; seed += 1) {
            const generated = Array.from({length: seed % (expressions.length + 1)}, (_, index) =>
                expressions[(seed + index * 3) % expressions.length]);
            const position = seed % (baseline.split('\n').length - 1) + 1;
            const statements = baseline.split('\n');
            statements.splice(position, 0, ...generated);
            const output = signature(statements.join('\n'));
            assert.deepEqual(output, expected, `seed=${seed}`);
        }
    } finally {
        assert.equal(globalThis.__wxmlStatementProbe, 0, 'registry extraction executed an interleaved expression');
        delete globalThis.__wxmlStatementProbe;
    }
});

test('the IIFE cut searches only after the nnm map', () => {
    // The nnm require-map value contains a `()\n` inside a function literal;
    // the IIFE invocation search must start after the map, never inside it.
    const code = [
        'var nv_require=function(){var nnm={"p_utils/msg.wxs":function(){return f()\n}};var path="";return function(p){return nnm[p]}}()',
        'var d_={};',
        'd_["pages/index/index.wxml"]={};',
        'var e_={};',
        'e_["pages/index/index.wxml"]={f:function(e,t,n){var a=_v();var c=_o(1);_(a,c);return a;}};',
        'if(path&&e_[path]){e_[path].call(null)}'
    ].join('\n');
    const before = '\nvar nv_require=function(){var nnm=';
    const beforeIdx = code.lastIndexOf(before);
    let sliced = code.slice(beforeIdx + before.length);
    const pathIdx = sliced.lastIndexOf('if(path&&e_[path]){');
    if (pathIdx !== -1) sliced = sliced.slice(0, pathIdx);
    const jsonEnd = sliced.indexOf('};');
    const searchFrom = jsonEnd + 2;
    const crlf = sliced.indexOf('()\r\n', searchFrom);
    const lf = sliced.indexOf('()\n', searchFrom);
    const endOfRequire = crlf !== -1 && (lf === -1 || crlf < lf) ? crlf : lf;
    // The only `()\n` after the map is the nv_require IIFE invocation.
    assert.notEqual(endOfRequire, -1);
    assert.ok(endOfRequire > searchFrom, 'search must skip the map-internal ()');
    const {registries} = extractWxmlRegistries(sliced.slice(sliced.indexOf('\n', endOfRequire) + 1), null);
    assert.ok(registries.e_['pages/index/index.wxml'].f, 'registry must survive the guarded cut');
});

test('generated require-bootstrap cuts preserve registries across line endings and decoys', () => {
    for (const newline of ['\n', '\r\n']) {
        for (let decoyCount = 0; decoyCount < 8; decoyCount += 1) {
            const decoys = Array.from({length: decoyCount}, (_, index) => `function decoy${index}(){return f${index}()${newline}}`).join('');
            const code = [
                `var nv_require=function(){var nnm={"p_utils/msg.wxs":function(){${decoys}return f()${newline}}};var path="";return function(p){return nnm[p]}}()`,
                'var d_={};',
                'd_["pages/index/index.wxml"]={};',
                'var e_={};',
                'e_["pages/index/index.wxml"]={f:function(e,t,n){var a=_v();return a;}};',
            ].join(newline);
            const mapEnd = code.indexOf('};') + 2;
            const searchFrom = mapEnd;
            const sliced = cutRequireBootstrap(code, searchFrom);
            assert.match(sliced, /var d_=/, `newline=${JSON.stringify(newline)} decoys=${decoyCount}`);
            assert.doesNotMatch(sliced, /var nv_require=/);
            const {registries} = extractWxmlRegistries(sliced);
            assert.ok(registries.e_['pages/index/index.wxml'].f, `registry missing for decoys=${decoyCount}`);
        }
    }
});

test('missing require marker strips only the leading brace statement', () => {
    const input = '{"metadata":{"decoy":"};"}};\nvar d_={};\nd_["a"]="a.wxml";';
    const output = cutRequireBootstrap(input, -1);
    assert.ok(output.startsWith('var d_='));
    assert.ok(output.includes('d_["a"]'));
});

test('stripLeadingBraceStatement tolerates strings and comments', () => {
    const code = '{"a": "};", "b": 1 /* } */};\nvar d_={"x":"x.wxml"};';
    const stripped = stripLeadingBraceStatement(code);
    assert.ok(stripped.startsWith('var d_'), 'brace counting must respect strings and comments');
});

test('generated leading object data blocks strip exactly one balanced statement', () => {
    for (let depth = 1; depth <= 8; depth += 1) {
        for (let suffix of ['', ';', ';;']) {
            const nested = Array.from({length: depth}, (_, index) =>
                `${'"k' + index + '":'.repeat(1)}${'{'.repeat(index)}"v};/* ${index} */"${'}'.repeat(index)}`
            ).join(',');
            const value = `{"depth":${depth},"payload":{"items":[${Array.from({length: depth}, (_, index) => JSON.stringify(`};\n${index}`)).join(',')}],"nested":{${nested}}}}`;
            const trailing = `${suffix}\n\tvar d_={};\nd_["page"]="page.wxml";`;
            const input = `${value}${trailing}`;
            const output = stripLeadingBraceStatement(input);
            const expected = trailing.replace(/^[;\s]*/, '');
            assert.equal(output, expected, `depth=${depth} suffix=${JSON.stringify(suffix)}`);
            assert.ok(output.startsWith('var d_='));
        }
    }
});

test('malformed leading brace blocks are preserved when their boundary is uncertain', () => {
    const malformed = [
        '{"a":"unterminated};\nvar d_={};',
        '{"a":1 /* unterminated };\nvar d_={};',
        '{"a":{"b":1};\nvar d_={};',
    ];
    for (const input of malformed) {
        assert.equal(stripLeadingBraceStatement(input), input);
    }
});

test('classic f_ = nv_require(...) entries keep working', () => {
    const code = [
        'function np_0(){var nv_module={nv_exports:{}};return nv_module.nv_exports;}',
        'var nv_require=function(){var nnm={"p_a/comm.wxs":np_0};return function(p){return nnm[p]}}()',
        "f_['a/comm.wxs'] = nv_require(\"p_a/comm.wxs\");",
        "f_['b/index.wxml'] = {};"
    ].join('\n');
    const {registries} = extractWxmlRegistries(code);
    const entry = registries.f_['a/comm.wxs'];
    assert.ok(entry && entry.__staticFunction, 'nv_require call must remain a static function entry');
    assert.equal(entry.returnValue, 'p_a/comm.wxs');
});

test('dynamic registry entries degrade gracefully instead of failing extraction', () => {
    const code = [
        'var d_={};',
        'd_["a"]="a.wxml";',
        'var e_={"a":not_declared_anywhere};',
        'e_["b"]={f:function(e,t,n){var a=_v();return a;}};'
    ].join('\n');
    const {registries} = extractWxmlRegistries(code);
    // The unresolvable "a" entry is skipped with a warning; the static "b"
    // entry and the d_ registry must survive.
    assert.ok(registries.e_.b, 'static member entries must survive dynamic siblings');
    assert.equal(registries.d_.a, 'a.wxml');
});

test('np_%d declarations before the nv_require bootstrap survive the doFrame slice', () => {
    // Some compiler layouts declare wxs modules BEFORE the nv_require
    // bootstrap that doFrame slices away. collectTopLevelFunctions runs
    // against the unsliced bundle; the walk receives its env as a baseline.
    const code = [
        '(function(z){var a=11;function Z(ops){z.push(ops)}',
        "Z([3,'index']);",
        "Z([3,'hello']);",
        '})(z);__WXML_GLOBAL__.ops_set.$gwx=z;',
        'function np_0(){var nv_module={nv_exports:{}};return nv_module.nv_exports;}',
        "var nv_require=function(){var nnm={'p_utils/msg.wxs':np_0};var path='';return function(p){return nnm[p]}}()",
        'var d_={};',
        'd_["pages/index/index"]={};',
        'var f_={};',
        'f_["utils/msg.wxs"]=np_0;',
        'var e_={};',
        'e_["pages/index/index"]={f:function(e,t,n){var a=_v();var b=_o(1);_(a,b);return a;}};',
        'if(path&&e_[path]){e_[path].call(null)}'
    ].join('\n');

    // Replicate the doFrame slice: nv_require bootstrap + dispatcher removed.
    const before = '\nvar nv_require=function(){var nnm=';
    const beforeIdx = code.lastIndexOf(before);
    let sliced = code.slice(beforeIdx + before.length);
    const pathIdx = sliced.lastIndexOf('if(path&&e_[path]){');
    if (pathIdx !== -1) sliced = sliced.slice(0, pathIdx);
    const endOfRequire = sliced.search(/\(\)(?:\r?\n)/);
    if (endOfRequire !== -1) {
        const newline = sliced.indexOf('\n', endOfRequire);
        sliced = sliced.slice(newline + 1);
    }

    const preEnv = collectTopLevelFunctions(code);
    assert.ok(preEnv.np_0, 'pre-registration must capture declarations outside the slice');
    const {env, registries} = extractWxmlRegistries(sliced, preEnv);
    assert.ok(env.np_0, 'walk must inherit the pre-registered functions');
    assert.equal(registries.e_['pages/index/index'].f.__staticFunction, true);
});

test('staticEvaluate resolves registered functions from env', () => {
    const {env} = extractWxmlRegistries(fourXBundle());
    assert.equal(staticEvaluate({type: 'Identifier', name: 'np_0'}, env), env.np_0);
});

test('bounded generated static ASTs never invoke embedded functions', () => {
    const expressions = [
        '1 + 2 * 3',
        '({safe: [1, 2, 3]}).safe[1]',
        'true ? `value-${4}` : 0',
        '({safe: 1})["safe"]',
        'missingIdentifier',
        'globalThis.__seewxFuzzMarker = 1',
        '(() => { globalThis.__seewxFuzzMarker = 2 })()',
    ];
    const operators = ['+', '-', '*', '===', '&&', '||', '??'];
    const values = ['0', '1', '2', 'true', 'false', '"safe"', 'undefined'];
    for (const left of values) {
        for (const operator of operators) {
            for (const right of values) {
                expressions.push(`${left} ${operator} ${right}`);
            }
        }
    }

    globalThis.__seewxFuzzMarker = 0;
    try {
        for (const source of expressions) {
            let ast;
            try {
                ast = parseScript(`(${source})`);
            } catch (error) {
                assert.ok(error instanceof Error);
                continue;
            }
            const expression = ast.body[0].expression.expression;
            try {
                const value = staticEvaluate(expression, Object.create(null));
                assert.ok(value === undefined || value === null || ['boolean', 'number', 'string', 'object'].includes(typeof value));
            } catch (error) {
                assert.ok(error instanceof Error);
            }
        }
    } finally {
        assert.equal(globalThis.__seewxFuzzMarker, 0, 'static evaluation executed package-derived code');
        delete globalThis.__seewxFuzzMarker;
    }
});

test('WeChat 4.x immediately invoked page modules contribute local registry tables', () => {
    const code = [
        'function np_0(){var nv_module={nv_exports:{}};return nv_module.nv_exports;}',
        'var pageA = (function (helper) {',
        '  return function (e, s, r, gg) {',
        '    var e_ = {};',
        '    if (typeof __WXML_GLOBAL__ !== "undefined") { e_ = __WXML_GLOBAL__.e_; }',
        '    var d_ = {};',
        '    var f_ = {};',
        '    var x = ["pages/a/index.wxml", "tpl/shared.wxml"];',
        '    function nv_require() { return {msg: np_0}; }',
        '    var m0 = function (e, t, n) { n._n("view", "", {}); return n; };',
        '    e_[x[0]] = {f: m0, j: null, i: null, ti: "", ic: ""};',
        '    d_[x[0]] = {};',
        '    f_["utils/msg.wxs"] = np_0;',
        '    if (path && e_[path]) { e_[path].call(null); }',
        '  };',
        '})(__WXML_GLOBAL__);',
        'var pageB = (function () { return function () {',
        '  var e_ = {}; var d_ = {}; var f_ = {};',
        '  var x = ["pages/b/index.wxml"];',
        '  var m1 = function (e, t, n) { n._n("text", "", {}); return n; };',
        '  e_[x[0]] = {f: m1};',
        '  d_[x[0]] = {};',
        '}})();',
    ].join('\n');
    const {registries} = extractWxmlRegistries(code);
    assert.deepEqual(Object.keys(registries.e_).sort(), ['pages/a/index.wxml', 'pages/b/index.wxml']);
    assert.deepEqual(registries.e_['pages/a/index.wxml'].__seewxXPool, ['pages/a/index.wxml', 'tpl/shared.wxml']);
    assert.deepEqual(registries.e_['pages/b/index.wxml'].__seewxXPool, ['pages/b/index.wxml']);
    assert.equal(registries.e_['pages/a/index.wxml'].f.__staticFunction, true);
    assert.deepEqual(Object.keys(registries.d_).sort(), ['pages/a/index.wxml', 'pages/b/index.wxml']);
    assert.equal(registries.f_['utils/msg.wxs'].__staticFunction, true);
});

test('module registry traversal ignores nested decoy helpers and never executes package code', () => {
    const code = [
        'var pageA = (function () { return function () {',
        '  var e_ = {}; var d_ = {}; var f_ = {};',
        '  var x = ["pages/real/index.wxml"];',
        '  function decoy() { e_["pages/decoy/index.wxml"] = {f: function(){}}; }',
        '  function shadowed(e_) { e_["pages/shadowed/index.wxml"] = {f: function(){}}; }',
        '  var renderer = function(){ return {}; };',
        '  e_[x[0]] = {f: renderer};',
        '  d_[x[0]] = {};',
        '}})();',
    ].join('\n');
    const {registries} = extractWxmlRegistries(code);
    assert.deepEqual(Object.keys(registries.e_), ['pages/real/index.wxml']);
});

test('empty frame candidate rollback removes only candidate-scoped diagnostics', () => {
    const diagnostics = require('./wuDiagnostics.js');
    const wuWxapkg = require('./wuWxapkg.js');
    const placeholderMarker = 'test.placeholder_frame';
    const unrelatedMarker = 'test.parallel_config_warning';
    return new Promise(resolve => {
        wuWxapkg.dispatchFrameSources(
            ['placeholder.js', 'real.js'],
            (source, done) => {
                if (source === 'placeholder.js') {
                    const scope = diagnostics.beginScope();
                    diagnostics.partial(placeholderMarker, 'placeholder has no renderer', source);
                    diagnostics.endScope(scope);
                    diagnostics.partial(unrelatedMarker, 'parallel config warning', 'app-config.json');
                    done(diagnostics.attachScope({empty: true}, scope));
                    return;
                }
                done({});
                resolve();
            },
            () => {}
        );
    }).then(() => {
        const report = diagnostics.snapshot();
        assert.equal(report.diagnostics.some(item => item.code === placeholderMarker), false);
        assert.equal(report.diagnostics.some(item => item.code === unrelatedMarker), true);
        assert.equal(report.status, 'partial');
    });
});


function runDoFrame(file) {
    const wu = require('./wuLib.js');
    return new Promise(resolve => {
        const originalLog = console.log;
        console.log = () => {};
        try {
            doFrame(file, result => {
                wu.addIO(() => {
                    console.log = originalLog;
                    resolve(result);
                });
            }, [], null);
        } catch (error) {
            console.log = originalLog;
            throw error;
        }
    });
}

function recoverableWxmlScript() {
    return [
        'var __WXML_GLOBAL__={ops_cached:{},ops_set:{},ops_init:{}};',
        'var z=__WXML_GLOBAL__.ops_set.$gwx_XC_0 || [];',
        'function gz$gwx_XC_0_1(){',
        'if( __WXML_GLOBAL__.ops_cached.$gwx_XC_0_1)return __WXML_GLOBAL__.ops_cached.$gwx_XC_0_1',
        '__WXML_GLOBAL__.ops_cached.$gwx_XC_0_1=[];',
        '(function(z){var a=11;function Z(ops){z.push(ops)}',
        "Z([3,'card']);",
        "Z([3,'hello']);",
        '})(__WXML_GLOBAL__.ops_cached.$gwx_XC_0_1);',
        'return __WXML_GLOBAL__.ops_cached.$gwx_XC_0_1}',
        'var d_={};',
        'd_["./pages/index/index.wxml"]={};',
        'var e_={};',
        'e_["./pages/index/index.wxml"]={f:function(e,s,r,gg){',
        'var z=gz$gwx_XC_0_1()',
        'var a=_v()',
        "var b=_n('view')",
        "_rz(z,b,'class',0,e,s,gg)",
        "var c=_n('text')",
        "var d=_oz(z,1,e,s,gg)",
        '_(b,c)',
        '_(c,d)',
        '_(a,b)',
        'return a',
        '}};',
        'if(path&&e_[path]){e_[path].call(null)}'
    ].join('\n');
}

test('page-frame.html inline scripts recover grouped opcodes and WXML', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxml-html-'));
    try {
        const script = recoverableWxmlScript();
        const frame = path.join(dir, 'page-frame.html');
        fs.writeFileSync(
            frame,
            `<!DOCTYPE html><html><head><script>var __wcc_version__=4</script><script type="application/json">{"ignored":true}</script><script>${script}</script></head><body></body></html>`
        );
        const before = diagnostics.snapshot().diagnostics.length;
        const result = await runDoFrame(frame);
        assert.equal(result.empty, undefined);
        const output = fs.readFileSync(path.join(dir, 'pages/index/index.wxml'), 'utf8');
        assert.match(output, /<view class="card">/);
        assert.match(output, /hello/);
        const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
        assert.equal(added.includes('fallback.wxml.registry_parse_failed'), false);
        assert.equal(added.includes('fallback.wxml.opcode_parse_failed'), false);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});


test('raw JavaScript stored in page-frame.html recovers WXML', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxml-raw-html-'));
    try {
        const frame = path.join(dir, 'page-frame.html');
        fs.writeFileSync(frame, recoverableWxmlScript());
        const before = diagnostics.snapshot().diagnostics.length;
        const result = await runDoFrame(frame);
        assert.equal(result.empty, undefined);
        const output = fs.readFileSync(path.join(dir, 'pages/index/index.wxml'), 'utf8');
        assert.match(output, /<view class="card">/);
        const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
        assert.equal(added.includes('fallback.wxml.no_static_entries'), false);
        assert.equal(added.includes('fallback.wxml.registry_parse_failed'), false);
        assert.equal(added.includes('fallback.wxml.opcode_parse_failed'), false);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

test('modern-syntax HTML script does not hide later WXML scripts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxml-modern-script-'));
    try {
        const frame = path.join(dir, 'page-frame.html');
        fs.writeFileSync(
            frame,
            `<!DOCTYPE html><html><head><script>window.__wcc_version__=4; const x = window?.x;</script><script>${recoverableWxmlScript()}</script></head><body></body></html>`
        );
        const before = diagnostics.snapshot().diagnostics.length;
        const result = await runDoFrame(frame);
        assert.equal(result.empty, undefined);
        const output = fs.readFileSync(path.join(dir, 'pages/index/index.wxml'), 'utf8');
        assert.match(output, /<view class="card">/);
        const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
        assert.equal(added.includes('fallback.wxml.registry_parse_failed'), false);
        assert.equal(added.includes('fallback.wxml.no_static_entries'), false);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

test('modern syntax and WXML registries in the same script still recover WXML', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxml-same-script-'));
    try {
        const frame = path.join(dir, 'page-frame.html');
        fs.writeFileSync(
            frame,
            `<!DOCTYPE html><html><head><script>window.__wcc_version__=4; const x = window?.x; ${recoverableWxmlScript()}</script></head><body></body></html>`
        );
        const before = diagnostics.snapshot().diagnostics.length;
        const result = await runDoFrame(frame);
        assert.equal(result.empty, undefined);
        const output = fs.readFileSync(path.join(dir, 'pages/index/index.wxml'), 'utf8');
        assert.match(output, /<view class="card">/);
        const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
        assert.equal(added.includes('fallback.wxml.registry_parse_failed'), false);
        assert.equal(added.includes('fallback.wxml.no_static_entries'), false);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

test('WXML dispatch falls back from an empty HTML frame to a sibling renderer bundle', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxml-html-sibling-'));
    const originalLog = console.log;
    try {
        fs.writeFileSync(
            path.join(dir, 'page-frame.html'),
            '<html><head><script src="page-frame.js"></script></head></html>'
        );
        fs.writeFileSync(path.join(dir, 'page-frame.js'), recoverableWxmlScript());
        const {frameCandidates, dispatchFrameSources} = require('./wuWxapkg.js');
        const sources = frameCandidates(dir);
        assert.deepEqual(sources.map(source => path.basename(source)), ['page-frame.html', 'page-frame.js']);
        console.log = () => {};
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('sibling WXML fallback timed out')), 2000);
            dispatchFrameSources(
                sources,
                (source, done) => doFrame(source, done, [], null),
                result => {
                    if (result && !result.empty) {
                        const wu = require('./wuLib.js');
                        wu.addIO(() => {
                            clearTimeout(timer);
                            resolve();
                        });
                    }
                }
            );
        });
        console.log = originalLog;
        const output = fs.readFileSync(path.join(dir, 'pages/index/index.wxml'), 'utf8');
        assert.match(output, /<view class="card">/);
        const report = diagnostics.snapshot();
        assert.equal(report.diagnostics.some(item => item.code === 'fallback.wxml.no_static_entries' && item.file.includes('page-frame.html')), false);
    } finally {
        console.log = originalLog;
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

test('HTML frames with only external scripts do not report JS parse failures', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxml-html-external-'));
    try {
        const frame = path.join(dir, 'page-frame.html');
        fs.writeFileSync(frame, '<html><head><script src="page-frame.js"></script></head></html>');
        const before = diagnostics.snapshot().diagnostics.length;
        const result = await runDoFrame(frame);
        assert.equal(result.empty, true);
        const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
        assert.equal(added.includes('fallback.wxml.no_static_entries'), true);
        assert.equal(added.includes('fallback.wxml.registry_parse_failed'), false);
        assert.equal(added.includes('fallback.wxml.opcode_parse_failed'), false);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

test('HTML frames without WXML registries report only the empty source diagnostic', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxml-html-empty-'));
    try {
        const script = "var __WXML_GLOBAL__={ops_cached:{},ops_set:{},ops_init:{}};setCssToHead(['.',[1],'body{color:red}']);";
        const frame = path.join(dir, 'page-frame.html');
        fs.writeFileSync(
            frame,
            `<!DOCTYPE html><html><head><script>var __wcc_version__=4</script><script>${script}</script></head><body></body></html>`
        );
        const before = diagnostics.snapshot().diagnostics.length;
        const result = await runDoFrame(frame);
        assert.equal(result.empty, true);
        const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
        assert.equal(added.includes('fallback.wxml.no_static_entries'), true);
        assert.equal(added.includes('fallback.wxml.registry_parse_failed'), false);
        assert.equal(added.includes('fallback.wxml.opcode_parse_failed'), false);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});


test('stripLeadingBraceStatement handles regex after control blocks and nested templates', () => {
    const cases = [
        '{ "./a.js": function(){ if(x){y()} /}/.test(z); } }\nvar rest=1;',
        '{ "./a.js": function(){ while(x){} /}/.test(z); } }\nvar rest=1;',
        '{ "./a.js": function(){ {x()} /}/.test(z); } }\nvar rest=1;',
        '{ "./a.js": function(){ if(x) /}/.test(z); } }\nvar rest=1;',
        '{ "./a.js": function(){ var s = `a${`}`}`; } }\nvar rest=1;',
        '{ "./a": function(){ return (1)/2; var x=/}/; } }\nvar rest=1;',
        '{ "./a": function(){ return (1)/2; // } \n } }\nvar rest=1;',
        '{ "./a": function(){ if (foo(a)) /}/.test(z); } }\nvar rest=1;',
        '{ "./a": function(){ if ((a) && b) /}/.test(z); } }\nvar rest=1;',
        '{ "./a": function(){ i++ / 2; function f(){ return 1 / 2; } } }\nvar rest=1;',
        '{ x = a+++ /}/.test(z); }\nvar rest=1;',
        '{ x = a--- /}/.test(z); }\nvar rest=1;',
        '{ x ++ / "/" / 1; return x; }\nvar rest=1;',
        '{ 变量++ / "/" / y; }\nvar rest=1;',
        '{ "./a.js": function(){ if (x === ")") /}/.test(z); } }\nvar rest=1;',
        '{ "./a.js": function(){ if (x.match(/[)]/)) /}/.test(z); } }\nvar rest=1;',
        '{ "./a": function(){ if (foo(function(){ if (x) /[)]/.test(y); })) /}/.test(z); } }\nvar rest=1;',
        '{ if /*c*/ (x) /}/.test(z); }\nvar rest=1;',
        '{ // if\n (x) / "/" / y; var s="}"; }\nvar rest=1;',
        '{ 𐊧++ / "/" / y; var s="}"; }\nvar rest=1;',
        '{ var yield = 8; x = yield / 2; if (a) { y = 1 / 3; } }\nvar rest=1;',
        '{ var await = 8; x = await / 2; if (a) { y = 1 / 3; } }\nvar rest=1;',
        '{ var of = 8; x = of / 2; if (a) { y = 1 / 3; } }\nvar rest=1;',
        '{ x. /*c*/ if(a) / 2; if (z) { y = 1 / 3; } }\nvar rest=1;',
        '{ x. /*c*/ return / 2; if (z) { y = 1 / 3; } }\nvar rest=1;',
        '{ async function f(){ for await (const x of y) /}/.test(x); } }\nvar rest=1;',
        '{ while (a) { break\n/}/.test(x); } }\nvar rest=1;',
        '{ x = {} / 2; if (a) { y = 1 / 3; } }\nvar rest=1;',
        '{ var s = `${/}/.test("`")}`; var t = "}"; }\nvar rest=1;',
        '{ var s = `${/`/.test(x)}` + `z`; var t = "}"; }\nvar rest=1;',
        '{ "./a.js": function(){ {x()} /}/.test(z); } }\nvar rest=1;',
        '{ switch(x){case 1: {foo()} /}/.test(z);} }\nvar rest=1;',
        '{ switch(x){default: {foo()} /}/.test(z);} }\nvar rest=1;',
        '{ lbl: {foo()} /}/.test(z); }\nvar rest=1;',
        '{ function f(){ return\n{foo()} /}/.test(z); } }\nvar rest=1;',
        '{ while (a) { break // c\n/}/.test(x); } }\nvar rest=1;',
        '{ while (a) { continue // c\n/}/.test(x); } }\nvar rest=1;',
        '{ outer: while (a) { break outer\n/}/.test(x); } }\nvar rest=1;',
        '{ for (const c of /}/.source) ; }\nvar rest=1;',
        '{ async function f(){ await /}/.test(x); } }\nvar rest=1;',
        '{ function* f(){ yield /}/.test(x); } }\nvar rest=1;',
        '{ var s = `${o.return / "/" / 2}`; var t = "}"; }\nvar rest=1;',
        '{ var r = a ?? b; lbl: {foo()} /}/.test(z); var t = "}"; }\nvar rest=1;',
        '{ var z = a ? {x:1} : {y:2} / "a/b" / 2; var t = "}"; }\nvar rest=1;',
        '{ var z = a ? (b) : {y:2} / "a/b" / 2; var t = "}"; }\nvar rest=1;',
        '{ var z = a ? b / 2 : {y:2} / "a/b" / 2; var t = "}"; }\nvar rest=1;',
        '{ var z = a ? b ? {x:1} : {y:2} : {z:3} / "a/b" / 2; var t = "}"; }\nvar rest=1;',
        '{ var z = o.return\n/ "a/b" / 2; var t = "}"; }\nvar rest=1;',
        '{ var a, await; var z = await / "a/b" / 2; }\nvar rest=1;',
        '{ var {a: await} = o; var z = await / "a/b" / 2; }\nvar rest=1;',
        '{ function f(await){ return await / "a/b" / 2; } }\nvar rest=1;',
        '{ function g(){ var await = 1; } async function f(){ await /}/.test(x); } var t = "}"; }\nvar rest=1;',
        '{ async function f(){ await {a:1} / "x/y"; } var t = "}"; }\nvar rest=1;',
        '{ function* f(){ yield {a:1} / "x/y"; } var t = "}"; }\nvar rest=1;',
        '{ for (var of = 1; of / "a/b" / 2 < 3; ) {} }\nvar rest=1;',
        '{ var s = `${o./*c*/return / "/" / 2}`; var t = "}"; }\nvar rest=1;',
        '{ var s = `${ {a:1} / "x/y" }`; var t = "}"; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(code), 'var rest=1;', code);
    }
    assert.equal(stripLeadingBraceStatement('`a${`{`}``;\nvar rest=1;'), '`a${`{`}``;\nvar rest=1;');
    assert.equal(
        stripLeadingBraceStatement('{ x.if(bar(a)) / 2; } var y=1/2; var rest=1;'),
        'var y=1/2; var rest=1;'
    );
});

test('stripLeadingBraceStatement skips regex literals containing braces', () => {
    const code = '{"p_a/reg.wxs":function(){var re=/[}]/;return re;}};\nvar d_={"a":"a.wxml"};\nvar e_={"a":function(e,t,n){}};';
    const stripped = stripLeadingBraceStatement(code);
    assert.equal(stripped, 'var d_={"a":"a.wxml"};\nvar e_={"a":function(e,t,n){}};');
    const extracted = extractWxmlRegistries(stripped, {});
    assert.deepEqual(Object.keys(extracted.registries.e_), ['a']);
});

test('stripLeadingBraceStatement handles modern arrows, async/generator scopes, methods, and template regex', () => {
    const cases = [
        '{ var f = () => 1; }\nvar rest=1;',
        '{ { let await = 1; } async function f(){ await /}/.test(x); } }\nvar rest=1;',
        '{ async function f(){ var o = {a:1, await:2}; await /}/.test(x); } }\nvar rest=1;',
        '{ async function f(a = obj.await){ await /}/.test(x); } }\nvar rest=1;',
        '{ try {} catch(await) {} async function f(){ await /}/.test(x); } }\nvar rest=1;',
        '{ var a = [1, await]; async function f(){ await /}/.test(x); } }\nvar rest=1;',
        '{ var await = 1; async function f(){ await /}/.test(x); } }\nvar rest=1;',
        '{ var yield = 1; function* g(){ yield /}/.test(x); } }\nvar rest=1;',
        '{ o.function(await); async function f(){ await /}/.test(x); } }\nvar rest=1;',
        '{ var o = { function: 1 }; foo(await); async function f(){ await /}/.test(x); } }\nvar rest=1;',
        '{ function f(await) /*c*/ { return await / "a/b" / 2; } async function g(){ await /}/.test(x); } }\nvar rest=1;',
        '{ var o = { m(await){ return await / "a/b" / 2; } }; }\nvar rest=1;',
        '{ class C { m(await){ return await / "a/b" / 2; } } }\nvar rest=1;',
        '{ var s = `${ (function(){ if (x) /}/.test(y); })() + `}` }`; }\nvar rest=1;',
        '{ var s = `${ (function(){ for (const x of /}/.source) {} return 1; })() + `}` }`; }\nvar rest=1;',
        '{"p_a/comm.wxs": function(){ var f = () => 1; }};\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(code), 'var rest=1;', code);
    }
});

test('round37: leading brace stripping preserves trailing unary statements and fallback scopes', () => {
    const parserCases = [
        ['{a:1}\n+ {}', '+ {}'],
        ['{a:1}\n/re/ + {}', '/re/ + {}'],
        ['{a:1}\n+ { valueOf(){ setCssToHead(x) } }', '+ { valueOf(){ setCssToHead(x) } }'],
        ['{ var s = `a${(()=>{ for (const x of /}/.source) {} return 1 })() + `}` }b`; }\nvar rest=1;', 'var rest=1;'],
    ];
    for (const [input, expected] of parserCases) {
        assert.equal(stripLeadingBraceStatement(input), expected, input);
    }
    const fallbackCases = [
        '{ var f = yield => { return 1; }; function* g(){ if (x) yield /}/.test(y); } }\nvar rest=1;',
        '{ var o = {a:1, await:2}; async function f(){ await /}/.test(x); } }\nvar rest=1;',
        '{ { let await = 1; } async function f(){ await /}/.test(x); } }\nvar rest=1;',
        '{ var o = { m(await){ return await / "a/b" / 2; } }; }\nvar rest=1;',
        '{ var s = `a${(()=>{ for (const x of /}/.source) {} return 1 })() + `}` }b`; }\nvar rest=1;',
        '{ var await = 1; async function f(){ await /}/.test(x); } }\nvar rest=1;',
        '{ var yield = 1; function* g(){ yield /}/.test(x); } }\nvar rest=1;',
        '{ async function f(a = obj.await){ await /}/.test(x); } }\nvar rest=1;',
        '{ try {} catch(await) {} async function f(){ await /}/.test(x); } }\nvar rest=1;',
    ];
    for (const code of fallbackCases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round38: template fallback tracks control blocks, classic for headers, and contextual keywords', () => {
    const cases = [
        '{ var s = `${(()=>{ if (x) {} /}/.test(z); return 1; })() + "`"}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ var of = 4; for (let i = 0; i < of / 2; i++) { } })()}`; var a = 1 / 2; }\nvar rest=1;',
        '{ var s = `${(async function(){ await /}/.test(x); })()}`; var a = 1 / 2; }\nvar rest=1;',
        '{ var s = `${(function*(){ yield /}/.test(x); })()}`; var a = 1 / 2; }\nvar rest=1;',
        '{ var s = `${(()=>{ var await = 4; return await / 2; })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round39: template fallback tracks multi-declarators, params, patterns, and for-await', () => {
    const cases = [
        '{ var s = `${(function(await){ return await / 2; })(4) / 3}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ var x = 1, await = 4; return await / 2; })() / 3}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ var {await} = o; return await / 2; })() / 3}`; }\nvar rest=1;',
        '{ var s = `${(async function(){ for await (const x of y) /}/.test(x); })()}`; var a = 1 / 2; }\nvar rest=1;',
        '{ var s = `${(()=>{ var await = 4; return await / 2; })() / 3}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
        assert.equal(stripLeadingBraceStatement(code), 'var rest=1;', code);
    }
});

test('round40: template fallback handles destructuring defaults, catch/for-of targets, and parameter defaults', () => {
    const cases = [
        '{ var s = `${(() => { const { a = 1, await } = o; return await / "a/b" / 2; })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { const [a = 1, await] = o; return await / "a/b" / 2; })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { for (const { a = 1, await } of xs) { return await / "a/b" / 2; } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { try {} catch(await) { return await / "a/b" / 2; } })()}`; }\nvar rest=1;',
        '{ var s = `${(function(){ for (await of xs) { return await / "a/b" / 2; } })()}`; }\nvar rest=1;',
        '{ var s = `${(async (a = { await: 1 }) => { await /}/.test(x); })(), `}`}`; }\nvar rest=1;',
        '{ var s = `${(async (a = { await() {} }) => { await /}/.test(x); })(), `}`}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round41: template fallback scopes function parameters and tracks await in parameter defaults', () => {
    const cases = [
        '{ var s = `${(function f(a = { x: await / 2 }){ return 1; })() / 3}`; }\nvar rest=1;',
        '{ var s = `${(function f({a = await / 2} = {}){ return 1; })() / 3}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ function f(a = { x: await / 2 }){ return 1; } return await / 2; })()}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ function f({a = await / 2} = {}){ return 1; } return await / 2; })()}`; }\nvar rest=1;',
        '{ var s = `${(function(await){})() + (async function(){ await /}/.test(x); })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
    for (const code of [
        '{ var { a = await / 2 } = o; return await / 2; }\nvar rest=1;',
        '{ var [ a = await / 2 ] = o; return await / 2; }\nvar rest=1;',
    ]) {
        assert.equal(stripLeadingBraceStatement(code), 'var rest=1;', code);
    }
});

test('round42: template fallback tracks async/generator body context across parameter defaults and scopes', () => {
    const cases = [
        '{ var s = `${(async function(){ if (x = await /"/.test(y)) {} })()}`; }\nvar rest=1;',
        '{ var s = `${(async function(){ foo(x = await /"/.test(y)); })()}`; }\nvar rest=1;',
        '{ var s = `${(function* g(){ if (x = yield /"/.test(y)) {} })()}`; }\nvar rest=1;',
        '{ var s = `${(function f(a = await / 2){ return 1; })() + (async function(){ await /"/.test(x); })()}`; }\nvar rest=1;',
        '{ var s = `${(async (a) => await /"/.test(x))()}`; }\nvar rest=1;',
        '{ var s = `${(async x => { await /"/.test(x); })()}`; }\nvar rest=1;',
        '{ var s = `${(async x => await /"/.test(x))()}`; }\nvar rest=1;',
        '{ var s = `${((a = await / 2) => 1)() + (async function(){ await /"/.test(x); })()}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ function f(await) /*c*/ {} return async function(){ await /"/.test(x); }; })()}`; }\nvar rest=1;',
        '{ var s = `${(await => /*c*/ {})() + (async function(){ await /"/.test(x); })()}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ { let await = 1; } return async function(){ await /"/.test(x); }; })()}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ for (const await of [1]) {} return async function(){ await /"/.test(x); }; })()}`; }\nvar rest=1;',
        '{ var s = `${(await => 1)() + (async function(){ await /"/.test(x); })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round43: template fallback tracks method contexts, ternary concise arrows, and nested concise arrows', () => {
    const cases = [
        '{ var s = `${({ async m(){ await /}/.test(x); } })() + `}`}`; }\nvar rest=1;',
        '{ var s = `${({ *m(){ yield /}/.test(x); } })() + `}`}`; }\nvar rest=1;',
        '{ var s = `${(class { async m(){ await /}/.test(x); } })}`; }\nvar rest=1;',
        '{ var s = `${(async function(){ var o = { m(){ return await / "a/b" / 2; } }; })()}`; }\nvar rest=1;',
        '{ var s = `${(async function(){ foo()\n{ await /\"/.test(x); } })()}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ var r = c ? async x => await /}/ : await / "a/b" / 2; return r; })()}`; }\nvar rest=1;',
        '{ var s = `${(async x => y => 1) + await / "a/b" / 2}`; }\nvar rest=1;',
        '{ var s = `${({ a: async x => y => 1 }) + await / "a/b" / 2}`; }\nvar rest=1;',
        '{ var s = `${f(async x => y => 1, await / "a/b" / 2)}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round44: template fallback handles modifier names, private/generator methods, and ternary contexts', () => {
    const cases = [
        '{ var s = `${({ async [m](){ await /}/.test(x); } })}`; }\nvar rest=1;',
        '{ var s = `${({ *[m](){ yield /}/.test(x); } })}`; }\nvar rest=1;',
        '{ var s = `${({ async "m"(){ await /}/.test(x); } })}`; }\nvar rest=1;',
        '{ var s = `${({ async 1(){ await /}/.test(x); } })}`; }\nvar rest=1;',
        '{ var s = `${({ async *[m](){ yield /}/.test(x); } })}`; }\nvar rest=1;',
        '{ var s = `${(class { async #m(){ await /}/.test(x); } })}`; }\nvar rest=1;',
        '{ var s = `${(class { *#m(){ yield /}/.test(x); } })}`; }\nvar rest=1;',
        '{ var s = `${(class { async *#m(){ yield /}/.test(x); } })}`; }\nvar rest=1;',
        '{ var s = `${(class { async\nm(){ await /}/.test(x); } })}`; }\nvar rest=1;',
        '{ var s = `${(class { get\nm(){ return /}/.test(x); } })}`; }\nvar rest=1;',
        '{ var s = `${(async function(){ var x = a * b; class C { async m(){ await /}/.test(x); } } })}`; }\nvar rest=1;',
        '{ var s = `${(async function(){ var x = a ** b; class C { async m(){ await /}/.test(x); } } })}`; }\nvar rest=1;',
        '{ var s = `${(async function(){ var r = c ? {m(){ return await /}/.test(x); }} : 0; })}`; }\nvar rest=1;',
        '{ var s = `${({ async [a ? b : c](){ await /}/.test(x); } })}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
        assert.equal(stripLeadingBraceStatement(code), 'var rest=1;', code);
    }
});

test('round45: template fallback keeps async/generator context across newline after star', () => {
    const cases = [
        '{ var s = `head${ ({ async *\n m(){ await /}/ } }) + "${" }tail`; }\nvar rest=1;',
        '{ var s = `head${ ({ *\n m(){ yield /}/ } }) + "${" }tail`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
        assert.equal(stripLeadingBraceStatement(`${code}\n@@@`), 'var rest=1;\n@@@', code);
    }
});

test('round46: template fallback treats class/function expression division as operator', () => {
    const cases = [
        '{ var s = `head${class {} / (() => { return 2 / 3; })() + `}`}tail`; }\nvar rest=1;',
        '{ var s = `head${function(){} / (() => { return 2 / 3; })() + `}`}tail`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round47: template fallback detects declarations after labels, cases, and ASI newlines', () => {
    const cases = [
        '{ var s = `${(()=>{ lbl: function f(){} /{/.test(z); })()}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ switch (x) { case 1: function f(){} /{/.test(z); } })()}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ let a = 1\n function f(){} /{/.test(z); })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round48: template fallback handles class keys, identifier ASI, and unicode line terminators', () => {
    const cases = [
        '{ var s = `${()=>{ var q={class:1}; var o={m(){ function f(){} /{/.test(z); }}; }}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ async\nfunction f(){}\n/{/.test(z); })()}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ let\nfunction f(){}\n/{/.test(z); })()}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ of\nfunction f(){}\n/{/.test(z); })()}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ x\u2028function f(){}\u2028/{/.test(z); })()}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ // c\u2028 })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round49: template fallback clears async modifier across unicode line terminators', () => {
    const code = '{ var s = `${(()=>{ async\u2028function f(){ return await / 2; var s = "/}"; } })()}`; }\nvar rest=1;';
    assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
});

test('round50: template fallback treats else/do blocks as statements', () => {
    const cases = [
        '{ var t = `${(() => { if (x) {} else {} /{/.test(z); })()}`; }\nvar rest=1;',
        '{ var t = `${(() => { do {} /{/.test(z); })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round51: template fallback allows yield line break before declaration', () => {
    const code = '{ var t = `${function* g(){ yield\nfunction f(){} /{/.test(x); }}`; }\nvar rest=1;';
    assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
});

test('round52: template fallback handles statement blocks and nested function parameter defaults', () => {
    const cases = [
        '{ var s = `${(()=>{ {a()} /{/.test(z); })()}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ lbl: {a()} /{/.test(z); })()}`; }\nvar rest=1;',
        '{ var s = `${(()=>{ switch(x){default: {a()} /{/.test(z);} })()}`; }\nvar rest=1;',
        '{ var s = `${(async function(){ function inner(a = await / 2){ var t = "a/"; return a; } })()}`; }\nvar rest=1;',
        '{ var s = `${(function*(){ function inner(a = yield / 2){ var t = "a/"; return a; } })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round53: template fallback resets plain method parameter context and treats for-of as non-ending', () => {
    const cases = [
        '{ var s = `${(() => { function* g(){ ({ m(a = yield / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ ({ m(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { function* g(){ class C { m(a = yield / 2){ var t = "a/"; } } } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { for (const x of\n{a:1} / 2) {} var t = "a/"; })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round54: template fallback handles string/computed method keys, comments, and nested parameter parens', () => {
    const cases = [
        '{ var s = `${(() => { async function f(){ ({ "m"(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ ({ [k](a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ ({ a: 1, // c\n m(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ function g(a = (await / 2)){ var t = "a/"; } } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ function g(a = h(await / 2)){ var t = "a/"; } } })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round55: template fallback ignores quoted/block-comment slashes and prefers inner function bodies', () => {
    const cases = [
        '{ var s = `${(() => { async function f(){ ({ a: "http://x",\n m(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ ({ a: 1 /* http://x */,\n m(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(a = (function(){ await / 2 })){ var t = "a/"; } })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round56: template fallback handles regex literals, static class methods, and ASI class fields', () => {
    const cases = [
        '{ var s = `${(() => { async function f(){ ({ re: /a\\//,\n m(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ ({ re: /"/, // real comment\n m(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ class C { static m(a = await / 2){ var t = "a/"; } } } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ class C { x = 1\n m(a = await / 2){ var t = "a/"; } } } })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round57: template fallback handles keyword properties, statement regexes, multiline templates, class edges, and arrow ASI', () => {
    const cases = [
        '{ var s = `${(() => { async function f(){ ({ a: x.in / 2, // comment\n m(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ ({ a: (function(){ if (flag) /a\\//.test(s); return 1; })(), // real comment\n m(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ ({ a: (function(){ if (flag) {} /a\\//.test(s); return 1; })(), // real comment\n m(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ ({ a: `line\n`, // comment\n m(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ class C { x = /re/\n m(a = await / 2){ var t = "a/"; } } } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ class C { x = a++\n m(a = await / 2){ var t = "a/"; } } } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ class C { #m(a = await / 2){ var t = "a/"; } } } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ class C { static *m(a = await / 2){ var t = "a/"; } } } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ const g = () => x\nawait /{/.test(y); } })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round58: template fallback handles static string/computed/numeric methods and arrow-regex fields', () => {
    const cases = [
        '{ var s = `${(() => { async function f(){ class C { static [foo]()\n { var await = 8; return await / 2 + "a/"; } } return C; } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ class C { static "m"()\n { var await = 8; return await / 2 + "a/"; } } return C; } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ class C { static 1()\n { var await = 8; return await / 2 + "a/"; } } return C; } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ class C { x = () => /a/\n m()\n { var await = 8; return await / 2 + "a/"; } } return C; } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ class C { x = () => /a/\n m(a = await / 2){ var t = "a/"; } } } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ class C { x = typeof /a/\n m(a = await / 2){ var t = "a/"; } } } })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round59: template fallback keeps sloppy static identifiers syntactic and allows newline after static', () => {
    const cases = [
        '{ var s = `${(() => { async function f(){ static`t`(await /}/); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ static[foo](await /}/); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ class C { static\n*m()\n{ var await = 8; return await / 2 + "a/"; } } return C; } })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round60: template fallback treats function declaration braces as blocks before regex literals', () => {
    const code = '{ var s = `${(() => { async function f(){ function g(){} /"/.test(x); ({ a: 1, // comment\nm(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;';
    assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};');
});

test('round62: template fallback handles class bodies, comments before bodies, and arrow block ASI', () => {
    const cases = [
        '{ var s = `${(() => { async function f(){ class C {} /"/.test(x); ({ a: 1, // comment\nm(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ function g() // c\n{} /"/.test(x); ({ a: 1, // comment\nm(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ const g = () => {}\n/"/.test(x); ({ a: 1, // comment\nm(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});

test('round65: template fallback keeps outer class header across nested class and arrow extends expressions', () => {
    const cases = [
        '{ var s = `${(() => { async function f(){ class C extends (class {})[0] {} /"/.test(x); ({ a: 1, // comment\nm(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
        '{ var s = `${(() => { async function f(){ class C extends (() => class {})() {} /"/.test(x); ({ a: 1, // comment\nm(a = await / 2){ var t = "a/"; } }); } })()}`; }\nvar rest=1;',
    ];
    for (const code of cases) {
        assert.equal(stripLeadingBraceStatement(`${code}\nexport {};`), 'var rest=1;\nexport {};', code);
    }
});
