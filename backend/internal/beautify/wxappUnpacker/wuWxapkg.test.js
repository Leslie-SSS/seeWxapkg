const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const {dispatchFrameSources, frameCandidates, nextFrameCandidate} = require('./wuWxapkg.js');

const names = ['page-frame.html', 'page-frame.js', 'app-wxss.js'];

test('frame source selection is exhaustive over renderer file combinations', () => {
    for (let mask = 0; mask < 1 << names.length; mask++) {
        const present = new Set(names.filter((_, index) => mask & (1 << index)));
        const sources = frameCandidates('/pkg', (candidate) => present.has(path.basename(candidate)));
        const expected = names.filter((name) => present.has(name)).map((name) => '/pkg/' + name);
        assert.deepEqual(sources, expected);
    }
});

test('fallback occurs only for an empty source with a remaining candidate', () => {
    for (let mask = 0; mask < 1 << names.length; mask++) {
        const present = new Set(names.filter((_, index) => mask & (1 << index)));
        const sources = frameCandidates('/pkg', (candidate) => present.has(path.basename(candidate)));
        for (let index = 0; index < sources.length; index++) {
            assert.equal(nextFrameCandidate(sources, index, null), null);
            assert.equal(nextFrameCandidate(sources, index, {empty: false}), null);
            assert.equal(nextFrameCandidate(sources, index, {}), null);
            const expected = index + 1 < sources.length ? sources[index + 1] : null;
            assert.equal(nextFrameCandidate(sources, index, {empty: true}), expected);
        }
    }
});

test('frame dispatcher preserves production order and completion accounting', () => {
    for (let mask = 0; mask < 1 << names.length; mask++) {
        const present = new Set(names.filter((_, index) => mask & (1 << index)));
        const sources = frameCandidates('/pkg', (candidate) => present.has(path.basename(candidate)));
        if (sources.length === 0) continue;
        for (const empty of [false, true]) {
            const started = [];
            const completed = [];
            let beforeLoad = 0;
            dispatchFrameSources(
                sources,
                (source, done) => {
                    started.push(path.basename(source));
                    done({empty: empty && started.length === 1});
                },
                () => completed.push(started.length),
                () => beforeLoad++
            );
            const expected = [path.basename(sources[0])];
            if (empty && sources.length > 1) {
                expected.push(path.basename(sources[1]));
            }
            assert.deepEqual(started, expected);
            assert.deepEqual(completed, expected.map((_, index) => index + 1));
            assert.equal(beforeLoad, expected.length);
        }
    }
});

test('empty placeholder starts the next candidate before reporting completion', () => {
    const diagnostics = require('./wuDiagnostics.js');
    const sources = ['/pkg/page-frame.js', '/pkg/app-wxss.js'];
    const events = [];
    dispatchFrameSources(
        sources,
        (source, done) => {
            events.push('run:' + path.basename(source));
            const scope = diagnostics.beginScope();
            const result = {empty: source.endsWith('page-frame.js')};
            if (result.empty) {
                diagnostics.partial('test.placeholder_frame', 'placeholder', source);
            }
            diagnostics.endScope(scope);
            diagnostics.attachScope(result, scope);
            done(result);
        },
        (result) => {
            events.push('done:' + (result.empty ? 'page-frame.js' : 'app-wxss.js'));
            if (result.empty) {
                assert.equal(diagnostics.snapshot().diagnostics.some(item => item.code === 'test.placeholder_frame'), false);
            }
        },
        (source) => events.push('before:' + path.basename(source))
    );
    assert.deepEqual(events, [
        'before:page-frame.js',
        'run:page-frame.js',
        'before:app-wxss.js',
        'done:page-frame.js',
        'run:app-wxss.js',
        'done:app-wxss.js'
    ]);
});

test('addIO runs an idle callback instead of dropping it', () => {
    const wu = require('./wuLib.js');
    let calls = 0;
    wu.addIO(() => { calls += 1; });
    if (calls !== 1) throw new Error(`idle addIO callback ran ${calls} times`);
});


test('inline HTML script extraction respects quoted attributes and ignores empty external scripts', () => {
    const {extractInlineScripts} = require('./wuLib.js');
    assert.deepEqual(
        extractInlineScripts('<script data-x="a>b">var d_={};var e_={};</script>'),
        ['var d_={};var e_={};']
    );
    assert.deepEqual(extractInlineScripts('<script src="x.js"></script>'), []);
    assert.deepEqual(
        extractInlineScripts("<SCRIPT type='text/javascript'>var a=1;</SCRIPT ><script src=x></script><SCRIPT>var b=2;</SCRIPT>"),
        ['var a=1;', 'var b=2;']
    );
    assert.deepEqual(extractInlineScripts('<scripture>not a script</script>'), []);
    assert.deepEqual(extractInlineScripts('<script>a</script/>'), ['a']);
    assert.deepEqual(extractInlineScripts('<script>a</script x>'), ['a']);
    assert.deepEqual(
        extractInlineScripts('<script type="application/json">{"a":1}</script><script>var a=1;</script>'),
        ['var a=1;']
    );
    assert.deepEqual(
        extractInlineScripts('<script src="x.js">var ignored=1;</script><script type="text/template">tpl</script>'),
        []
    );
    assert.deepEqual(extractInlineScripts('<script data-type="application/json">var a=1;</script>'), ['var a=1;']);
    assert.deepEqual(extractInlineScripts('<script language="vbscript">x</script>'), []);
    assert.deepEqual(
        extractInlineScripts('<SCRIPT TYPE="text/javascript; charset=utf-8">var a=1;</SCRIPT>'),
        ['var a=1;']
    );
    assert.deepEqual(
        extractInlineScripts('<script type=text/javascript>var a=1;</script>'),
        ['var a=1;']
    );
    assert.deepEqual(
        extractInlineScripts('<script type=application/javascript;charset=utf-8>var a=1;</script>'),
        ['var a=1;']
    );
    assert.deepEqual(extractInlineScripts('<!-- <script>var decoy=1;</script> -->'), []);
    assert.deepEqual(extractInlineScripts('<div data-x="<script>var decoy=1;</script>"></div>'), []);
    assert.deepEqual(
        extractInlineScripts('<style><script>var decoy=1;</script></style><script>var real=1;</script>'),
        ['var real=1;']
    );
    assert.deepEqual(
        extractInlineScripts('<textarea><script>var decoy=1;</script></textarea><script>var real=1;</script>'),
        ['var real=1;']
    );
    assert.deepEqual(
        extractInlineScripts("abc</style a=x'>\n<script>var p=1;</script>"),
        ['var p=1;']
    );
    assert.deepEqual(
        extractInlineScripts('<noscript><script>var decoy=1;</script></noscript><script>var real=1;</script>'),
        ['var real=1;']
    );
    assert.deepEqual(
        extractInlineScripts('<template><script>var decoy=1;</script></template><script>var real=1;</script>'),
        ['var real=1;']
    );
    assert.deepEqual(
        extractInlineScripts('<template><template><script>var deep=1;</script></template><script>var decoy=1;</script></template><script>var real=1;</script>'),
        ['var real=1;']
    );
    assert.deepEqual(
        extractInlineScripts('<plaintext><script>var decoy=1;</script><script>var real=1;</script>'),
        []
    );
    assert.deepEqual(
        extractInlineScripts('<!--><script>var real=1;</script>'),
        ['var real=1;']
    );
    assert.deepEqual(
        extractInlineScripts('<!---><script>var real=1;</script>'),
        ['var real=1;']
    );
    assert.deepEqual(
        extractInlineScripts('<template><!--><script>var decoy=1;</script></template><script>var real=1;</script>'),
        ['var real=1;']
    );
    assert.deepEqual(
        extractInlineScripts('<template><div data-x="</template>"></div><script>var decoy=1;</script></template><script>var real=1;</script>'),
        ['var real=1;']
    );
    assert.deepEqual(
        extractInlineScripts('<template><div data-x="<template>"></div></template><script>var real=1;</script>'),
        ['var real=1;']
    );
    assert.deepEqual(extractInlineScripts('<script type="module">var real=1;</script>'), ['var real=1;']);
});

test('inline HTML script extraction stays linear on repeated unclosed tags', () => {
    const {extractInlineScripts} = require('./wuLib.js');
    const started = Date.now();
    assert.deepEqual(extractInlineScripts('<script'.repeat(50000)), []);
    assert.deepEqual(extractInlineScripts('<script>' + '</script '.repeat(50000)), []);
    assert.deepEqual(extractInlineScripts('<style>' + '</style '.repeat(50000)), []);
    assert.deepEqual(extractInlineScripts('<textarea>' + '</textarea '.repeat(50000)), []);
    assert.ok(Date.now() - started < 5000, 'extraction should not backtrack quadratically');
});
