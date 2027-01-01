const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const csstree = require('css-tree');

const wu = require('./wxappUnpacker/wuLib.js');
const diagnostics = require('./wxappUnpacker/wuDiagnostics.js');
const {doWxss, _internals} = require('./wxappUnpacker/wuWxss.js');

function runWxss(directory) {
  return new Promise(resolve => {
    doWxss(directory, () => wu.addIO(resolve));
  });
}

function listFiles(directory, extension, output = []) {
  for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) listFiles(filename, extension, output);
    else if (entry.isFile() && filename.endsWith(extension)) output.push(filename);
  }
  return output;
}

test('4.x shared stylesheet extraction ignores dynamic, dead, nested, and shadowed decoys', () => {
  let executed = 0;
  globalThis.__seewxWxssProbe = () => {
    executed += 1;
    return ['.executed{display:block}'];
  };

  try {
    const table = _internals.extractStaticStylesheetData([
      'globalThis.__seewxWxssProbe();',
      'var shared = shared || {};',
      "if (false) shared['./dead.wxss']=['.dead{}'];",
      "if (unknownFlag) shared['./unknown.wxss']=['.unknown{}'];",
      "shared['./dynamic.wxss']=globalThis.__seewxWxssProbe();",
      "function nested(){shared['./nested.wxss']=['.nested{}'];var _C=shared}",
      "{let shared={};shared['./block-shadowed.wxss']=['.block-shadowed{}'];}",
      "if (!shared.hasOwnProperty('./real.wxss')) shared['./real.wxss']=['.',[1],'real{color:red}'];",
      'var setCssToHead = function(){',
      '  var _C = shared;',
      "  function shadowed(){var _C={'./shadowed.wxss':['.shadowed{}']};}",
      "  if(false){var _C={'./branch.wxss':['.branch{}']};}",
      '  return _C;',
      '};',
    ].join('\n'));

    assert.equal(executed, 0);
    assert.deepEqual(Object.keys(table), ['./real.wxss']);
    assert.deepEqual(table['./real.wxss'], ['.', [1], 'real{color:red}']);
    assert.equal(Object.prototype.hasOwnProperty.call(table, './dead.wxss'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(table, './dynamic.wxss'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(table, './nested.wxss'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(table, './shadowed.wxss'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(table, './block-shadowed.wxss'), false);
  } finally {
    delete globalThis.__seewxWxssProbe;
  }
});

test('string stylesheet keys produce deterministic traversal-safe base filenames', () => {
  assert.equal(_internals.baseStylesheetName(12), '12.wxss');
  assert.equal(_internals.baseStylesheetName('12'), '12.wxss');
  const filename = _internals.baseStylesheetName('./styles/order-common.wxss');
  assert.match(filename, /^shared-[a-f0-9]{16}\.wxss$/);
  assert.equal(filename, _internals.baseStylesheetName('./styles/order-common.wxss'));
  assert.equal(path.basename(filename), filename);
  assert.doesNotMatch(filename.slice(0, -'.wxss'.length), /[/\\.]/);
});

test('4.x shared WXSS is recovered without path selectors, execution, parser failures, or import recursion', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-4x.'));
  let executed = 0;
  globalThis.__seewxWxssProbe = () => {
    executed += 1;
  };

  const commonKey = './styles/order-common.wxss';
  const selfKey = './styles/self-cycle.wxss';
  const cycleAKey = './styles/cycle-a.wxss';
  const cycleBKey = './styles/cycle-b.wxss';
  const frame = [
    '<!doctype html><html><body><script type="application/json">{"ignored":true}</script><script>',
    'window.__wcc_version__=4;',
    'globalThis.__seewxWxssProbe();',
    'var __COMMON_STYLESHEETS__=__COMMON_STYLESHEETS__||{};',
    `if(!__COMMON_STYLESHEETS__.hasOwnProperty(${JSON.stringify(commonKey)}))__COMMON_STYLESHEETS__[${JSON.stringify(commonKey)}]=[".",[1],"confirm-page{color:#c00}"];`,
    `if(!__COMMON_STYLESHEETS__.hasOwnProperty(${JSON.stringify(selfKey)}))__COMMON_STYLESHEETS__[${JSON.stringify(selfKey)}]=[[2,${JSON.stringify(selfKey)}]];`,
    `if(!__COMMON_STYLESHEETS__.hasOwnProperty(${JSON.stringify(cycleAKey)}))__COMMON_STYLESHEETS__[${JSON.stringify(cycleAKey)}]=[[2,${JSON.stringify(cycleBKey)}]];`,
    `if(!__COMMON_STYLESHEETS__.hasOwnProperty(${JSON.stringify(cycleBKey)}))__COMMON_STYLESHEETS__[${JSON.stringify(cycleBKey)}]=[[2,${JSON.stringify(cycleAKey)}]];`,
    'var setCssToHead = function(file, _xcInvalid, info){var _C=__COMMON_STYLESHEETS__;return file;};',
    'var __wxAppCode__={};',
    `__wxAppCode__['pages/a/index.wxss']=setCssToHead([[2,${JSON.stringify(commonKey)}],".",[1],"local-a{margin:",[0,2],"}"]);`,
    `__wxAppCode__['pages/b/index.wxss']=setCssToHead([[2,${JSON.stringify(commonKey)}],".",[1],"local-b{padding:",[0,4],"}"]);`,
    `__wxAppCode__['pages/missing/index.wxss']=setCssToHead([[2,"./styles/missing.wxss"],".",[1],"missing-page{display:block}"]);`,
    `__wxAppCode__['pages/self/index.wxss']=setCssToHead([[2,${JSON.stringify(selfKey)}]]);`,
    `__wxAppCode__['pages/two/index.wxss']=setCssToHead([[2,${JSON.stringify(cycleAKey)}]]);`,
    '</script></body></html>',
  ].join('\n');
  fs.writeFileSync(path.join(directory, 'page-frame.html'), frame);

  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    await runWxss(directory);

    assert.equal(executed, 0);
    const wxssFiles = listFiles(directory, '.wxss');
    const baseFiles = wxssFiles.filter(filename => filename.includes(`${path.sep}__wuBaseWxss__${path.sep}`));
    assert.equal(baseFiles.length, 1, JSON.stringify(wxssFiles));

    const baseCss = fs.readFileSync(baseFiles[0], 'utf8');
    const pageA = fs.readFileSync(path.join(directory, 'pages/a/index.wxss'), 'utf8');
    const pageB = fs.readFileSync(path.join(directory, 'pages/b/index.wxss'), 'utf8');
    const missing = fs.readFileSync(path.join(directory, 'pages/missing/index.wxss'), 'utf8');
    const selfCycle = fs.readFileSync(path.join(directory, 'pages/self/index.wxss'), 'utf8');
    const twoNodeCycle = fs.readFileSync(path.join(directory, 'pages/two/index.wxss'), 'utf8');
    const allCss = wxssFiles.map(filename => fs.readFileSync(filename, 'utf8')).join('\n');

    assert.match(baseCss, /\.confirm-page\s*\{/);
    assert.match(pageA, /@import/);
    assert.match(pageA, /\.local-a\s*\{/);
    assert.match(pageB, /@import/);
    assert.match(pageB, /\.local-b\s*\{/);
    assert.match(missing, /Unresolved static WXSS import omitted/);
    assert.match(missing, /\.missing-page\s*\{/);
    assert.match(selfCycle, /Cyclic static WXSS import omitted/);
    assert.match(twoNodeCycle, /Cyclic static WXSS import omitted/);
    assert.doesNotMatch(allCss, /\.\/styles\/[^\s{]+\s*\{/);

    for (const filename of wxssFiles) {
      assert.doesNotThrow(() => csstree.parse(fs.readFileSync(filename, 'utf8')), filename);
    }

    const report = diagnostics.snapshot();
    assert.equal(report.diagnostics.some(item => item.code === 'fallback.wxss.data_parse_failed'), false);
    assert.ok(report.diagnostics.some(item => item.code === 'fallback.wxss.unresolved_import'));
    assert.ok(report.diagnostics.some(item => item.code === 'fallback.wxss.import_cycle'));
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    delete globalThis.__seewxWxssProbe;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('nested 4.x setCssToHead with an empty __COMMON_STYLESHEETS__ table is not a parse failure', () => {
  const table = _internals.extractStaticStylesheetData([
    'var page = (function () { return function () {',
    '  var __COMMON_STYLESHEETS__ = __COMMON_STYLESHEETS__ || {};',
    '  var setCssToHead = function(file, _xcInvalid, info) { var _C = __COMMON_STYLESHEETS__; return _C; };',
    '  var __wxAppCode__ = {};',
    '  __wxAppCode__["pages/a/index.wxss"] = setCssToHead([".", [1], "local{a:b}"]);',
    '}; })();',
  ].join('\n'));
  assert.equal(Object.keys(table).length, 0);
});

test('nested 4.x shared stylesheet assignments populate the common table', () => {
  const table = _internals.extractStaticStylesheetData([
    'var __COMMON_STYLESHEETS__ = __COMMON_STYLESHEETS__ || {};',
    'if (!__COMMON_STYLESHEETS__.hasOwnProperty("./common.wxss")) __COMMON_STYLESHEETS__["./common.wxss"] = [".", [1], "common{a:b}"];',
    'var setCssToHead = function(file, _xcInvalid, info) { var _C = __COMMON_STYLESHEETS__; return _C; };',
    'var __wxAppCode__ = {};',
    '__wxAppCode__["pages/a/index.wxss"] = setCssToHead([[2, "./common.wxss"]]);',
  ].join('\n'));
  assert.deepEqual(Object.keys(table), ['./common.wxss']);
  assert.deepEqual(table['./common.wxss'], ['.', [1], 'common{a:b}']);
});


test('uncalled decoy functions do not suppress the missing shared WXSS table failure', () => {
  assert.throws(
    () => _internals.extractStaticStylesheetData('function decoy(){ var __COMMON_STYLESHEETS__ = {}; }'),
    /No statically recoverable _C stylesheet table was found/
  );
  assert.throws(
    () => _internals.extractStaticStylesheetData('var decoy = function(){ var __COMMON_STYLESHEETS__ = {}; };'),
    /No statically recoverable _C stylesheet table was found/
  );
});

test('wrapped 4.x shared stylesheet table is recovered through immediate module wrappers', () => {
  const table = _internals.extractStaticStylesheetData([
    'var page = (function () {',
    '  return function () {',
    '    var __COMMON_STYLESHEETS__ = __COMMON_STYLESHEETS__ || {};',
    '    if (!__COMMON_STYLESHEETS__.hasOwnProperty("./common.wxss")) {',
    '      __COMMON_STYLESHEETS__["./common.wxss"] = [".", [1], "shared{color:blue}"];',
    '    }',
    '  };',
    '})();',
  ].join('\n'));
  assert.deepEqual(Object.keys(table), ['./common.wxss']);
  assert.deepEqual(table['./common.wxss'], ['.', [1], 'shared{color:blue}']);
});

test('dynamic branches inside wrapped modules do not populate shared WXSS', () => {
  const table = _internals.extractStaticStylesheetData([
    'var __COMMON_STYLESHEETS__ = __COMMON_STYLESHEETS__ || {};',
    '(function () {',
    '  if (unknownFlag) {',
    '    __COMMON_STYLESHEETS__["./decoy.wxss"] = [".", [1], "decoy{}"];',
    '  }',
    '})();',
  ].join('\n'));
  assert.equal(Object.keys(table).length, 0);
});

test('wrapped 4.x shared table supports aliases, multiple wrappers, and arrow IIFEs', () => {
  const table = _internals.extractStaticStylesheetData([
    '(function () {',
    '  var __COMMON_STYLESHEETS__ = __COMMON_STYLESHEETS__ || {};',
    '  var alias = __COMMON_STYLESHEETS__;',
    '  alias["./alias.wxss"] = [".", [1], "alias{}"];',
    '})();',
    '(function () {',
    '  var __COMMON_STYLESHEETS__ = {};',
    '  __COMMON_STYLESHEETS__["./first.wxss"] = [".", [1], "first{}"];',
    '})();',
    '(function () {',
    '  var __COMMON_STYLESHEETS__ = {};',
    '  __COMMON_STYLESHEETS__["./second.wxss"] = [".", [1], "second{}"];',
    '})();',
    '(() => {',
    '  var __COMMON_STYLESHEETS__ = __COMMON_STYLESHEETS__ || {};',
    '  __COMMON_STYLESHEETS__["./arrow.wxss"] = [".", [1], "arrow{}"];',
    '})();',
  ].join('\n'));
  assert.deepEqual(Object.keys(table).sort(), ['./alias.wxss', './arrow.wxss', './first.wxss', './second.wxss']);
});

test('wrapped WXSS alias names do not leak into later module wrappers', () => {
  const table = _internals.extractStaticStylesheetData([
    '(function () {',
    '  var __COMMON_STYLESHEETS__ = __COMMON_STYLESHEETS__ || {};',
    '  var t = __COMMON_STYLESHEETS__;',
    '  t["./real.wxss"] = [".", [1], "real{}"];',
    '})();',
    '(function () {',
    '  var t = {};',
    '  t["./decoy.wxss"] = [".", [1], "decoy{}"];',
    '})();',
  ].join('\n'));
  assert.deepEqual(Object.keys(table), ['./real.wxss']);
});

test('local WXSS alias reassignment stops writing to the shared table', () => {
  const table = _internals.extractStaticStylesheetData([
    '(function () {',
    '  var __COMMON_STYLESHEETS__ = __COMMON_STYLESHEETS__ || {};',
    '  var t = __COMMON_STYLESHEETS__;',
    '  t = {};',
    '  t["./decoy.wxss"] = [".", [1], "decoy{}"];',
    '  __COMMON_STYLESHEETS__["./real.wxss"] = [".", [1], "real{}"];',
    '})();',
  ].join('\n'));
  assert.deepEqual(Object.keys(table), ['./real.wxss']);
});

test('block-scoped WXSS aliases do not leak past their block', () => {
  const table = _internals.extractStaticStylesheetData([
    'var __COMMON_STYLESHEETS__ = {};',
    '{',
    '  let t = __COMMON_STYLESHEETS__;',
    '  t["./in-block.wxss"] = [".", [1], "in-block{}"];',
    '}',
    'var t = {};',
    't["./decoy.wxss"] = [".", [1], "decoy{}"];',
  ].join('\n'));
  assert.deepEqual(Object.keys(table), ['./in-block.wxss']);
});

test('block-scoped WXSS aliases shadow outer aliases and var aliases stay function-scoped', () => {
  const table = _internals.extractStaticStylesheetData([
    'var __COMMON_STYLESHEETS__ = {};',
    'var alias = __COMMON_STYLESHEETS__;',
    '{',
    '  let alias = {};',
    '  alias["./shadowed.wxss"] = [".", [1], "shadowed{}"];',
    '}',
    'alias["./outer.wxss"] = [".", [1], "outer{}"];',
    '{',
    '  var hoisted = __COMMON_STYLESHEETS__;',
    '}',
    'hoisted["./hoisted.wxss"] = [".", [1], "hoisted{}"];',
  ].join('\n'));
  assert.deepEqual(Object.keys(table).sort(), ['./hoisted.wxss', './outer.wxss']);
});

test('dead-branch __COMMON_STYLESHEETS__ declarations do not suppress missing table failure', () => {
  assert.throws(
    () => _internals.extractStaticStylesheetData('if (false) { var __COMMON_STYLESHEETS__ = {}; }'),
    /No statically recoverable _C stylesheet table was found/
  );
  const table = _internals.extractStaticStylesheetData('if (true) { var __COMMON_STYLESHEETS__ = {}; }');
  assert.equal(Object.keys(table).length, 0);
  const alternate = _internals.extractStaticStylesheetData('if (false) {} else { var __COMMON_STYLESHEETS__ = {}; }');
  assert.equal(Object.keys(alternate).length, 0);
});

test('populated common table is merged into an existing empty _C table', () => {
  const table = _internals.extractStaticStylesheetData([
    'var _C = {};',
    'var setCssToHead = function(file){ return _C; };',
    '(function () {',
    '  var __COMMON_STYLESHEETS__ = {};',
    '  __COMMON_STYLESHEETS__["./a.wxss"] = [".", [1], "a{}"];',
    '})();',
  ].join('\n'));
  assert.deepEqual(Object.keys(table), ['./a.wxss']);
  assert.deepEqual(table['./a.wxss'], ['.', [1], 'a{}']);
});

test('nested at-rules in recovered WXSS remain parseable', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-nested-at-'));
  const nestedCss = [
    '@media screen and (min-width:480px){',
    '.a{left:10px}',
    '@-webkit-keyframes dot0{to{left:14px;-webkit-transform:scale(1,1);transform:scale(1,1)}}',
    '@keyframes dot0{to{left:14px}}',
    '@media (prefers-reduced-motion:no-preference){',
    '@supports (-webkit-background-clip:text){.b{color:red}}',
    '}',
    '}',
  ].join('');
  const frame = [
    '<!doctype html><html><body><script>',
    'window.__wcc_version__=4;',
    'var __COMMON_STYLESHEETS__=__COMMON_STYLESHEETS__||{};',
    `__COMMON_STYLESHEETS__['./nested.wxss']=['.',[1],${JSON.stringify(nestedCss)}];`,
    'var setCssToHead=function(file,_xcInvalid,info){var _C=__COMMON_STYLESHEETS__;return file;};',
    'var __wxAppCode__={};',
    `__wxAppCode__['pages/a/index.wxss']=setCssToHead([[2,'./nested.wxss'],'.',[1],'page-a{color:red}']);`,
    '</script></body></html>',
  ].join('\n');
  fs.writeFileSync(path.join(directory, 'page-frame.html'), frame);
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const wxssFiles = listFiles(directory, '.wxss');
    assert.ok(wxssFiles.length > 0);
    const combined = wxssFiles.map(filename => fs.readFileSync(filename, 'utf8')).join('\n');
    for (const filename of wxssFiles) {
      assert.doesNotThrow(() => csstree.parse(fs.readFileSync(filename, 'utf8')), filename);
    }
    assert.match(combined, /@-webkit-keyframes/);
    assert.match(combined, /@supports/);
    assert.doesNotMatch(combined, /@\s{2,}(?:media|supports|-webkit-keyframes|keyframes)/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('HTML frame with only external scripts reports that no stylesheet data was readable', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-html-external-'));
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    '<html><head><script src="page-frame.js"></script></head></html>'
  );
  const before = diagnostics.snapshot().diagnostics.length;
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
    assert.equal(added.includes('fallback.wxss.static_parse_failed'), true);
    assert.equal(added.includes('fallback.wxss.data_parse_failed'), false);
    assert.equal(listFiles(directory, '.wxss').length, 0);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('external-script HTML frame falls back to sibling app-wxss.js styles', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-html-fallback-'));
  fs.mkdirSync(path.join(directory, 'pages', 'a'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    '<html><head><script src="page-frame.js"></script></head></html>'
  );
  fs.writeFileSync(
    path.join(directory, 'app-wxss.js'),
    [
      'var _C = {};',
      'var setCssToHead = function(file, _xcInvalid, info) { return file; };',
      'var __wxAppCode__ = {};',
      '__wxAppCode__["pages/a/index.wxss"] = setCssToHead([".", [1], "page-a{color:red}"], undefined, {path: "./pages/a/index.wxss"});',
    ].join('\n')
  );
  const before = diagnostics.snapshot().diagnostics.length;
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
    assert.equal(added.includes('fallback.wxss.static_parse_failed'), false);
    assert.equal(added.includes('fallback.wxss.data_parse_failed'), false);
    const css = fs.readFileSync(path.join(directory, 'pages', 'a', 'index.wxss'), 'utf8');
    assert.match(css, /page-a\s*\{/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});


test('raw JavaScript stored in page-frame.html recovers WXSS', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-raw-html-'));
  fs.mkdirSync(path.join(directory, 'pages', 'a'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    [
      'var _C = {};',
      'var setCssToHead = function(file, _xcInvalid, info) { return file; };',
      'var __wxAppCode__ = {};',
      '__wxAppCode__["pages/a/index.wxss"] = setCssToHead([".", [1], "page-a{color:red}"], undefined, {path: "./pages/a/index.wxss"});',
    ].join('\n')
  );
  const before = diagnostics.snapshot().diagnostics.length;
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
    assert.equal(added.includes('fallback.wxss.static_parse_failed'), false);
    assert.equal(added.includes('fallback.wxss.data_parse_failed'), false);
    const css = fs.readFileSync(path.join(directory, 'pages', 'a', 'index.wxss'), 'utf8');
    assert.match(css, /page-a\s*\{/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('mixed version-shell HTML frame falls back to sibling app-wxss.js styles', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-mixed-shell-'));
  fs.mkdirSync(path.join(directory, 'pages', 'b'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    '<html><head><script>window.__wcc_version__=4;</script><script src="app-wxss.js"></script></head></html>'
  );
  fs.writeFileSync(
    path.join(directory, 'app-wxss.js'),
    [
      'var _C = {};',
      'var setCssToHead = function(file, _xcInvalid, info) { return file; };',
      'var __wxAppCode__ = {};',
      '__wxAppCode__["pages/b/index.wxss"] = setCssToHead([".", [1], "page-b{color:blue}"], undefined, {path: "./pages/b/index.wxss"});',
    ].join('\n')
  );
  const before = diagnostics.snapshot().diagnostics.length;
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
    assert.equal(added.includes('fallback.wxss.static_parse_failed'), false);
    assert.equal(added.includes('fallback.wxss.data_parse_failed'), false);
    const css = fs.readFileSync(path.join(directory, 'pages', 'b', 'index.wxss'), 'utf8');
    assert.match(css, /page-b\s*\{/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('empty static-table HTML shells fall back to sibling app-wxss.js styles', async () => {
  const shells = [
    '<html><head><script>window.__wcc_version__=4;var __COMMON_STYLESHEETS__=__COMMON_STYLESHEETS__||{};</script><script src="app-wxss.js"></script></head></html>',
    '<html><head><script>window.__wcc_version__=4;var _C={};</script><script src="app-wxss.js"></script></head></html>',
    '<html><head><script>window.__wcc_version__=4;(function(){var __COMMON_STYLESHEETS__=__COMMON_STYLESHEETS__||{};})();</script><script src="app-wxss.js"></script></head></html>',
  ];
  for (const [index, shell] of shells.entries()) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-empty-shell-'));
    fs.mkdirSync(path.join(directory, 'pages', 'c'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'page-frame.html'), shell);
    fs.writeFileSync(
      path.join(directory, 'app-wxss.js'),
      [
        'var __COMMON_STYLESHEETS__ = {"./unused.wxss": [".", [1], "unused{color:red}"]};',
        'var setCssToHead = function(file, _xcInvalid, info) { var _C = __COMMON_STYLESHEETS__; return file; };',
        'var __wxAppCode__ = {};',
        '__wxAppCode__["pages/c/index.wxss"] = setCssToHead([".", [1], "page-c{color:blue}"], undefined, {path: "./pages/c/index.wxss"});',
      ].join('\n')
    );
    const before = diagnostics.snapshot().diagnostics.length;
    const originalLog = console.log;
    const originalWarn = console.warn;
    console.log = () => {};
    console.warn = () => {};
    try {
      await runWxss(directory);
      const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
      assert.equal(added.includes('fallback.wxss.static_parse_failed'), false, `shell ${index}`);
      assert.equal(added.includes('fallback.wxss.data_parse_failed'), false, `shell ${index}`);
      const css = fs.readFileSync(path.join(directory, 'pages', 'c', 'index.wxss'), 'utf8');
      assert.match(css, /page-c\s*\{/, `shell ${index}`);
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});


test('unusable shell style data and uncalled helpers fall back to sibling app-wxss.js', async () => {
  const shells = [
    '<html><head><script>window.__wcc_version__=4;var _C={"./unused.wxss":[]};</script><script src="app-wxss.js"></script></head></html>',
    '<html><head><script>window.__wcc_version__=4;var _C={"./unused.wxss":null};</script><script src="app-wxss.js"></script></head></html>',
    '<html><head><script>window.__wcc_version__=4;var _C={};function unused(){setCssToHead([".",[1],"decoy{color:red}"]);}</script><script src="app-wxss.js"></script></head></html>',
  ];
  for (const [index, shell] of shells.entries()) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-unusable-shell-'));
    fs.mkdirSync(path.join(directory, 'pages', 'c'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'page-frame.html'), shell);
    fs.writeFileSync(
      path.join(directory, 'app-wxss.js'),
      [
        'var _C = {};',
        'var setCssToHead = function(file, _xcInvalid, info) { return file; };',
        'var __wxAppCode__ = {};',
        '__wxAppCode__["pages/c/index.wxss"] = setCssToHead([".", [1], "page-c{color:blue}"], undefined, {path: "./pages/c/index.wxss"});',
      ].join('\n')
    );
    const before = diagnostics.snapshot().diagnostics.length;
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
      assert.equal(added.includes('fallback.wxss.data_parse_failed'), false, `shell ${index}`);
      const css = fs.readFileSync(path.join(directory, 'pages', 'c', 'index.wxss'), 'utf8');
      assert.match(css, /page-c\s*\{/, `shell ${index}`);
      assert.doesNotMatch(css, /decoy/, `shell ${index}`);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('HTML page styles without a static table survive when a sibling is present', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-no-table-html-'));
  fs.mkdirSync(path.join(directory, 'pages', 'c'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    [
      '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};',
      '__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"page-c{color:blue}"]);',
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join('')
  );
  fs.writeFileSync(
    path.join(directory, 'app-wxss.js'),
    [
      'var _C = {};',
      'var setCssToHead = function(file, _xcInvalid, info) { return file; };',
      'var __wxAppCode__ = {};',
    ].join('\n')
  );
  const before = diagnostics.snapshot().diagnostics.length;
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
    assert.equal(added.includes('fallback.wxss.data_parse_failed'), false);
    const css = fs.readFileSync(path.join(directory, 'pages', 'c', 'index.wxss'), 'utf8');
    assert.match(css, /page-c\s*\{/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('reachable function and .call styles survive while dead branches fall back', async () => {
  const cases = [
    {
      name: 'dead-branch',
      frame: '<html><head><script>window.__wcc_version__=4;if(false){var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);}</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'hoisted-function',
      frame: '<html><head><script>window.__wcc_version__=4;init();function init(){var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"page-c{color:blue}"]);}</script><script src="app-wxss.js"></script></head></html>',
      expect: /page-c/,
      reject: /sibling/,
    },
    {
      name: 'dot-call-iife',
      frame: '<html><head><script>window.__wcc_version__=4;(function(){var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"page-c{color:blue}"]);}).call(this);</script><script src="app-wxss.js"></script></head></html>',
      expect: /page-c/,
      reject: /sibling/,
    },
    {
      name: 'logical-dead-branch',
      frame: '<html><head><script>window.__wcc_version__=4;false&&(__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]));</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'parameter-empty-payload',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};var styles=[".",[1],"decoy{color:red}"];function apply(styles){__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);}apply([]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'iife-parameter-payload',
      frame: '<html><head><script>window.__wcc_version__=4;(function(styles){var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);})([".",[1],"page-c{color:blue}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /page-c/,
      reject: /sibling/,
    },
    {
      name: 'assigned-style-payload',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};var styles;styles=[".",[1],"page-c{color:blue}"];__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /page-c/,
      reject: /sibling/,
    },
    {
      name: 'call-parameter-payload',
      frame: '<html><head><script>window.__wcc_version__=4;(function(styles){var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);}).call(this,[".",[1],"page-c{color:blue}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /page-c/,
      reject: /sibling/,
    },
    {
      name: 'scoped-local-payload',
      frame: '<html><head><script>window.__wcc_version__=4;function outer(){var styles=[".",[1],"page-c{color:blue}"];var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);}outer();function untouched(){var styles=[];}</script><script src="app-wxss.js"></script></head></html>',
      expect: /page-c/,
      reject: /sibling/,
    },
    {
      name: 'repeated-helper-invocation',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};function apply(styles){__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);}apply([]);apply([".",[1],"page-c{color:blue}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /page-c/,
      reject: /sibling/,
    },
    {
      name: 'dead-function-declaration',
      frame: '<html><head><script>window.__wcc_version__=4;if(false){function decoy(){var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);}}decoy();</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'nested-function-shadowing',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};function apply(){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{color:blue}"]);}function outer(){function apply(){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);}}outer();apply();</script><script src="app-wxss.js"></script></head></html>',
      expect: /real/,
      reject: /decoy|sibling/,
    },
    {
      name: 'unknown-style-argument',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};function getRuntimeStyles(){return [".",[1],"real{color:blue}"];}var styles=getRuntimeStyles();var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /Unresolved static WXSS import|real/,
      forbidDiagnostic: 'fallback.wxss.unresolved_import',
    },
    {
      name: 'default-parameter-with-unknown-argument',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};function getRuntimeStyles(){return [".",[1],"real{color:blue}"];}function apply(styles=[".",[1],"default{color:red}"]){var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);}apply(getRuntimeStyles());</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /default/,
    },
    {
      name: 'block-let-shadowing',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var styles=[".",[1],"real{color:blue}"];{let styles=[".",[1],"decoy{color:red}"];}var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /real/,
      reject: /decoy/,
    },
    {
      name: 'outer-variable-assignment',
      frame: '<html><head><script>window.__wcc_version__=4;var styles;function init(){styles=[".",[1],"page-c{color:blue}"];}init();var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /page-c/,
      reject: /sibling/,
    },
    {
      name: 'parameter-shadows-function',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};function apply(){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);}function wrapper(apply){apply();}wrapper(function(){});</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'reassigned-function-binding',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};function apply(){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);}apply=function(){};apply();</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'shadowed-setCssToHead',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};(function(setCssToHead){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);})(function(){});</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'spread-argument-binding',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};var extra=[1,2];function apply(a,styles){__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);}apply(...extra,[".",[1],"decoy{color:red}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'zero-argument-apply-default',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};function apply(styles=[".",[1],"real{color:blue}"]){__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);}apply.apply(null);</script><script src="app-wxss.js"></script></head></html>',
      expect: /real/,
      reject: /sibling/,
    },
    {
      name: 'modern-or-assignment',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};var styles=[".",[1],"real{color:blue}"];styles||=[".",[1],"decoy{color:red}"];__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /real/,
      reject: /decoy|sibling/,
    },
    {
      name: 'modern-nullish-operator',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};var flag=0;var styles=flag??[".",[1],"decoy{color:red}"];__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'modern-optional-chain-with-regex',
      frame: '<html><head><script>window.__wcc_version__=4;var re=/[\'"]/;const x=window?.x;var _C={};var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{color:blue}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /real/,
      reject: /sibling/,
    },
    {
      name: 'modern-optional-chain-in-template',
      frame: '<html><head><script>window.__wcc_version__=4;const s=`${window?.x}`;var _C={};var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{color:blue}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /real/,
      reject: /sibling/,
    },
    {
      name: 'ternary-with-number-token',
      frame: '<html><head><script>window.__wcc_version__=4;var y=cond?.5:2;const z=window?.x;var _C={};var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{color:blue}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /real/,
      reject: /sibling/,
    },
    {
      name: 'modern-object-literal-brace-sanitization',
      frame: '<html><head><script>window.__wcc_version__=4;var cfg={x:window?.x}.x;var _C={};var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{color:blue}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /real/,
      reject: /sibling/,
    },
    {
      name: 'unknown-spread-preserves-earlier-parameter',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};function apply(styles,extra){__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);}apply([".",[1],"real{color:blue}"],...unknownList);</script><script src="app-wxss.js"></script></head></html>',
      expect: /real/,
      reject: /sibling/,
    },
    {
      name: 'setCssToHead-apply-marker',
      frame: '<html><head><script>window.__wcc_version__=4;var payload=[".",[1],"real{color:blue}"];__wxAppCode__["pages/c/index.wxss"]=setCssToHead.apply(null,[payload]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /real/,
      reject: /sibling/,
    },
    {
      name: 'setCssToHead-call-marker',
      frame: '<html><head><script>window.__wcc_version__=4;var payload=[".",[1],"real{color:blue}"];__wxAppCode__["pages/c/index.wxss"]=setCssToHead.call(null,payload);</script><script src="app-wxss.js"></script></head></html>',
      expect: /real/,
      reject: /sibling/,
    },
    {
      name: 'inline-function-reassignment-keeps-later-call',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};var apply=function(){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{color:blue}"]);};apply();apply=function(){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"second{color:red}"]);};apply();</script><script src="app-wxss.js"></script></head></html>',
      expect: /real[\s\S]*second/,
      reject: /sibling|decoy/,
    },
    {
      name: 'root-reassigned-marker-is-not-trusted',
      frame: '<html><head><script>window.__wcc_version__=4;var setCssToHead=function(f){return f;};var __wxAppCode__={};setCssToHead=function(){};__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy|real/,
    },
    {
      name: 'catch-parameter-shadows-marker',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};try{throw undefined;}catch(setCssToHead){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);}</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy|real/,
    },
    {
      name: 'return-expression-style-call',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};function apply(){return __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{color:blue}"]);}apply();</script><script src="app-wxss.js"></script></head></html>',
      expect: /real/,
      reject: /sibling/,
    },
    {
      name: 'throw-expression-style-call',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};function apply(){throw __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{color:blue}"]);}try{apply();}catch(error){}</script><script src="app-wxss.js"></script></head></html>',
      expect: /real/,
      reject: /sibling/,
    },
    {
      name: 'unknown-leading-spread-shifts-following-argument',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};function apply(a,styles){__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);}apply(...unknownList,[".",[1],"decoy{color:red}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy|real/,
    },
    {
      name: 'function-destructured-marker-param',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};function apply({setCssToHead}){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);}apply({setCssToHead:function(){}});</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy|real/,
    },
    {
      name: 'catch-destructured-marker-param',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};try{throw {setCssToHead:function(){}};}catch({setCssToHead}){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);}</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy|real/,
    },
    {
      name: 'let-destructured-marker-binding',
      frame: '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};let {setCssToHead}={setCssToHead:function(){}};__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy|real/,
    },
    {
      name: 'unbound-root-marker-assignment-invalidates',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};setCssToHead=function(f){return f;};var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy|real/,
    },
    {
      name: 'destructured-root-marker-assignment-invalidates',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};({setCssToHead}={setCssToHead:function(f){return f;}});__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy|real/,
    },
    {
      name: 'statically-false-loop-is-unreachable',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};while(false){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);}</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'catch-after-return-is-unreachable',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};function f(){try{return;}catch(e){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);}}f();</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'finally-return-makes-following-unreachable',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};function f(){try{return;}finally{}__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);}f();</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'for-loop-let-binding-does-not-leak',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};var styles=[".",[1],"real{color:blue}"];for(let styles=[".",[1],"decoy{color:red}"];false;){}__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /real/,
      reject: /decoy/,
    },
    {
      name: 'conditional-branch-assignment-not-definite',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};var styles=[".",[1],"real{color:blue}"];if(globalThis.flag){styles=[".",[1],"decoy{color:red}"];}__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /real/,
      reject: /decoy/,
    },
    {
      name: 'if-else-assignment-never-keeps-last-branch',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};if(flag){styles=[".",[1],"a{color:red}"];}else{styles=[".",[1],"b{color:red}"];}__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /\.(?:a|b)\{/,
    },
    {
      name: 'import-only-shell-falls-back-to-sibling',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead([[2,"./shared.wxss"]]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /Unresolved static WXSS import/,
    },
    {
      name: 'empty-table-import-entry-falls-back-to-sibling',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={"./unused.wxss":[]};var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead([[2,"./unused.wxss"]]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /Unresolved static WXSS import/,
    },
    {
      name: 'parenthesized-modern-condition-not-definite',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={"./a.wxss":[".",[1],"base{}"]};var setCssToHead=function(f){return f;};var __wxAppCode__={};if ((1 || 0) && window?.flag) { _C["./a.wxss"] = [".", [1], "fake{}"]; }__wxAppCode__["pages/c/index.wxss"]=setCssToHead([[2,"./a.wxss"]]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.base\{\}/,
      reject: /fake|sibling/,
    },
    {
      name: 'parenthesized-modern-return-keeps-function',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};function emit(){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{}"]);return (window?.x);}emit();</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.real\{\}/,
      reject: /sibling/,
    },
    {
      name: 'modern-control-flow-header-recovers-page-style',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};if(window?.flag){console.log(1);}__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.real\{\}/,
      reject: /sibling/,
    },
    {
      name: 'unknown-branch-restores-marker-invalidation',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};if(window.flag){setCssToHead=function(){};}else{setCssToHead=function(){};}__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.real\{\}/,
      reject: /sibling/,
    },
    {
      name: 'dynamic-appcode-entry-does-not-leak-into-app-wxss',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};var name=window.someName;__wxAppCode__[name]=setCssToHead([".",[1],"mystery{}"]);__wxAppCode__["decoy.js"]=setCssToHead([".",[1],"decoy{}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /mystery|decoy/,
    },
    {
      name: 'unknown-if-mixed-terminals-stop-loop-body',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};for(var i=0;i<3;i++){ if(window.flag){continue;} else {break;} __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"dead{}"]); }</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /dead/,
    },
    {
      name: 'stacked-labels-continue-outer-runs-all-iterations',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};a: b: for(var i=0;i<2;i++){ __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"i"+i+"{}"]); if(i===0) continue a; }</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.i0\{\}\.i1\{\}/,
      reject: /sibling/,
    },
    {
      name: 'labeled-break-exits-outer-loop-before-unreachable-rules',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};outer: for(var i=0;i<3;i++){ for(var j=0;j<3;j++){ if(j===1) break outer; __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"i"+i+"j"+j+"{}"]); } }</script><script src="app-wxss.js"></script></head></html>',
      expect: /^\.i0j0\{\}$/,
      reject: /i0j1|i1j0|i2j0|sibling/,
    },
    {
      name: 'labeled-loop-modern-syntax-preserved',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};outer: for(var i=0;i<1;i++){ if(window?.flag){} __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"x{}"]);}</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.x\{\}/,
      reject: /sibling/,
    },
    {
      name: 'speculative-loop-does-not-exhaust-real-cache',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};function f(i){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"n"+i+"{}"]);} if(window.flag){for(var i=0;i<100;i++){f(i);}} f(999);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.n999\{\}/,
      reject: /sibling/,
    },
    {
      name: 'speculative-recursive-call-graph-is-bounded',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};if (external) { function fib(n) { if (n <= 1) return 1; return fib(n - 1) + fib(n - 1); } fib(unknown); } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.real\{\}/,
      reject: /sibling/,
    },
    {
      name: 'unknown-if-breaking-both-branches-exits-loop',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};for (var k of ["a"]) { if (window.x) { break; } else { break; } } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.real\{\}/,
      reject: /sibling/,
    },
    {
      name: 'speculative-function-call-does-not-poison-cache',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};function emit(){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{}"]);} if(window.flag){emit();} emit();</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.real\{\}/,
      reject: /sibling/,
    },
    {
      name: 'for-in-array-binds-property-keys',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};for (var k in ["x","y"]) { __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],k+"{}"]); }</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.0\{\}\.1\{\}/,
      reject: /\.x\{|sibling/,
    },
    {
      name: 'while-unknown-body-write-invalidated',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};var i=0; while(window.flag){i++;} __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"w"+i+"{}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /w\d/,
    },
    {
      name: 'logical-assignment-updates-static-value',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};var color="red";color&&="blue";__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],color+"{}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.blue\{\}/,
      reject: /\.red\{|sibling/,
    },
    {
      name: 'known-bounded-loop-over-cap-terminates-normally',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};function f(){var i=0;while(i<100){i++;}__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{}"]);}f();</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.real\{\}/,
      reject: /sibling/,
    },
    {
      name: 'speculative-for-update-does-not-leak-state',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};for (var i=0; window.flag; i++) {} __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"w"+i+"{}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /w\d/,
    },
    {
      name: 'for-of-known-array-iterates-all-elements',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};var n=0;for (var x of ["a","b"]) { n++; }__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"n"+n+"{}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.n2\{\}/,
      reject: /\.n1\{|sibling/,
    },
    {
      name: 'switch-dynamic-earlier-case-is-uncertain',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};switch(1){case unknown(): __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{}"]); break; case 1: __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{}"]); break;}</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy|real/,
    },
    {
      name: 'unknown-branch-lexical-let-does-not-invalidate-outer',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};var key="./pages/c/index.wxss";if(unknown){let key="./decoy.wxss";}__wxAppCode__[key]=setCssToHead([".",[1],"real{}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.real\{\}/,
      reject: /sibling/,
    },
    {
      name: 'while-break-stops-before-unreachable-body-code',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};var styles=[".",[1],"real{}"]; while(true){break; styles=[".",[1],"decoy{}"];} __wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.real\{\}/,
      reject: /decoy|sibling/,
    },
    {
      name: 'for-known-two-iterations-final-state',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};var styles=[".",[1],"real{}"];for(var i=0;i<2;i++){styles=[".",[1],"iter"+i+"{}"];}__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.iter1\{\}/,
      reject: /iter0|real|sibling/,
    },
    {
      name: 'finally-throw-reaches-guaranteed-catch',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};try{try{throw 0;}finally{throw 1;}}catch(e){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"caught{}"]);}</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.caught\{\}/,
      reject: /sibling/,
    },
    {
      name: 'for-of-var-loop-variable-not-undefined',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};for(var x of ["a"]){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],x+"{}"]);}</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.a\{\}/,
      reject: /undefined|sibling/,
    },
    {
      name: 'certain-throw-catch-style-recovered',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};try { throw 0; } catch(e) { __wxAppCode__["pages/c/index.wxss"] = setCssToHead([".",[1],"catch{}"]); }</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.catch\{\}/,
      reject: /sibling/,
    },
    {
      name: 'for-of-known-nonempty-body-assignment-definite',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};var styles=[".",[1],"real{}"];for (const x of ["a"]) { styles=[".",[1],"loop{}"]; }__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.loop\{\}/,
      reject: /real|sibling/,
    },
    {
      name: 'lexical-for-var-body-declaration-scoped-outside-loop',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};var styles=[".",[1],"real{}"];for (let i=0;i<1;i++) { var styles=[".",[1],"lexvar{}"]; }__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.lexvar\{\}/,
      reject: /real|sibling/,
    },
    {
      name: 'compound-assignment-updates-dynamic-registry-key',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};var key="pages/c/index";key+=".wxss";__wxAppCode__[key]=setCssToHead([".",[1],"real{}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.real\{\}/,
      reject: /sibling/,
    },
    {
      name: 'update-expression-updates-dynamic-registry-key',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};var n=0;n++;var target=n===1?"pages/c/index.wxss":"pages/c/wrong.wxss";__wxAppCode__[target]=setCssToHead([".",[1],"v1{}"]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.v1\{\}/,
      reject: /sibling/,
    },
    {
      name: 'unknown-branch-style-call-does-not-leak',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};if(window.flag){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{}"]);}else{__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"other{}"]);}</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy|other/,
    },
    {
      name: 'unknown-logical-style-call-does-not-leak',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};window.flag && (__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{}"]));</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'unknown-switch-and-loop-style-calls-do-not-leak',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};switch(unknown){case 1:__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{}"]);break;}while(window.flag){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"other{}"]);break;}</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy|other/,
    },
    {
      name: 'unknown-branch-restores-container-mutation',
      frame: '<html><head><script>window.__wcc_version__=4;var arr=[".",[1],"base{}"];if(unknownFlag){arr[2]="decoy{}";}var setCssToHead=function(f){return f;};var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead(arr);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.base\{\}/,
      reject: /decoy|sibling/,
    },
    {
      name: 'scanner-table-mutation-updates-cache',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={"./x.wxss":[".",[1],"a{}"]};var setCssToHead=function(f){return f;};var __wxAppCode__={};function emit(){__wxAppCode__["pages/c/index.wxss"]=setCssToHead(_C["./x.wxss"]);}emit();_C["./x.wxss"]=[".",[1],"b{}"];emit();</script><script src="app-wxss.js"></script></head></html>',
      expect: /a\{\}[\s\S]*b\{\}/,
      reject: /sibling/,
    },
    {
      name: 'switch-sanitized-break-stops-fallthrough',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};switch(1){case 1:var y=window?.y;__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{}"]);break;case 2:__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{}"]);break;}</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.real\{\}/,
      reject: /decoy|sibling/,
    },
    {
      name: 'scanner-mutable-outer-state-updates-cache',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};var color="red";function fill(){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],color+"{}"]);}fill();color="blue";fill();</script><script src="app-wxss.js"></script></head></html>',
      expect: /red\{\}[\s\S]*blue\{\}/,
      reject: /sibling/,
    },
    {
      name: 'scanner-function-binding-change-updates-cache',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};var emit=function(){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"one{}"]);};function run(){emit();}run();emit=function(){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"two{}"]);};run();</script><script src="app-wxss.js"></script></head></html>',
      expect: /one\{\}[\s\S]*two\{\}/,
      reject: /sibling/,
    },
    {
      name: 'for-var-zero-iterations',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};for (var i=0;i<0;i++){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{color:red}"]);}</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'for-var-known-binding-in-body',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};for (var i=0;i<1;i++){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"v"+i+"{}"]);}</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.v0\{\}/,
      reject: /sibling/,
    },
    {
      name: 'logical-right-assignment-not-definite',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};var styles=[".",[1],"real{}"];window.flag && (styles=[".",[1],"decoy{}"]);__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.real\{\}/,
      reject: /decoy/,
    },
    {
      name: 'try-catch-assignment-keeps-try-value',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};var styles=[".",[1],"real{}"];try { styles=[".",[1],"try{}"]; } catch(e) { styles=[".",[1],"catch{}"]; } __wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.try\{\}/,
      reject: /catch|sibling/,
    },
    {
      name: 'while-unknown-body-assignment-not-definite',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};var styles=[".",[1],"real{}"];while(window.flag){styles=[".",[1],"decoy{}"];break;}__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /real|decoy/,
    },
    {
      name: 'for-in-empty-object-body-unreachable',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};var styles=[".",[1],"real{}"];for (var k in {}){styles=[".",[1],"decoy{}"];}__wxAppCode__["pages/c/index.wxss"]=setCssToHead(styles);</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.real\{\}/,
      reject: /decoy/,
    },
    {
      name: 'for-in-string-body-unreachable',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};for (var k in ""){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{}"]);}</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'for-in-null-body-unreachable',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};for (var k in null){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{}"]);}</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'for-of-string-body-unreachable',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};for (var k of ""){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{}"]);}</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'for-of-null-body-unreachable',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};for (var k of null){__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{}"]);}</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /decoy/,
    },
    {
      name: 'try-catch-terminal-catch-keeps-following-code',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};function f(){try{var a=1;}catch(e){return;}__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{}"]);}f();</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.real\{\}/,
      reject: /sibling/,
    },
    {
      name: 'switch-known-discriminant-skips-unreachable-case',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};switch(1){case 2:__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"decoy{}"]);break;case 1:__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"real{}"]);break;}</script><script src="app-wxss.js"></script></head></html>',
      expect: /\.real\{\}/,
      reject: /decoy|sibling/,
    },
    {
      name: 'scalar-table-entry-falls-back-to-sibling',
      frame: '<html><head><script>window.__wcc_version__=4;var _C={"./unused.wxss":""};var __wxAppCode__={};__wxAppCode__["pages/c/index.wxss"]=setCssToHead([[2,"./unused.wxss"]]);</script><script src="app-wxss.js"></script></head></html>',
      expect: /sibling/,
      reject: /Unresolved static WXSS import/,
    },
  ];
  for (const testCase of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `seewx-wxss-${testCase.name}-`));
    fs.mkdirSync(path.join(directory, 'pages', 'c'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'page-frame.html'), testCase.frame);
    fs.writeFileSync(
      path.join(directory, 'app-wxss.js'),
      [
        'var _C = {};',
        'var setCssToHead = function(file, _xcInvalid, info) { return file; };',
        'var __wxAppCode__ = {};',
        '__wxAppCode__["pages/c/index.wxss"] = setCssToHead([".", [1], "sibling{color:green}"], undefined, {path: "./pages/c/index.wxss"});',
      ].join('\n')
    );
    const before = diagnostics.snapshot().diagnostics.length;
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
      assert.equal(added.includes('fallback.wxss.data_parse_failed'), false, testCase.name);
      if (testCase.forbidDiagnostic) {
        assert.equal(added.includes(testCase.forbidDiagnostic), false, testCase.name);
      }
      const css = fs.readFileSync(path.join(directory, 'pages', 'c', 'index.wxss'), 'utf8');
      assert.match(css, testCase.expect, testCase.name);
      assert.doesNotMatch(css, testCase.reject, testCase.name);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('repeated helper invocations recover multiple page styles', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-multi-page-invoke-'));
  fs.mkdirSync(path.join(directory, 'pages', 'a'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'pages', 'c'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    '<html><head><script>window.__wcc_version__=4;var _C={};var __wxAppCode__={};function assign(name,data){__wxAppCode__[name]=setCssToHead(data);}assign("pages/a/index.wxss",[".",[1],"page-a{color:red}"]);assign("pages/c/index.wxss",[".",[1],"page-c{color:blue}"]);</script></head></html>'
  );
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    assert.match(fs.readFileSync(path.join(directory, 'pages', 'a', 'index.wxss'), 'utf8'), /page-a/);
    assert.match(fs.readFileSync(path.join(directory, 'pages', 'c', 'index.wxss'), 'utf8'), /page-c/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('repeated helper call graph recovers a style once without exponential work', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-call-graph-'));
  const depth = 18;
  let functions = '';
  for (let index = 0; index < depth; index += 1) {
    functions += `function f${index}(){f${index + 1}();f${index + 1}();}`;
  }
  functions += `function f${depth}(){setCssToHead([".",[1],"x{y:1}"]);}`;
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    `<html><head><script>window.__wcc_version__=4;${functions}f0();</script></head></html>`
  );
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const css = fs.readFileSync(path.join(directory, 'app.wxss'), 'utf8');
    assert.equal((css.match(/x\{y:1\}/g) || []).length, 1);
    assert.ok(css.length < 200, `deduplicated output should stay small, got ${css.length}`);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('static table extraction enters .call/.apply wrappers and local helpers', () => {
  const expected = Object.assign(Object.create(null), { './shared.wxss': ['.', [1], 'shared{color:red}'] });
  const wrappers = [
    '(function(){var _C={"./shared.wxss":[".",[1],"shared{color:red}"]};}).call(this);',
    '(function(){var _C={"./shared.wxss":[".",[1],"shared{color:red}"]};}).apply(this, []);',
    '(function(){function fill(){var _C={"./shared.wxss":[".",[1],"shared{color:red}"]};}fill();})();',
    '(function(){var fill=function(){var _C={"./shared.wxss":[".",[1],"shared{color:red}"]};};fill();})();',
  ];
  for (const code of wrappers) {
    assert.deepEqual(_internals.extractStaticStylesheetData(code), expected);
  }
});

test('static table helper extraction respects shadowing, reassignment, table arguments, and memoizes calls', () => {
  assert.throws(
    () => _internals.extractStaticStylesheetData('(function(){function fill(){var _C={"./decoy.wxss":[".",[1],"decoy{}"]};}(function(fill){fill();})(function(){});})();'),
    /No statically recoverable _C stylesheet table was found/
  );
  assert.throws(
    () => _internals.extractStaticStylesheetData('(function(){function fill(){var _C={"./decoy.wxss":[".",[1],"decoy{}"]};}fill=function(){};fill();})();'),
    /No statically recoverable _C stylesheet table was found/
  );
  const table = _internals.extractStaticStylesheetData(
    'var __COMMON_STYLESHEETS__={};(function(){function fill(t){t["./real.wxss"]=[".",[1],"real{}"];}fill(__COMMON_STYLESHEETS__);})();'
  );
  assert.deepEqual(Object.keys(table), ['./real.wxss']);
  assert.deepEqual(table['./real.wxss'], ['.', [1], 'real{}']);

  const realArray = ['.', [1], 'real{}'];
  assert.deepEqual(
    _internals.extractStaticStylesheetData('var _C=[".",[1],"real{}"];(function(){let _C=[".",[1],"decoy{}"];})();'),
    realArray
  );
  assert.deepEqual(
    _internals.extractStaticStylesheetData('var _C=[".",[1],"real{}"];(function({_C}){_C[0]=["decoy"];})({_C:[]});'),
    realArray
  );
  assert.deepEqual(
    _internals.extractStaticStylesheetData('var _C=[".",[1],"real{}"];(function(_C={}){_C[0]=["decoy"];})();'),
    realArray
  );
  assert.throws(
    () => _internals.extractStaticStylesheetData('(function(){var fill=function(){var _C={"./decoy":["x"]};};var fill=0;fill();})();'),
    /No statically recoverable _C stylesheet table was found/
  );
  assert.throws(
    () => _internals.extractStaticStylesheetData('(function(){function fill(){var _C={"./decoy":["x"]};}{let fill=0;fill();}})();'),
    /No statically recoverable _C stylesheet table was found/
  );
  const appliedTable = _internals.extractStaticStylesheetData(
    'var __COMMON_STYLESHEETS__={};(function(){var arr=[__COMMON_STYLESHEETS__];(function(t){t["./a"]=["x"];}).apply(null,arr);})();'
  );
  assert.deepEqual(appliedTable['./a'], ['x']);
  const varShadowTable = _internals.extractStaticStylesheetData(
    'var _C={"./real.wxss":[".",[1],"real{}"]};(function(){var {_C}={_C:{"./decoy.wxss":[".",[1],"decoy{}"]}};_C["./decoy.wxss"]=[".",[1],"decoy{}"];})();'
  );
  assert.deepEqual(Object.keys(varShadowTable), ['./real.wxss']);
  const varUninitTable = _internals.extractStaticStylesheetData(
    'var _C={"./real.wxss":[".",[1],"real{}"]};(function(){var _C;_C["./decoy.wxss"]=[".",[1],"decoy{}"];})();'
  );
  assert.deepEqual(Object.keys(varUninitTable), ['./real.wxss']);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData(
    '(function(){var fill=function(){var _C={"./real.wxss":[".",[1],"real{}"]};};var fill;fill();})();'
  )), ['./real.wxss']);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData(
    '(function(){fill();function fill(){var _C={"./real.wxss":[".",[1],"real{}"]};}var fill=function(){var _C={"./decoy.wxss":[".",[1],"decoy{}"]};};})();'
  )), ['./real.wxss']);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData(
    '(function(){ { var fill=function(){var _C={"./real.wxss":[".",[1],"real{}"]};}; } fill(); })();'
  )), ['./real.wxss']);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData(
    'var _C={"./real.wxss":[".",[1],"real{}"]};(function(_C){var t=_C;t["./decoy.wxss"]=[".",[1],"decoy{}"];})(function(){});'
  )), ['./real.wxss']);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData(
    'var __COMMON_STYLESHEETS__={};var key="./a.wxss";__COMMON_STYLESHEETS__[key]=[".",[1],"a{}"];'
  )), ['./a.wxss']);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData(
    'var __COMMON_STYLESHEETS__={};var payload=[".",[1],"a{}"];__COMMON_STYLESHEETS__["./a.wxss"]=payload;'
  )), ['./a.wxss']);
  assert.deepEqual(_internals.extractStaticStylesheetData(
    'var __COMMON_STYLESHEETS__={};function fill(t,k){t[k]=[".",[1],k];}fill(__COMMON_STYLESHEETS__,"./a.wxss");'
  )['./a.wxss'], ['.', [1], './a.wxss']);
  const paramLeakTable = _internals.extractStaticStylesheetData(
    'var _C={};var color="red";function helper(color){_C["./in.wxss"]=[".",[1],color];}helper("blue");_C["./out.wxss"]=[".",[1],"color:"+color];'
  );
  assert.deepEqual(paramLeakTable['./in.wxss'], ['.', [1], 'blue']);
  assert.deepEqual(paramLeakTable['./out.wxss'], ['.', [1], 'color:red']);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData(
    'var _C={};function helper(){var _C={};_C["./fake.wxss"]=[".",[1],"fake{}"];}helper();'
  )), []);
  const argCacheTable = _internals.extractStaticStylesheetData(
    'var _C={};function add(v){_C["./"+v+".wxss"]=[".",[1],v];}var v="a";add(v);v="b";add(v);add("c"+"d");add("e"+"f");'
  );
  assert.deepEqual(Object.keys(argCacheTable).sort(), ['./a.wxss', './b.wxss', './cd.wxss', './ef.wxss']);
  assert.deepEqual(_internals.extractStaticStylesheetData(
    'var _C={};function fill(c="red"){_C["./a.wxss"]=[".",[1],c];}fill();'
  )['./a.wxss'], ['.', [1], 'red']);
  const dynamicParamTable = _internals.extractStaticStylesheetData(
    'var _C={};var color="red";function fill(color){_C["./a.wxss"]=[".",[1],color];}fill(window.dynamic);'
  );
  assert.equal(Object.prototype.hasOwnProperty.call(dynamicParamTable, './a.wxss'), false);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData(
    'var _C={};var color="red";color=window.dynamic;_C["./a.wxss"]=[".",[1],color];'
  )), []);

  const depth = 24;
  let functions = '';
  for (let index = 0; index < depth; index += 1) {
    functions += `function f${index}(){f${index + 1}();f${index + 1}();}`;
  }
  functions += `function f${depth}(){var _C={"./leaf.wxss":[".",[1],"leaf{}"]};}f0();`;
  const started = Date.now();
  const graphTable = _internals.extractStaticStylesheetData(`(function(){${functions}})();`);
  assert.deepEqual(Object.keys(graphTable), ['./leaf.wxss']);
  assert.ok(Date.now() - started < 1000, 'helper call graph should be memoized');
});

test('static extraction restores helper parameter aliases and isolates non-terminating recursion', async () => {
  const table = _internals.extractStaticStylesheetData([
    'var _C={"./a.wxss":[".",[1],"a{}"]};',
    'var __COMMON_STYLESHEETS__={};',
    '(function(_C){_C["./b.wxss"]=[".",[1],"b{}"];})(__COMMON_STYLESHEETS__);',
    '_C["./c.wxss"]=[".",[1],"c{}"];',
  ].join('\n'));
  assert.deepEqual(Object.keys(table).sort(), ['./a.wxss', './b.wxss', './c.wxss']);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-recursion-safe-'));
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};function emit(n){if(n===0)return;emit(n-1);}emit(-1);</script></head></html>'
  );
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('recursive style helper recovers styles until its known base case', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-recursive-helper-'));
  fs.mkdirSync(path.join(directory, 'pages', '1'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'pages', '2'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    '<html><head><script>window.__wcc_version__=4;var __wxAppCode__={};function emit(n){if(n===0)return;__wxAppCode__["pages/"+n+"/index.wxss"]=setCssToHead([".",[1],"p"+n+"{color:blue}"]);emit(n-1);}emit(2);</script></head></html>'
  );
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    assert.match(fs.readFileSync(path.join(directory, 'pages', '1', 'index.wxss'), 'utf8'), /p1\s*\{/);
    assert.match(fs.readFileSync(path.join(directory, 'pages', '2', 'index.wxss'), 'utf8'), /p2\s*\{/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('static table extraction tracks mutable outer state and known switch branches', () => {
  const memo = _internals.extractStaticStylesheetData([
    'var _C={};var color="red";',
    'function fill(){_C["./a.wxss"]=[".",[1],color];}',
    'fill();color="blue";fill();',
  ].join('\n'));
  assert.deepEqual(memo['./a.wxss'], ['.', [1], 'blue']);

  const sharedTable = _internals.extractStaticStylesheetData([
    'var _C={"./x.wxss":[".",[1],"a{}"]};',
    'function emit(){_C["./y.wxss"]=_C["./x.wxss"];}',
    'emit();_C["./x.wxss"]=[".",[1],"b{}"];emit();',
  ].join('\n'));
  assert.deepEqual(sharedTable['./y.wxss'], ['.', [1], 'b{}']);

  const branch = _internals.extractStaticStylesheetData([
    'var _C={};',
    'switch(1){case 2:_C["./decoy.wxss"]=[".",[1],"decoy{}"];break;case 1:_C["./real.wxss"]=[".",[1],"real{}"];break;}',
  ].join('\n'));
  assert.deepEqual(Object.keys(branch), ['./real.wxss']);

  const reassigned = _internals.extractStaticStylesheetData([
    'var _C={}; function emit(fn){ fn(); }',
    'var f=function(){_C["./x.wxss"]=[".",[1],"a{}"];}; emit(f);',
    'f=function(){_C["./x.wxss"]=[".",[1],"b{}"];}; emit(f);',
  ].join('\n'));
  assert.deepEqual(reassigned['./x.wxss'], ['.', [1], 'b{}']);

  const shadowedCommon = _internals.extractStaticStylesheetData([
    'var __COMMON_STYLESHEETS__={"./real.wxss":[".",[1],"real{}"]};',
    '(function(){var __COMMON_STYLESHEETS__={"./decoy.wxss":[".",[1],"decoy{}"]};})();',
  ].join('\n'));
  assert.deepEqual(Object.keys(shadowedCommon), ['./real.wxss']);

  const shadowedAlias = _internals.extractStaticStylesheetData([
    'var __COMMON_STYLESHEETS__={"./real.wxss":[".",[1],"real{}"]};',
    'var alias=__COMMON_STYLESHEETS__;',
    '(function(){var alias={"./decoy.wxss":[".",[1],"decoy{}"]};})();',
  ].join('\n'));
  assert.deepEqual(Object.keys(shadowedAlias), ['./real.wxss']);

  assert.deepEqual(_internals.extractStaticStylesheetData([
    'var _C={};var color="red";function set(){color="blue";}set();_C["./a.wxss"]=[".",[1],color];',
  ].join('\n'))['./a.wxss'], ['.', [1], 'blue']);

  const blockKey = _internals.extractStaticStylesheetData([
    'var _C={};var key="./a.wxss";if(true){key="./b.wxss";}_C[key]=[".",[1],"x{}"];',
  ].join('\n'));
  assert.deepEqual(Object.keys(blockKey), ['./b.wxss']);

  const blockVar = _internals.extractStaticStylesheetData([
    'var _C={};(function(){if(true){var key="./b.wxss";}_C[key]=[".",[1],"x{}"];})();',
  ].join('\n'));
  assert.deepEqual(Object.keys(blockVar), ['./b.wxss']);

  const afterReturn = _internals.extractStaticStylesheetData([
    'var _C={"./x.wxss":[".",[1],"real{}"]};',
    'function fill(){return;_C["./x.wxss"]=[".",[1],"decoy{}"];}fill();',
  ].join('\n'));
  assert.deepEqual(afterReturn['./x.wxss'], ['.', [1], 'real{}']);

  const afterConditionalReturn = _internals.extractStaticStylesheetData([
    'var _C={"./x.wxss":[".",[1],"real{}"]};',
    'function fill(){if(true){return;}_C["./x.wxss"]=[".",[1],"decoy{}"];}fill();',
  ].join('\n'));
  assert.deepEqual(afterConditionalReturn['./x.wxss'], ['.', [1], 'real{}']);

  assert.deepEqual(_internals.extractStaticStylesheetData([
    'var _C={};var color="red";function f(){var color;color="blue";}f();_C["./a.wxss"]=[".",[1],color];',
  ].join('\n'))['./a.wxss'], ['.', [1], 'red']);

  const blockLet = _internals.extractStaticStylesheetData([
    'var _C={};var key="./a.wxss";{let key;key="./decoy.wxss";}_C[key]=[".",[1],"real{}"];',
  ].join('\n'));
  assert.deepEqual(Object.keys(blockLet), ['./a.wxss']);

  assert.deepEqual(_internals.extractStaticStylesheetData([
    'var _C={}; var p="./pages/"; p += "a.wxss"; _C[p]=[".",[1],"real{}"];',
  ].join('\n'))['./pages/a.wxss'], ['.', [1], 'real{}']);
  assert.deepEqual(_internals.extractStaticStylesheetData([
    'var _C={}; var n=1; n++; _C["a"]=[".",[1],"w:"+n+"px"];',
  ].join('\n'))['a'], ['.', [1], 'w:2px']);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData([
    'var _C={}; var s=0; for(var i=0;i<2;i++){s=s+i;} _C["a"]=[s];',
  ].join('\n'))), []);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData([
    'var _C={}; var p="a"; if(String(1)==="1") p="b"; _C[p]=[".",[1],"real{}"];',
  ].join('\n'))), []);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData([
    'var _C={}; switch("b"){case String("b"): _C["a"]=[1]; break; default: _C["d"]=[2];}',
  ].join('\n'))), []);

  const aliasAfterUninitialized = _internals.extractStaticStylesheetData([
    'var _C={"./a.wxss":[".",[1],"real{}"]}; var alias; alias=_C;',
    'var data=alias["./a.wxss"]; _C["./b.wxss"]=data;',
  ].join('\n'));
  assert.deepEqual(Object.keys(aliasAfterUninitialized).sort(), ['./a.wxss', './b.wxss']);
  assert.deepEqual(aliasAfterUninitialized['./b.wxss'], ['.', [1], 'real{}']);

  assert.deepEqual(_internals.extractStaticStylesheetData([
    'var _C={}; var color="red"; var color; _C["./a.wxss"]=[".",[1],color];',
  ].join('\n'))['./a.wxss'], ['.', [1], 'red']);

  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData([
    'var _C={}; var key="./real.wxss"; if(unknown){ let key="./decoy.wxss"; } _C[key]=[".",[1],"real{}"];',
  ].join('\n'))), ['./real.wxss']);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData([
    'var _C={}; switch(1){case unknown(): _C["./decoy.wxss"]=[".",[1],"decoy{}"]; break; case 1: _C["./real.wxss"]=[".",[1],"real{}"]; break;}',
  ].join('\n'))), []);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData([
    'var _C={"./a.wxss":[".",[1],"a{}"]}; { let alias=_C; } _C["./b.wxss"]=alias["./a.wxss"];',
  ].join('\n'))), ['./a.wxss']);

  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData([
    'var _C = {}; let key = "./real.wxss"; if (unknown) { { let key = "./inner.wxss"; } key = "./decoy.wxss"; } _C[key] = [".", [1], "x{}"];',
  ].join('\n'))), []);

  const demotedAlias = _internals.extractStaticStylesheetData([
    'var _C={"./a.wxss":[".",[1],"a{}"]}; function f(){var t=_C; t=getDynamic();',
    'var data=t["./a.wxss"]; _C["./b.wxss"]=data;} f();',
  ].join('\n'));
  assert.deepEqual(Object.keys(demotedAlias), ['./a.wxss']);

  const reassignedTable = _internals.extractStaticStylesheetData([
    'var _C={"./a.wxss":[".",[1],"a{}"]}; _C=getDynamic();',
    '_C["./decoy.wxss"]=[".",[1],"decoy{}"];',
  ].join('\n'));
  assert.deepEqual(Object.keys(reassignedTable), ['./a.wxss']);

  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData([
    'var _C={"./real.wxss":[".",[1],"real{}"]}; (function(){ _C["./fake.wxss"]=[".",[1],"fake{}"]; var _C={}; })();',
  ].join('\n'))), ['./real.wxss']);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData([
    'var _C={}; function helper(){function _C(){} _C["./fake.wxss"]=[".",[1],"fake{}"];} helper();',
  ].join('\n'))), []);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData([
    'var _C={"./base.wxss":[".",[1],"base{}"]}; _C=getDynamic(); var t=_C; t["./after.wxss"]=[".",[1],"after{}"];',
  ].join('\n'))), ['./base.wxss']);

  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData([
    '(function(){ var __COMMON_STYLESHEETS__;',
    '  __COMMON_STYLESHEETS__ = __COMMON_STYLESHEETS__ || {};',
    '  __COMMON_STYLESHEETS__["./x.wxss"] = [".",[1],"x{}"]; })();',
  ].join('\n'))), ['./x.wxss']);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData([
    'var __COMMON_STYLESHEETS__ = {"./real.wxss": [".",[1],"real{}"]};',
    'var shared = __COMMON_STYLESHEETS__;',
    '(function(){ var shared = {}; shared["./decoy.wxss"] = [".",[1],"decoy{}"]; })();',
  ].join('\n'))), ['./real.wxss']);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData([
    'var __COMMON_STYLESHEETS__ = {"./real.wxss": [".",[1],"real{}"]};',
    'var shared = __COMMON_STYLESHEETS__;',
    '(function(){ var shared = window.x; shared["./decoy.wxss"] = [".",[1],"decoy{}"]; })();',
  ].join('\n'))), ['./real.wxss']);

  const localVarShadowsGlobal = _internals.extractStaticStylesheetData([
    'var _C={"./a.wxss":[".",[1],"real{color:blue}"]};',
    '(function(){ var _C; _C={"./a.wxss":[".",[1],"decoy{color:red}"]}; })();',
  ].join('\n'));
  assert.deepEqual(localVarShadowsGlobal['./a.wxss'], ['.', [1], 'real{color:blue}']);
});

test('scanner recovers more than 64 distinct helper invocations', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-many-pages-'));
  let calls = '';
  for (let index = 0; index < 70; index += 1) {
    fs.mkdirSync(path.join(directory, 'pages', `p${index}`), { recursive: true });
    calls += `assign("pages/p${index}/index.wxss",[".",[1],"p${index}{}"]);`;
  }
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    `<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};function assign(name,data){__wxAppCode__[name]=setCssToHead(data);}${calls}</script></head></html>`
  );
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    for (let index = 0; index < 70; index += 1) {
      assert.match(fs.readFileSync(path.join(directory, 'pages', `p${index}`, 'index.wxss'), 'utf8'), new RegExp(`p${index}\\{`));
    }
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('scanner computes exact state for loops beyond old iteration caps', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-long-loops-'));
  fs.mkdirSync(path.join(directory, 'pages', 'a'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'pages', 'b'), { recursive: true });
  const items = Array.from({ length: 600 }, (_, index) => index).join(',');
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    [
      '<html><head><script>window.__wcc_version__=4;',
      'var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      'var i=0; while(i<600){i++;} __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],"n"+i+"{}"]);',
      `var arr=[${items}]; var c=0; for (var x of arr){c++;} __wxAppCode__["pages/b/index.wxss"]=setCssToHead([".",[1],"c"+c+"{}"]);`,
      '</script></head></html>',
    ].join('')
  );
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    assert.match(fs.readFileSync(path.join(directory, 'pages', 'a', 'index.wxss'), 'utf8'), /\.n600\{\}/);
    assert.match(fs.readFileSync(path.join(directory, 'pages', 'b', 'index.wxss'), 'utf8'), /\.c600\{\}/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('scanner cache keys include full tracked table state', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-large-table-'));
  fs.mkdirSync(path.join(directory, 'pages', 'c'), { recursive: true });
  let entries = '';
  for (let index = 0; index < 121; index += 1) {
    entries += `_C["k${index}.wxss"]=[".",[1],"v${index}{}"];`;
  }
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    `<html><head><script>window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};${entries}function emit(){__wxAppCode__["pages/c/index.wxss"]=setCssToHead(_C["k0.wxss"]);}emit();_C["k0.wxss"]=[".",[1],"second{}"];emit();</script></head></html>`
  );
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const css = fs.readFileSync(path.join(directory, 'pages', 'c', 'index.wxss'), 'utf8');
    assert.match(css, /v0\{\}[\s\S]*second\{\}/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('modern syntax sanitizer preserves ASI-separated shared stylesheet declarations', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-asi-common-'));
  fs.mkdirSync(path.join(directory, 'pages', 'c'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    [
      '<html><head><script>',
      'window.__wcc_version__=4;',
      'const x=window?.x',
      'var __COMMON_STYLESHEETS__={}',
      '__COMMON_STYLESHEETS__["./shared.wxss"]=[".",[1],"shared{color:blue}"]',
      'var __wxAppCode__={};',
      '__wxAppCode__["pages/c/index.wxss"]=setCssToHead([[2,"./shared.wxss"]]);',
      '</script></head></html>',
    ].join('\n')
  );
  const before = diagnostics.snapshot().diagnostics.length;
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
    assert.equal(added.includes('fallback.wxss.unresolved_import'), false);
    const files = listFiles(directory, '.wxss');
    const combined = files.map(filename => fs.readFileSync(filename, 'utf8')).join('\n');
    assert.match(combined, /shared\s*\{/);
    const pageCss = fs.readFileSync(path.join(directory, 'pages', 'c', 'index.wxss'), 'utf8');
    assert.match(pageCss, /shared\s*\{/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('modern syntax sanitizer preserves compound constructs around modern syntax', () => {
  const {combineParseableScripts, parseScript} = require('./wxappUnpacker/wuStatic.js');
  const cases = [
    ['(function(){var _C={"./a.wxss":[".",[1],"a{}"]};var x=window?.x;})();', /_C=/],
    ['var fill=function(){var _C={"./a.wxss":[".",[1],"a{}"]};var x=window?.x;};', /var fill=function/],
    ['var table=(function(){var _C={"./a.wxss":[".",[1],"a{}"]};var x=window?.x;return _C;})();', /return _C/],
    ['{var _C={"./a.wxss":[".",[1],"a{}"]};var x=window?.x;}', /_C=/],
    ['if(true){var _C={"./a.wxss":[".",[1],"a{}"]};var x=window?.x;}', /if\(true\)/],
    ['try { var y=window?.y; var _C={"./a.wxss":[".",[1],"a{}"]}; } catch(e){}', /_C=/],
    ['var _C={"./a.wxss":[".",[1],"a{}"]}; if (window?.x) foo();', /_C=/],
    ['try { var _C={"./a.wxss":[".",[1],"a{}"]}; } catch {}', /catch \(__seewx_error\)/],
    ['var _C={"./a.wxss":[".",[1],"a{}"]}; do { var y=window?.y; } while(false);', /while\(false\)/],
    ['var _C={"./a.wxss":[".",[1],"a{}"]}; while (window?.ok) { foo(); }', /_C=/],
    ['if ((1 || 0) && window?.flag) { foo(); }', /if \(\(\(1 \|\| 0\) && \(__seewx_modern__\)\)\)/],
    ['function emit(){ return (window?.x); }', /return \(__seewx_modern__\)/],
    ['function emit(){ throw (window?.x); }', /throw \(__seewx_modern__\)/],
    ['var o={k:(c,d), m:window?.x};', /\{k:\(c,d\),m:\(__seewx_modern__\)\}/],
    ['for (let i=0, n=window?.x; i<1; i++) { foo(); }', /for \(let i=0, n=__seewx_modern__;i<1;i\+\+\)/],
    ['(function(){var s={...base};var _C={"./a.wxss":[".",[1],"a{}"]};})();', /_C=/],
    ['switch(1){case 1:var y=window?.y;var _C={"./a.wxss":[".",[1],"a{}"]};break;case 2:var z=1;break;}', /break/],
  ];
  for (const [input, expected] of cases) {
    const output = combineParseableScripts([input]);
    assert.doesNotThrow(() => parseScript(output), input);
    assert.match(output, expected, input);
  }
});

test('modern syntax sanitizer preserves compatible declarators and function routines', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-declarators-'));
  fs.mkdirSync(path.join(directory, 'pages', 'c'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    [
      '<html><head><script>',
      'window.__wcc_version__=4;',
      'var __COMMON_STYLESHEETS__={}, cfg=window?.cfg;',
      'function helper(){const y=window?.cfg;return y;}',
      '__COMMON_STYLESHEETS__["./shared.wxss"]=[".",[1],"shared{color:blue}"];',
      'var __wxAppCode__={};',
      '__wxAppCode__["pages/c/index.wxss"]=setCssToHead([[2,"./shared.wxss"]]);',
      '</script></head></html>',
    ].join('\n')
  );
  const before = diagnostics.snapshot().diagnostics.length;
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
    assert.equal(added.includes('fallback.wxss.unresolved_import'), false);
    const pageCss = fs.readFileSync(path.join(directory, 'pages', 'c', 'index.wxss'), 'utf8');
    assert.match(pageCss, /shared\s*\{/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('raw JavaScript frame with modern syntax recovers WXSS like inline scripts', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-raw-modern-'));
  fs.mkdirSync(path.join(directory, 'pages', 'c'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'app-wxss.js'),
    [
      'window.__wcc_version__=4;',
      'const x=window?.x;',
      'var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      '__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"page-a{color:red}"]);',
    ].join('\n')
  );
  fs.writeFileSync(path.join(directory, 'page-frame.js'), 'var setCssToHead=function(){};');
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const css = fs.readFileSync(path.join(directory, 'pages', 'c', 'index.wxss'), 'utf8');
    assert.match(css, /page-a/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('modern-syntax HTML script does not hide later WXSS scripts', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-modern-script-'));
  fs.mkdirSync(path.join(directory, 'pages', 'c'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    [
      '<html><head><script>window.__wcc_version__=4; const x = window?.x;</script>',
      '<script>var _C={};var setCssToHead=function(f,a,b){return f;};var __wxAppCode__={};',
      '__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"page-c{color:blue}"]);</script></head></html>',
    ].join('')
  );
  const before = diagnostics.snapshot().diagnostics.length;
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
    assert.equal(added.includes('fallback.wxss.data_parse_failed'), false);
    const css = fs.readFileSync(path.join(directory, 'pages', 'c', 'index.wxss'), 'utf8');
    assert.match(css, /page-c\s*\{/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('modern syntax and WXSS data in the same script recover styles', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-same-script-'));
  fs.mkdirSync(path.join(directory, 'pages', 'c'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'page-frame.html'),
    [
      '<html><head><script>',
      'window.__wcc_version__=4; const x = window?.x; var _C={};',
      'var setCssToHead=function(f,a,b){return f;};var __wxAppCode__={};',
      '__wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"page-c{color:blue}"]);',
      '</script></head></html>',
    ].join('')
  );
  const before = diagnostics.snapshot().diagnostics.length;
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const added = diagnostics.snapshot().diagnostics.slice(before).map(item => item.code);
    assert.equal(added.includes('fallback.wxss.data_parse_failed'), false);
    const css = fs.readFileSync(path.join(directory, 'pages', 'c', 'index.wxss'), 'utf8');
    assert.match(css, /page-c\s*\{/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('4.x HTML guide scaffolds do not trigger WXSS static parse failures', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-html.'));
  fs.mkdirSync(path.join(directory, 'pages', 'a'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'app-wxss.js'),
    [
      'var _C = {};',
      'var setCssToHead = function(file, _xcInvalid, info) { return file; };',
      'var __wxAppCode__ = {};',
      '__wxAppCode__["pages/a/index.wxss"] = setCssToHead([".", [1], "page-a{color:red}"], undefined, {path: "./pages/a/index.wxss"});',
    ].join('\n')
  );
  fs.writeFileSync(
    path.join(directory, 'pages', 'a', 'index.html'),
    '<script>setCssToHead([], undefined, {path: "./pages/a/index.html"})();</script>'
  );
  const before = diagnostics.snapshot().diagnostics.length;
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const newDiagnostics = diagnostics.snapshot().diagnostics.slice(before);
    assert.equal(newDiagnostics.some(item => item.code === 'fallback.wxss.static_parse_failed'), false);
    const css = fs.readFileSync(path.join(directory, 'pages', 'a', 'index.wxss'), 'utf8');
    assert.match(css, /page-a\s*\{/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a compiler marker inside a valid script never triggers destructive slicing', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-wxss-marker.'));
  fs.mkdirSync(path.join(directory, 'pages', 'a'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'app-wxss.js'),
    [
      'var _C = {};',
      'var setCssToHead = function(file, _xcInvalid, info) { return file; };',
      'var __wxAppCode__ = {};',
      '__wxAppCode__["pages/a/index.wxss"] = setCssToHead([".", [1], "page-a{color:red}"]);',
      '(function () { return "window.__wcc_version__"; })();',
    ].join('\n')
  );
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const css = fs.readFileSync(path.join(directory, 'pages', 'a', 'index.wxss'), 'utf8');
    assert.match(css, /page-a\s*\{/);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('round29: outer label jumps and unconditional terminal branches stop dead loop styles', async () => {
  const cases = [
    [
      'outer: for(var i=0;i<2;i++){ for(var j=0;j<2;j++){ if(window.flag){break outer;} else {continue outer;} } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"dead{}"]); }',
      /sibling/,
      /dead/,
    ],
    [
      'function f(){ while(true){ if(window.flag){continue;} else {return;} } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"dead{}"]); } f();',
      /sibling/,
      /dead/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round29-loop-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const css = fs.readFileSync(path.join(directory, 'app.wxss'), 'utf8');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('round29: top-level alias reassignment detaches from shared stylesheet table', () => {
  const detached = _internals.extractStaticStylesheetData([
    'var _C = {"./real.wxss": [".", [1], "real{}"]};',
    'var alias = _C;',
    'alias = {"./decoy.wxss": [".", [1], "decoy{}"]};',
  ].join('\n'));
  assert.deepEqual(Object.keys(detached), ['./real.wxss']);
  assert.deepEqual(detached['./real.wxss'], ['.', [1], 'real{}']);

  const attached = _internals.extractStaticStylesheetData([
    'var _C = {};',
    'var alias;',
    'alias = _C;',
    'alias["./page.wxss"] = [".", [1], "page{}"];',
  ].join('\n'));
  assert.deepEqual(Object.keys(attached), ['./page.wxss']);
});

test('round29: local _C alias to shared stylesheet survives an outer _C binding', () => {
  const table = _internals.extractStaticStylesheetData([
    'var _C={}; var __COMMON_STYLESHEETS__={};',
    '(function(){ var _C; _C = __COMMON_STYLESHEETS__ || {}; _C["./a.wxss"] = [".", [1], "a{}"]; })();',
  ].join('\n'));
  assert.deepEqual(Object.keys(table), ['./a.wxss']);
  assert.deepEqual(table['./a.wxss'], ['.', [1], 'a{}']);
});

test('round30: loop terminals preserve return/throw, continue, and break-exit reachability', async () => {
  const cases = [
    ['function f(){ while(true){ return; } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"dead{}"]); } f();', /sibling/, /dead/],
    ['function f(){ while(true){ throw new Error("x"); } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"dead{}"]); } f();', /sibling/, /dead/],
    ['function f(){ for(;;){ return; } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"dead{}"]); } f();', /sibling/, /dead/],
    ['for (var i=0;i<3;i++){ continue; } if (i===3) __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]);', /after/, /sibling/],
    ['var i=0; while(i<3){ i++; continue; } if (i===3) __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]);', /after/, /sibling/],
    ['function f(){ do { if(window.flag){break;} else {continue;} } while(false); __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
    ['var i=0; while(i<3){ i++; if(window.flag){break;} else {continue;} } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]);', /after/, /sibling/],
    ['function f(){ while(true){ if(window.flag){break;} else {return;} } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
    ['function f(){ for(;;){ if(window.flag){break;} else {throw 1;} } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round30-loop-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('round30: local _C alias shadows outer _C without clobbering its styles', () => {
  const table = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
    '(function(){ var _C; _C = __COMMON_STYLESHEETS__ || {}; _C["./extra.wxss"] = [".", [1], "extra{}"]; })();',
  ].join('\n'));
  assert.deepEqual(Object.keys(table).sort(), ['./common.wxss', './extra.wxss', './page.wxss']);
  assert.deepEqual(table['./page.wxss'], ['.', [1], 'page{}']);
});

test('round30: chained top-level alias reassignment detaches from shared table', () => {
  const table = _internals.extractStaticStylesheetData([
    'var _C = {"./real.wxss": [".", [1], "real{}"]};',
    'var a = _C;',
    'var b = a;',
    'b = {"./decoy.wxss": [".", [1], "decoy{}"]};',
  ].join('\n'));
  assert.deepEqual(Object.keys(table), ['./real.wxss']);
});

test('round31: truthy constant loops stop dead styles, reachable catch/break/after paths survive', async () => {
  const cases = [
    ['function f(){ while(1){ if(window.flag){return;} else {continue;} } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"dead{}"]); } f();', /sibling/, /dead/],
    ['function f(){ for(;1;){ if(window.flag){return;} else {continue;} } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"dead{}"]); } f();', /sibling/, /dead/],
    ['function f(){ do { if(window.flag){return;} else {continue;} } while(1); __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"dead{}"]); } f();', /sibling/, /dead/],
    ['function f(){ try { if(window.flag){ throw 1; } else { return 1; } }\n catch(e) { __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"catch{}"]); } } f();', /catch/, /sibling/],
    ['function f(){ try { if(window.flag){ throw 1; } else { return 1; } }\n catch(e) { }\n __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
    ['function f(){ outer: { if(window.flag){ return; } else { break outer; } }\n __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
    ['function f(){ switch(1){ case 1: if(window.flag){break;}else{return;} break; }\n __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round31-loop-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('round31: local shadow table self-reference and reverse alias reassignment stay isolated', () => {
  const shadowSelf = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    '(function(){ var _C; _C = _C || {}; _C["./extra.wxss"] = [".", [1], "extra{}"]; })();',
  ].join('\n'));
  assert.deepEqual(Object.keys(shadowSelf), ['./page.wxss']);

  const shadowCommon = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
    '(function(){ var __COMMON_STYLESHEETS__; __COMMON_STYLESHEETS__ = __COMMON_STYLESHEETS__ || {}; __COMMON_STYLESHEETS__["./extra.wxss"] = [".", [1], "extra{}"]; })();',
  ].join('\n'));
  assert.deepEqual(Object.keys(shadowCommon).sort(), ['./common.wxss', './page.wxss']);

  const reverseAlias = _internals.extractStaticStylesheetData([
    'var table = {"./real.wxss": [".", [1], "real{}"]};',
    'var _C = table;',
    'table = {"./decoy.wxss": [".", [1], "decoy{}"]};',
  ].join('\n'));
  assert.deepEqual(Object.keys(reverseAlias), ['./real.wxss']);
});

test('round32: throw reachability across if/switch/label/loop keeps catch and after styles', async () => {
  const cases = [
    ['function f(){ try { if(window.flag){ throw 1; } return 1; } catch(e) { __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"catch{}"]); } } f();', /catch/, /sibling/],
    ['function f(){ try { if(window.flag){ throw 1; } return 1; } catch(e) { }\n __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
    ['function f(){ try { switch(1){ case 1: if(window.flag){ break; } else { throw 1; } } return 1; } catch(e) { }\n __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
    ['function f(){ try { switch(1){ case 1: if(window.flag){ break; } else { throw 1; } } return 1; } catch(e) { __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"catch{}"]); } } f();', /catch/, /sibling/],
    ['function f(){ try { outer: { if(window.flag){ break outer; } else { throw 1; } } return 1; } catch(e) { }\n __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
    ['function f(){ try { while(1){ if(window.flag){ break; } else { throw 1; } } return 1; } catch(e) { __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"catch{}"]); } } f();', /catch/, /sibling/],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round32-try-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('round32: shadowed var self-reference initialization does not touch outer table', () => {
  const shadowSelf = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    '(function(){ var _C = _C || {}; _C["./extra.wxss"] = [".", [1], "extra{}"]; })();',
  ].join('\n'));
  assert.deepEqual(Object.keys(shadowSelf), ['./page.wxss']);

  const shadowCommon = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
    '(function(){ var __COMMON_STYLESHEETS__ = __COMMON_STYLESHEETS__ || {}; __COMMON_STYLESHEETS__["./extra.wxss"] = [".", [1], "extra{}"]; })();',
  ].join('\n'));
  assert.deepEqual(Object.keys(shadowCommon).sort(), ['./common.wxss', './page.wxss']);

  const shadowAlias = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var shared = _C;',
    '(function(){ var shared = shared || {}; shared["./extra.wxss"] = [".", [1], "extra{}"]; })();',
  ].join('\n'));
  assert.deepEqual(Object.keys(shadowAlias), ['./page.wxss']);
});

test('round33: shadow parameters, nested var declarations, sequence aliases, and cached throws', () => {
  const parameterAlias = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    '(function(_C){ var _C = _C || {}; _C["./extra.wxss"] = [".", [1], "extra{}"]; })(_C);',
  ].join('\n'));
  assert.deepEqual(Object.keys(parameterAlias).sort(), ['./extra.wxss', './page.wxss']);

  const nestedVar = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    '{ var shared = _C; }',
    '(function(){ var shared = shared || {}; shared["./extra.wxss"] = [".", [1], "extra{}"]; })();',
  ].join('\n'));
  assert.deepEqual(Object.keys(nestedVar), ['./page.wxss']);

  const sequenceAlias = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var alias;',
    '(alias = _C, alias = {"./decoy.wxss": [".", [1], "decoy{}"]});',
  ].join('\n'));
  assert.deepEqual(Object.keys(sequenceAlias), ['./page.wxss']);

  const commaAlias = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var alias;',
    'alias = (0, _C);',
    'alias["./extra.wxss"] = [".", [1], "extra{}"];',
  ].join('\n'));
  assert.deepEqual(Object.keys(commaAlias).sort(), ['./extra.wxss', './page.wxss']);
});

test('round33: unreachable catch, cached throw, and non-terminating loops avoid dead or duplicate styles', async () => {
  const cases = [
    ['function f(){ try { try { var x = 1; } catch(e) { throw 2; } } catch(e) { __wxAppCode__["pages/c/index.wxss"] = setCssToHead([".", [1], "outercatch{}"]); } __wxAppCode__["pages/c/index.wxss"] = setCssToHead([".", [1], "after{}"]); } f();', /after/, /outercatch/],
    ['function boom(){ throw 1; } try { boom(); } catch(e) { __wxAppCode__["pages/a/index.wxss"] = setCssToHead([".", [1], "first{}"]); } try { boom(); } catch(e) { __wxAppCode__["pages/b/index.wxss"] = setCssToHead([".", [1], "second{}"]); }', /first[\s\S]*second/, /sibling/],
    ['function f(){ while(true){} __wxAppCode__["pages/c/index.wxss"] = setCssToHead([".", [1], "dead{}"]); } f();', /sibling/, /dead/],
    ['function f(){ while(true){ continue; } __wxAppCode__["pages/c/index.wxss"] = setCssToHead([".", [1], "dead{}"]); } f();', /sibling/, /dead/],
    ['function f(){ do { if(window.flag){ return; } } while(true); __wxAppCode__["pages/c/index.wxss"] = setCssToHead([".", [1], "dead{}"]); } f();', /sibling/, /dead/],
    ['function f(){ var c = 1; while(c){ if(window.flag){ return; } else { continue; } } __wxAppCode__["pages/c/index.wxss"] = setCssToHead([".", [1], "dead{}"]); } f();', /sibling/, /dead/],
    ['function f(){ while(true){ __wxAppCode__["pages/c/index.wxss"] = setCssToHead([".", [1], "body{}"]); if(window.flag) break; } __wxAppCode__["pages/c/index.wxss"] = setCssToHead([".", [1], "after{}"]); } f();', /body.*after/, /body\{\}.*body\{\}/],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round33-loop-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('round34: member-mutation loops, dynamic parameters, caught cached throws, and nested infinite loops', async () => {
  const dynamicParam = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    '(function(_C){ var _C = _C || {}; _C["./extra.wxss"] = [".", [1], "extra{}"]; })({});',
  ].join('\n'));
  assert.deepEqual(Object.keys(dynamicParam), ['./page.wxss']);

  const otherParam = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var other = {"./other.wxss": [".", [1], "other{}"]};',
    '(function(_C){ var _C = _C || {"./decoy.wxss": [".", [1], "decoy{}"]}; _C["./extra.wxss"] = [".", [1], "extra{}"]; })(other);',
  ].join('\n'));
  assert.deepEqual(Object.keys(otherParam), ['./page.wxss']);

  const cases = [
    ['function f(){ var o={x:0}; while(o.x<2){ o.x++; } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
    ['function f(){ var arr=[1]; while(arr.length){ arr.pop(); } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
    ['function f(){ var o={a:{b:true}}; while(o.a.b){ o.a.b=false; } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
    ['function f(){ var o={on:true}; while(o.on){ delete o.on; } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
    ['function f(){ var o={x:0}; for(; o.x<2; o.x++){} __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
    ['function f(){ var o={x:0}; do { o.x++; } while(o.x<2); __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
    ['function f(){ try { throw 1; } catch(e) {} } try { f(); } catch(e) { __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"first{}"]); } try { f(); } catch(e) { __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"second{}"]); }', /sibling/, /first|second/],
    ['function f(){ while(true){ while(true){} } __wxAppCode__["pages/c/index.wxss"]=setCssToHead([".",[1],"dead{}"]); } f();', /sibling/, /dead/],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round34-loop-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('round35: shared table member/default/conditional parameters, finally suppression, and loop side effects', async () => {
  const member = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
    '(function(_C){ var _C = _C || {}; _C["./extra.wxss"] = [".", [1], "extra{}"]; })(window.__COMMON_STYLESHEETS__);',
  ].join('\n'));
  assert.deepEqual(Object.keys(member).sort(), ['./common.wxss', './extra.wxss', './page.wxss']);

  const defaultParam = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
    '(function(_C = __COMMON_STYLESHEETS__){ var _C = _C || {}; _C["./extra.wxss"] = [".", [1], "extra{}"]; })();',
  ].join('\n'));
  assert.deepEqual(Object.keys(defaultParam).sort(), ['./common.wxss', './extra.wxss', './page.wxss']);

  const conditionalParam = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    '(function(_C){ var _C = _C || {}; _C["./extra.wxss"] = [".", [1], "extra{}"]; })(window.flag ? _C : _C);',
  ].join('\n'));
  assert.deepEqual(Object.keys(conditionalParam).sort(), ['./extra.wxss', './page.wxss']);

  const paramRebind = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    '(function(_C){ var _C = _C || {}; _C = {"./decoy.wxss": [".", [1], "decoy{}"]}; _C["./extra.wxss"] = [".", [1], "extra{}"]; })(_C);',
  ].join('\n'));
  assert.deepEqual(Object.keys(paramRebind), ['./page.wxss']);

  const cases = [
    ['function f(){ try { try { throw 1; } finally { return; } } catch(e) { __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],"catch{}"]); } } f();', /sibling/, /catch/],
    ['function f(){ try { throw 1; } finally { return; } } try { f(); } catch(e) { __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],"catch{}"]); }', /sibling/, /catch/],
    ['function f(){ var o={x:0}; while(o.x<2){ __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],"body{}"]); if(window.flag) break; } __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /body\{\}[\s\S]*after/, /body\{\}[\s\S]*body\{\}/],
    ['function f(){ var x=true; while(x){ for (x of [false]) {} } __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
    ['function f(){ var o={x:0}; while(o.x<2){ for (o.x of [2]) {} } __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round35-loop-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('round36: shared table argument bases, assignment-style shared parameters, and call ordering', () => {
  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const overwrite = _internals.extractStaticStylesheetData([
    ...base,
    'var wrap = {__COMMON_STYLESHEETS__: {}};',
    '(function(_C){ var _C = _C || {}; _C["./common.wxss"] = [".", [1], "evil{}"]; })(wrap.__COMMON_STYLESHEETS__);',
  ].join('\n'));
  assert.deepEqual(overwrite['./common.wxss'], ['.', [1], 'common{}']);
  assert.deepEqual(Object.keys(overwrite).sort(), ['./common.wxss', './page.wxss']);

  for (const arg of [
    'wrap.__COMMON_STYLESHEETS__',
    '({__COMMON_STYLESHEETS__: {}}).__COMMON_STYLESHEETS__',
    'other._C',
    'other["__COMMON_STYLESHEETS__"]',
  ]) {
    const decoy = _internals.extractStaticStylesheetData([
      ...base,
      'var wrap = {__COMMON_STYLESHEETS__: {}}; var other = {_C: {}, __COMMON_STYLESHEETS__: {}};',
      `(function(_C){ _C["./extra.wxss"] = [".", [1], "extra{}"]; })(${arg});`,
    ].join('\n'));
    assert.deepEqual(Object.keys(decoy).sort(), ['./common.wxss', './page.wxss'], arg);
  }

  const globalComputed = _internals.extractStaticStylesheetData([
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
    '(function(_C){ var _C = _C || {}; _C["./extra.wxss"] = [".", [1], "extra{}"]; })(window["__COMMON_STYLESHEETS__"]);',
  ].join('\n'));
  assert.deepEqual(Object.keys(globalComputed).sort(), ['./common.wxss', './extra.wxss']);

  const assignIdent = _internals.extractStaticStylesheetData([
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    '(function(_C){ _C = _C || {}; _C["./extra.wxss"] = [".", [1], "extra{}"]; })(_C);',
  ].join('\n'));
  assert.deepEqual(Object.keys(assignIdent).sort(), ['./extra.wxss', './page.wxss']);
  assert.deepEqual(assignIdent['./extra.wxss'], ['.', [1], 'extra{}']);

  const assignMember = _internals.extractStaticStylesheetData([
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
    '(function(_C){ _C = _C || {}; _C["./extra.wxss"] = [".", [1], "extra{}"]; })(window.__COMMON_STYLESHEETS__);',
  ].join('\n'));
  assert.deepEqual(Object.keys(assignMember).sort(), ['./common.wxss', './extra.wxss']);
  assert.deepEqual(assignMember['./extra.wxss'], ['.', [1], 'extra{}']);

  const memberVar = _internals.extractStaticStylesheetData([
    ...base,
    '(function(_C){ var _C = _C || {}; _C["./extra.wxss"] = [".", [1], "extra{}"]; })(window.__COMMON_STYLESHEETS__);',
  ].join('\n'));
  assert.deepEqual(memberVar['./common.wxss'], ['.', [1], 'common{}']);
  assert.deepEqual(memberVar['./extra.wxss'], ['.', [1], 'extra{}']);

});

test('round36: dead ForIn/ForOf loops, finally over catch throws, and repeated call order', async () => {
  const cases = [
    ['function f(){ var x=0; while(x < 2){ for (x of [0]) {} } __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /sibling/, /after/],
    ['function f(){ var o={x:0}; while(o.x < 2){ for (o.y of [1]) {} } __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],"after{}"]); } f();', /sibling/, /after/],
    ['function f(){ try { throw 1; } catch(e) { throw 2; } finally { return; } } try { f(); } catch(e) { __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],"outercatch{}"]); }', /sibling/, /outercatch/],
    ['function f(){ try { try { throw 1; } catch(e) { throw 2; } finally { return; } } catch(e) { __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],"outercatch{}"]); } } f();', /sibling/, /outercatch/],
    ['function f(){ try { throw 1; } catch(e) { throw 2; } finally { } } try { f(); } catch(e) { __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],"caught{}"]); }', /caught/, /sibling/],
    ['__wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],".x{color:red}"]); __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],".x{color:blue}"]); __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],".x{color:red}"]);', /red[\s\S]*blue[\s\S]*red/, /sibling/],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round36-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round37: shadowed globals, shared parameter reassignment, loop call dedupe, and non-iterable for-of throws', async () => {
  const shadowed = _internals.extractStaticStylesheetData([
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".",[1],"common{}"]};',
    '(function(window){ (function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__); })({__COMMON_STYLESHEETS__:{}});',
  ].join('\n'));
  assert.deepEqual(Object.keys(shadowed), ['./common.wxss']);

  const shadowedVar = _internals.extractStaticStylesheetData([
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".",[1],"common{}"]};',
    'var window = {__COMMON_STYLESHEETS__:{}};',
    '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);',
  ].join('\n'));
  assert.deepEqual(Object.keys(shadowedVar), ['./common.wxss']);

  const reassignShared = _internals.extractStaticStylesheetData([
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".",[1],"common{}"]};',
    '(function(_C){ _C = window.__COMMON_STYLESHEETS__; _C["./extra.wxss"] = [".",[1],"extra{}"]; })(__COMMON_STYLESHEETS__);',
  ].join('\n'));
  assert.deepEqual(Object.keys(reassignShared).sort(), ['./common.wxss', './extra.wxss']);

  const cases = [
    ['for (var i=0;i<3;i++){ __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],"a{}"]); __wxAppCode__["pages/a/index.wxss"]=setCssToHead([".",[1],"b{}"]); }', /^\.a\{\}\.b\{\}$/, /sibling|a\{\}\.b\{\}\.a/],
    ['function f(){ try { for (const x of null) {} } catch(e) { setCssToHead([".",[1],"caught{}"]); } } f();', /caught/, /sibling/],
    ['function f(){ try { for (const x of {}) {} } catch(e) { setCssToHead([".",[1],"caught{}"]); } } f();', /caught/, /sibling/],
    ['function f(){ try { for (const x of 1) {} } catch(e) { setCssToHead([".",[1],"caught{}"]); } } f();', /caught/, /sibling/],
    ['function f(){ try { for (const x in null) {} } catch(e) { setCssToHead([".",[1],"caught{}"]); } } f();', /sibling/, /caught/],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round37-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round38: global-object alias tracking, loop target preservation, and deterministic builtin throws', async () => {
  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();

  assert.deepEqual(extract([
    ...base,
    '(function(window){ (function(_C){ _C["./extra.wxss"] = [".", [1], "extra{}"]; })(window.__COMMON_STYLESHEETS__); })(window);',
  ]), ['./common.wxss', './extra.wxss', './page.wxss']);

  assert.deepEqual(extract([
    'if (false) { var window = {__COMMON_STYLESHEETS__: {}}; }',
    ...base,
    '(function(_C){ _C["./extra.wxss"] = [".", [1], "extra{}"]; })(window.__COMMON_STYLESHEETS__);',
  ]), ['./common.wxss', './extra.wxss', './page.wxss']);

  assert.deepEqual(extract([
    ...base,
    'function window(){}',
    '(function(_C){ _C["./evil.wxss"] = [".", [1], "evil{}"]; })(window.__COMMON_STYLESHEETS__);',
  ]), ['./common.wxss', './page.wxss']);

  assert.deepEqual(extract([
    ...base,
    'var window = {__COMMON_STYLESHEETS__: {}};',
    '(function(_C){ _C["./evil.wxss"] = [".", [1], "evil{}"]; })(window.__COMMON_STYLESHEETS__);',
  ]), ['./common.wxss', './page.wxss']);

  assert.deepEqual(extract([
    ...base,
    '(function(window){ (function(_C){ _C["./evil.wxss"] = [".", [1], "evil{}"]; })(window.__COMMON_STYLESHEETS__); })({__COMMON_STYLESHEETS__:{}});',
  ]), ['./common.wxss', './page.wxss']);

  assert.deepEqual(extract([
    ...base,
    'var global = window;',
    '(function(_C){ _C["./extra.wxss"] = [".", [1], "extra{}"]; })(global.__COMMON_STYLESHEETS__);',
  ]), ['./common.wxss', './extra.wxss', './page.wxss']);

  assert.deepEqual(extract([
    ...base,
    'var self = this;',
    '(function(_C){ _C["./extra.wxss"] = [".", [1], "extra{}"]; })(self.__COMMON_STYLESHEETS__);',
  ]), ['./common.wxss', './extra.wxss', './page.wxss']);

  assert.deepEqual(extract([
    ...base,
    '(function(_C){ _C = window.__COMMON_STYLESHEETS__ || {}; _C["./extra.wxss"] = [".", [1], "extra{}"]; })(__COMMON_STYLESHEETS__);',
  ]), ['./common.wxss', './extra.wxss', './page.wxss']);

  const cases = [
    ['function f(){ setCssToHead([".", [1], "inside{}"]); } try { for (var f of null) {} } catch(e) {} f();', /inside/, /sibling/],
    ['function f(){ setCssToHead([".", [1], "inside{}"]); } try { for (var f of []) {} } catch(e) {} f();', /inside/, /sibling/],
    ['function f(){ setCssToHead([".", [1], "inside{}"]); } try { for (var f in {}) {} } catch(e) {} f();', /inside/, /sibling/],
    ['try { for (const x of /a/) {} setCssToHead([".", [1], "dead{}"]); } catch(e) { setCssToHead([".", [1], "caught{}"]); } setCssToHead([".", [1], "after{}"]);', /caught[\s\S]*after/, /dead|sibling/],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round38-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round39: scoped global shadows, default undefined args, loop breaks, interleaved calls, and definite throws', async () => {
  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();

  for (const snippet of [
    'var {window} = {window:{x:1}};',
    'for (var window of [{x:1}]) {}',
    'for (var window = {x:1}; false;) {}',
    'try { var window = {x:1}; } catch(e) {}',
    'let {window} = {window:{x:1}};',
    'class window {}',
  ]) {
    assert.deepEqual(extract([...base, snippet, evilCall]), ['./common.wxss', './page.wxss'], snippet);
  }
  assert.deepEqual(extract([
    ...base,
    `function f(){ var {window} = {window:{x:1}}; ${evilCall} } f();`,
  ]), ['./common.wxss', './page.wxss']);

  assert.deepEqual(extract([
    ...base,
    `function f(){ let window = {x:1}; { let window = 1; window = globalThis; } ${evilCall} } f();`,
  ]), ['./common.wxss', './page.wxss']);
  assert.deepEqual(extract([
    ...base,
    `let window = {x:1}; { let window = 1; window = globalThis; } ${evilCall}`,
  ]), ['./common.wxss', './page.wxss']);
  assert.deepEqual(extract([
    ...base,
    '(function(window){ { let window = 1; window = {}; } (function(_C){ _C["./extra.wxss"]=[".",[1],"extra{}"]; })(window.__COMMON_STYLESHEETS__); })(window);',
  ]), ['./common.wxss', './extra.wxss', './page.wxss']);

  for (const assignment of [
    'var window = {} || window;',
    'var window = "x" || window;',
    'var window = 0 && window;',
  ]) {
    assert.deepEqual(extract([...base, assignment, evilCall]), ['./common.wxss', './page.wxss'], assignment);
  }
  assert.deepEqual(extract([
    ...base,
    `function f(){ var window = window; ${evilCall} } f();`,
  ]), ['./common.wxss', './page.wxss']);
  assert.deepEqual(extract([
    ...base,
    `function f(){ var window = window || {}; ${evilCall} } f();`,
  ]), ['./common.wxss', './page.wxss']);

  assert.deepEqual(extract([
    ...base,
    '(function(_C = __COMMON_STYLESHEETS__){ var _C = _C || {}; _C["./extra.wxss"]=[".",[1],"extra{}"]; })(undefined);',
  ]), ['./common.wxss', './extra.wxss', './page.wxss']);
  assert.deepEqual(extract([
    ...base,
    '(function(_C = __COMMON_STYLESHEETS__){ var _C = _C || {}; _C["./extra.wxss"]=[".",[1],"extra{}"]; })(void 0);',
  ]), ['./common.wxss', './extra.wxss', './page.wxss']);
  assert.deepEqual(extract([
    ...base,
    '(function(window = globalThis){ (function(_C){ _C["./extra.wxss"]=[".",[1],"extra{}"]; })(window.__COMMON_STYLESHEETS__); })(undefined);',
  ]), ['./common.wxss', './extra.wxss', './page.wxss']);

  const cases = [
    ['var i = 0; while (true) { __wxAppCode__["pages/a/index.wxss"] = setCssToHead([".",[1],"body{}"]); i++; if (i > 2) break; } __wxAppCode__["pages/a/index.wxss"] = setCssToHead([".",[1],"after{}"]);', /body\{\}[\s\S]*after/, /sibling/],
    ['var i = 0; do { __wxAppCode__["pages/a/index.wxss"] = setCssToHead([".",[1],"body{}"]); i++; if (i > 2) break; } while (true); __wxAppCode__["pages/a/index.wxss"] = setCssToHead([".",[1],"after{}"]);', /body\{\}[\s\S]*after/, /sibling/],
    ['var i = 0; for (;;) { __wxAppCode__["pages/a/index.wxss"] = setCssToHead([".",[1],"body{}"]); i++; if (i > 2) break; } __wxAppCode__["pages/a/index.wxss"] = setCssToHead([".",[1],"after{}"]);', /body\{\}[\s\S]*after/, /sibling/],
    ['var i = 0; while (true) { switch (i) { case 2: __wxAppCode__["pages/a/index.wxss"] = setCssToHead([".",[1],"case2{}"]); break; } i++; if (i > 2) break; } __wxAppCode__["pages/a/index.wxss"] = setCssToHead([".",[1],"after{}"]);', /case2\{\}[\s\S]*after/, /sibling/],
    ['for (const x of ["red","blue","red"]) { __wxAppCode__["pages/a/index.wxss"] = setCssToHead([".", [1], ".x{color:" + x + "}"]); }', /red[\s\S]*blue[\s\S]*red/, /sibling/],
    ['try { for (const x of new Date()) {} setCssToHead([".",[1],"dead{}"]); } catch (e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /caught[\s\S]*after/, /dead|sibling/],
    ['function g(){} try { for (const x of g) {} setCssToHead([".",[1],"dead{}"]); } catch (e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /caught[\s\S]*after/, /dead|sibling/],
    ['try { for (const x of Number(5)) {} setCssToHead([".",[1],"dead{}"]); } catch (e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /caught[\s\S]*after/, /dead|sibling/],
    ['function g(){ throw 1; } try { g(); setCssToHead([".",[1],"dead{}"]); } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /caught[\s\S]*after/, /dead|sibling/],
    ['function g(){ throw 1; } g(); setCssToHead([".",[1],"dead{}"]);', /sibling/, /dead/],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round39-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round40: default-param shadows, shadow-aware for-of throws, ignored-statement control flow, and definite throws', async () => {
  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';

  assert.deepEqual(extract([
    ...base,
    `(function(globalThis, window = globalThis){ ${evilCall} })({}, undefined);`,
  ]), ['./common.wxss', './page.wxss']);
  assert.deepEqual(extract([
    ...base,
    '(function(window, _C = window.__COMMON_STYLESHEETS__){ _C["./extra.wxss"] = [".",[1],"extra{}"]; })({}, undefined);',
  ]), ['./common.wxss', './page.wxss']);

  assert.deepEqual(extract([
    ...base,
    'while (false) { window = {}; }',
    '(function(_C){ _C["./extra.wxss"]=[".",[1],"extra{}"]; })(window.__COMMON_STYLESHEETS__);',
  ]), ['./common.wxss', './extra.wxss', './page.wxss']);
  assert.deepEqual(extract([
    ...base,
    'try { throw 1; window = {}; } catch(e) {}',
    '(function(_C){ _C["./extra.wxss"]=[".",[1],"extra{}"]; })(window.__COMMON_STYLESHEETS__);',
  ]), ['./common.wxss', './extra.wxss', './page.wxss']);
  assert.deepEqual(extract([
    ...base,
    'function boom(){throw 1;} try { boom(); window = {}; } catch(e) {}',
    '(function(_C){ _C["./extra.wxss"]=[".",[1],"extra{}"]; })(window.__COMMON_STYLESHEETS__);',
  ]), ['./common.wxss', './extra.wxss', './page.wxss']);
  assert.deepEqual(extract([
    ...base,
    `function f(){ var window = {}; try { throw 1; window = globalThis; } catch(e) {} ${evilCall} } f();`,
  ]), ['./common.wxss', './page.wxss']);

  const cases = [
    ['function Number(){ return [1,2]; } try { for (const x of Number()) {} setCssToHead([".",[1],"dead{}"]); } catch (e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /dead[\s\S]*after/, /caught|sibling/],
    ['function Date(){ return [1,2]; } try { for (const x of new Date()) {} setCssToHead([".",[1],"dead{}"]); } catch (e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /dead[\s\S]*after/, /caught|sibling/],
    ['var Number = function(){ return [1,2]; }; try { for (const x of Number()) {} setCssToHead([".",[1],"dead{}"]); } catch (e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /dead[\s\S]*after/, /caught|sibling/],
    ['function g(){} g[Symbol.iterator] = Array.prototype[Symbol.iterator]; try { for (const x of g) {} setCssToHead([".",[1],"dead{}"]); } catch (e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /dead[\s\S]*after/, /caught|sibling/],
    ['var i = 0; while (true) { setCssToHead([".",[1],"body{}"]); if (false) break; } setCssToHead([".",[1],"after{}"]);', /^\.body\{\}$/, /after|sibling/],
    ['var i = 0; do { setCssToHead([".",[1],"body{}"]); if (false) break; } while (true); setCssToHead([".",[1],"after{}"]);', /^\.body\{\}$/, /after|sibling/],
    ['var i = 0; for (;;) { setCssToHead([".",[1],"body{}"]); if (false) break; } setCssToHead([".",[1],"after{}"]);', /^\.body\{\}$/, /after|sibling/],
    ['function f(){ outer: { while (true) { if (window.flag) { break outer; } } } setCssToHead([".",[1],"after{}"]); } f();', /after/, /sibling/],
    ['for (let i = 0; i < 2; i++) { for (const x of ["a"]) { setCssToHead([".",[1],"A{}"]); } setCssToHead([".",[1],"B{}"]); }', /^\.A\{\}\.B\{\}$/, /sibling/],
    ['function f(x){ setCssToHead([".",[1],"shared{}"]); } f(1); f(2);', /^\.shared\{\}$/, /sibling/],
    ['function g(){ throw 1; } try { var x = g(); setCssToHead([".",[1],"dead{}"]); } catch (e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /caught[\s\S]*after/, /dead|sibling/],
    ['function g(){ throw 1; } var x; try { x = g(); setCssToHead([".",[1],"dead{}"]); } catch (e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /caught[\s\S]*after/, /dead|sibling/],
    ['function g(){ throw 1; } try { (g(), setCssToHead([".",[1],"dead{}"])); } catch (e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /caught[\s\S]*after/, /dead|sibling/],
    ['function g(){ throw 1; } try { foo(g(), setCssToHead([".",[1],"dead{}"])); } catch (e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /caught[\s\S]*after/, /dead|sibling/],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round40-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('idle I/O callbacks run immediately through CntEvent.check', () => {
  const event = new wu.CntEvent();
  const calls = [];
  event.check(() => calls.push('idle'));
  assert.deepEqual(calls, ['idle']);
  event.encount();
  event.check(() => calls.push('pending'));
  assert.deepEqual(calls, ['idle']);
  event.decount();
  assert.deepEqual(calls, ['idle', 'pending']);
});

test('round41: ignored statements preserve shadows, scoped iterators, finalizer returns, label exit, throw propagation, and cached call replay', async () => {
  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  for (const snippet of [
    'for (var i=0;i<1;i++){ window = {}; }',
    'try { var i=1; if(i===1){ window={}; } } catch(e) {}',
    'var flag=false; try { flag=true; if(flag){ window={}; } } catch(e) {}',
    'try { if(window){ window={}; } } catch(e) {}',
    'try { window.flag && (window={}); } catch(e) {}',
    'function g(){throw 1;} try { g = function(){}; g(); window={} } catch(e){}',
    'function g(){ try { throw 1; } finally { return; } } try { g(); window={} } catch(e){}',
  ]) {
    assert.deepEqual(extract([...base, snippet, evilCall]), ['./common.wxss', './page.wxss'], snippet);
  }
  for (const snippet of [
    '(function({window = globalThis}, _C = window.__COMMON_STYLESHEETS__){ _C["./extra.wxss"]=[".",[1],"extra{}"]; })({});',
    '(function({window}, _C = window.__COMMON_STYLESHEETS__){ _C["./extra.wxss"]=[".",[1],"extra{}"]; })({window: globalThis});',
    '(function([window = globalThis], _C = window.__COMMON_STYLESHEETS__){ _C["./extra.wxss"]=[".",[1],"extra{}"]; })([]);',
  ]) {
    assert.deepEqual(extract([...base, snippet]), ['./common.wxss', './extra.wxss', './page.wxss'], snippet);
  }

  const cases = [
    [
      'function g(){} g[Symbol.iterator]=Array.prototype[Symbol.iterator]; function h(){ function g(){} try { for (const x of g) {} setCssToHead([".",[1],"dead{}"]); } catch(e){ setCssToHead([".",[1],"caught{}"]); } } h(); try { for (const x of g) {} setCssToHead([".",[1],"outerDead{}"]); } catch(e){ setCssToHead([".",[1],"outerCaught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.outerDead\{\}\.after\{\}$/,
      /sibling|\.dead\{|outerCaught/,
    ],
    [
      'function g(){ try { throw 1; } finally { return; } } try { g(); setCssToHead([".",[1],"dead{}"]); } catch (e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /\.dead\{\}\.after\{\}$/,
      /caught|sibling/,
    ],
    [
      'function f(){ outer: { while (true) { if (window.flag) { break outer; } } setCssToHead([".",[1],"insideAfter{}"]); } setCssToHead([".",[1],"after{}"]); } f();',
      /^\.after\{\}$/,
      /insideAfter|sibling/,
    ],
    [
      'function g(){ throw 1; } try { var x = [g()]; setCssToHead([".",[1],"dead{}"]); } catch (e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'function g(){ throw 1; } function f(){ return g(); } try { f(); setCssToHead([".",[1],"dead{}"]); } catch (e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'function f(x){ setCssToHead([".",[1],".a{color:"+x+"}"]); } f("red"); f("blue"); f("red");',
      /color:red[\s\S]*color:blue[\s\S]*color:red/,
      /sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round41-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round42: ignored-statement shadows merge branches, loop labels, switches, destructuring defaults, and scoped iterator state', async () => {
  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  const allKeys = ['./common.wxss', './evil.wxss', './page.wxss'];
  const shadowKeys = ['./common.wxss', './page.wxss'];
  for (const snippet of [
    'function g(){ throw 1; } function h(){ NaN && g(); } try { h(); window = {}; } catch(e) {}',
    'function g(){ throw 1; } function h(){ ({}).x && g(); } try { h(); window = {}; } catch(e) {}',
    'function g(){ throw 1; } function h(){ Infinity-Infinity && g(); } try { h(); window = {}; } catch(e) {}',
    'function g(){ throw 1; } function h(){ window.__never && g(); } try { h(); window = {}; } catch(e) {}',
    'try { if (window.flag) { window = {}; } else { window = globalThis; } } catch(e) {}',
    'try { if (window.flag) { window = globalThis; } else { window = {}; } } catch(e) {}',
    'window = {}; try { window.flag && (window = globalThis); } catch(e) {}',
    'for (var i=0; i<3; i++) { if (i) window = {}; }',
    'var i=0; while (i<3) { i++; if (i===2) window = {}; }',
    'function g(){ try { throw 1; } finally { if (window.flag) return; } } try { g(); window = {}; } catch(e) {}',
    'function g(){ try { throw 1; } finally { while (true) { return; } } } try { g(); window = {}; } catch(e) {}',
    'try { var i=1; switch(i){case 1: window = {};} } catch(e){}',
    'for (; window = {}; ) {}',
    'try { var {a = (window = {})} = {}; } catch(e) {}',
    'function g(){ throw 1; } try { function g(){} g(); window = {}; } catch(e) {}',
  ]) {
    assert.deepEqual(extract([...base, snippet, evilCall]), shadowKeys, snippet);
  }
  assert.deepEqual(extract([
    ...base,
    'window = {}; try { let window = globalThis; } catch(e) {}',
    evilCall,
  ]), shadowKeys);
  assert.deepEqual(extract([
    ...base,
    'try { outer: { while (true) { break outer; } window = {}; } } catch(e) {}',
    evilCall,
  ]), allKeys);
  assert.deepEqual(extract([
    ...base,
    'window = {}; try { let window = globalThis; } catch(e) {}',
    evilCall,
  ]), shadowKeys);
  // X1 expectations: let declarations do not change the root alias state.
  assert.deepEqual(extract([
    ...base,
    'try { let window = {}; } catch(e) {}',
    evilCall,
  ]), allKeys);
  assert.deepEqual(extract([
    ...base,
    'for (let window of [{}]) {}',
    evilCall,
  ]), allKeys);
  assert.deepEqual(extract([
    ...base,
    'function g(){ throw 1; } try { g = g; g(); window = {}; } catch(e) {}',
    evilCall,
  ]), allKeys);
  assert.deepEqual(extract([
    ...base,
    'function g(){ throw 1; } try { var g = g; g(); window = {}; } catch(e) {}',
    evilCall,
  ]), allKeys);

  for (const [snippet, expectedPattern] of [
    ['(function({window}, _C = window.__COMMON_STYLESHEETS__){ _C["./extra.wxss"]=[".",[1],"extra{}"]; })({window: {}, window: globalThis});', ['./common.wxss', './extra.wxss', './page.wxss']],
    ['(function({window}, _C = window.__COMMON_STYLESHEETS__){ _C["./extra.wxss"]=[".",[1],"extra{}"]; })({window: globalThis, window: {}});', ['./common.wxss', './page.wxss']],
  ]) {
    assert.deepEqual(extract([...base, snippet]), expectedPattern, snippet);
  }

  const cases = [
    [
      'function g(){} if (window.flag) { g[Symbol.iterator]=Array.prototype[Symbol.iterator]; } try { for (const x of g) {} setCssToHead([".",[1],"dead{}"]); } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator]=undefined; try { for (const x of g) {} setCssToHead([".",[1],"dead{}"]); } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator]=null; try { for (const x of g) {} setCssToHead([".",[1],"dead{}"]); } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator]=Array.prototype[Symbol.iterator]; g=function(){}; try { for (const x of g) {} setCssToHead([".",[1],"dead{}"]); } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator]=Array.prototype[Symbol.iterator]; delete g[Symbol.iterator]; try { for (const x of g) {} setCssToHead([".",[1],"dead{}"]); } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'outer: while (true) { switch (1) { case 2: break outer; } } setCssToHead([".",[1],"after{}"]);',
      /^\.sibling\{\}$/,
      /after/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round42-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round43: completion analysis, loop/switch walking, computed destructuring keys, and iterator assignment state', async () => {
  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  const S = ['./common.wxss', './page.wxss'];
  const G = ['./common.wxss', './evil.wxss', './page.wxss'];
  const shadowCases = [
    'try { var i=1; switch(i){ case 1: window = {}; break; case 2: window = globalThis; } } catch(e){}',
    'try { for (var i=0; i<65; i++) { if (i === 64) window = {}; } } catch(e){}',
    'try { var i=0; while (i<65) { if (i === 64) window = {}; i++; } } catch(e){}',
    'try { var { [window = {}]: a } = {}; } catch(e) {}',
    'function g(){ try { throw 1; } finally { try { throw 2; } catch(e) { return; } } } try { g(); window = {}; } catch(e) {}',
    'try { switch(1){ case (window = {}, 1): break; } } catch(e){}',
  ];
  for (const snippet of shadowCases) {
    assert.deepEqual(extract([...base, snippet, evilCall]), S, snippet);
  }
  const globalCases = [
    'function g(){throw 1;} try { var {a = (window = {})} = g(); } catch(e){}',
    'function g(){ try { throw 1; } finally { do {} while(false); } } try { g(); window = {}; } catch(e) {}',
    'function g(){ try { throw 1; } finally { while (true) { break; } } } try { g(); window = {}; } catch(e) {}',
    'function g(){ try { throw 1; } finally { for(;;){break} } } try { g(); window = {}; } catch(e) {}',
    'window = {}; try { outer: for (let i=0; i<1; window = globalThis, i++) { continue outer; } } catch(e){}',
  ];
  for (const snippet of globalCases) {
    assert.deepEqual(extract([...base, snippet, evilCall]), G, snippet);
  }
  for (const snippet of [
    '(function({window}, _C = window.__COMMON_STYLESHEETS__){ _C["./extra.wxss"]=[".",[1],"extra{}"]; })({window: globalThis, ["a"]: 1});',
    '(function({window}, _C = window.__COMMON_STYLESHEETS__){ _C["./extra.wxss"]=[".",[1],"extra{}"]; })({["window"]: globalThis});',
    '(function({window}, _C = window.__COMMON_STYLESHEETS__){ _C["./extra.wxss"]=[".",[1],"extra{}"]; })({window: {}, ["window"]: globalThis});',
  ]) {
    assert.deepEqual(extract([...base, snippet]), ['./common.wxss', './extra.wxss', './page.wxss'], snippet);
  }

  const cases = [
    [
      'function g(){} g[Symbol.iterator]=Array.prototype[Symbol.iterator]; var g; try { for (const x of g) { setCssToHead([".",[1],"dead{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}\n?$/,
      /caught|dead|sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator]=Array.prototype[Symbol.iterator]; g[Symbol.iterator] ||= Array.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"dead{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}\n?$/,
      /caught|dead|sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator]=Array.prototype[Symbol.iterator]; g[Symbol.iterator] = g[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"dead{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}\n?$/,
      /caught|dead|sibling/,
    ],
    [
      'function g(){} function h(){ try { for (const x of g) {} setCssToHead([".",[1],"inside{}"]); } catch(e){ setCssToHead([".",[1],"catch{}"]); } } h(); g[Symbol.iterator]=Array.prototype[Symbol.iterator]; h();',
      /^\.catch\{\}\.inside\{\}\n?$/,
      /sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator]=Object.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"dead{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}\n?$/,
      /dead|sibling/,
    ],
    [
      'outer: while (true) { var s = 1; switch (s) { case 2: break outer; } } setCssToHead([".",[1],"dead{}"]);',
      /^\.sibling\{\}\n?$/,
      /dead/,
    ],
    [
      'switch(1){ case (setCssToHead([".",[1],"test{}"]), 1): break; } setCssToHead([".",[1],"after{}"]);',
      /^\.test\{\}\.after\{\}\n?$/,
      /sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round43-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round44: static extraction tracks looping throws, mixed control outcomes, switch defaults, and pattern targets', () => {
  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  const S = ['./common.wxss', './page.wxss'];
  const G = ['./common.wxss', './evil.wxss', './page.wxss'];
  const shadowCases = [
    'try { var i=0; while(true){ i++; if (i===2) throw 1; } } catch(e){ window = {}; }',
    'while(true){ try { if (Math.random() < 2) throw 1; else break; } catch(e){ window = {}; } break; }',
    'try { if (Math.random() < 2) { for (var i=0;i<2;i++) { if (Math.random() < 0.5) break; else continue; } window = {}; } } catch(e){}',
    'try { switch(1){ default: window = {}; break; case 2: break; case (String, 2): break; } } catch(e){}',
    'try { var x = String; switch(x){ case (window = {}, 1): break; } } catch(e){}',
    'function g(){ try { throw 1; } finally { switch(1){ case 1: return; } } } try { g(); window = {}; } catch(e) {}',
    'function g(){ try { throw 1; } finally { for (const x of [1]) { return; } } } try { g(); window = {}; } catch(e) {}',
    'function g(){ try { throw 1; } finally { for (const k in {a:1}) { return; } } } try { g(); window = {}; } catch(e) {}',
    'try { for ({a: window} of [{}]) {} } catch(e){}',
    'try { var i=0; for(;;){ i++; if (i===2) throw 1; } } catch(e){ window = {}; }',
  ];
  for (const snippet of shadowCases) {
    assert.deepEqual(extract([...base, snippet, evilCall]), S, snippet);
  }
  const globalCases = [
    'try { var i=0; while(true){ i++; if (i===2) throw 1; } window = {}; } catch(e){}',
    'function g(){ try {} finally { switch(1){ case 1: throw 1; } } } try { g(); window = {}; } catch(e) {}',
    'function g(){ try { throw 2; } finally { while (true) { throw 1; } } } try { g(); window = {}; } catch(e) {}',
    'function g(){ try { throw 2; } finally { L: { throw 1; } } } try { g(); window = {}; } catch(e) {}',
  ];
  for (const snippet of globalCases) {
    assert.deepEqual(extract([...base, snippet, evilCall]), G, snippet);
  }
});

test('round44: scanner iterator sources, switch case tests, and loop mutation state', async () => {
  const cases = [
    [
      'outer: while (true) { var s = 1; switch (s) { case 1: break outer; } } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
      /sibling|dead/,
    ],
    [
      'outer: while (true) { var s = 1; switch (s) { case undefined: break outer; } } setCssToHead([".",[1],"after{}"]);',
      /^\.sibling\{\}$/,
      /after/,
    ],
    [
      'while (true) { var flag = false; if (flag) break; } setCssToHead([".",[1],"dead{}"]);',
      /^\.sibling\{\}$/,
      /dead/,
    ],
    [
      'function g(){} g[Symbol.iterator] = 1 || Array.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"dead{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator] = 1 && Array.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"dead{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
      /caught|dead|sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator] ??= Array.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"dead{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
      /caught|dead|sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator] = null ?? Array.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"dead{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
      /caught|dead|sibling/,
    ],
    [
      'switch (1) { case (String, 1): break; case (setCssToHead([".",[1],"spec{}"]), 1): break; } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
      /spec|sibling/,
    ],
    [
      'var x = String; switch(x){ case (setCssToHead([".",[1],"test{}"]), 1): break; } setCssToHead([".",[1],"after{}"]);',
      /^\.test\{\}\.after\{\}$/,
      /sibling/,
    ],
    [
      'function C(){} C.prototype[Symbol.iterator] = function(){ return [1][Symbol.iterator](); }; function g(){} g[Symbol.iterator] = C.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"body{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.after\{\}$/,
      /caught|sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator] = [][Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"dead{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
      /caught|dead|sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round44-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round45: abrupt if/label/try/switch exits and bare var global redeclarations', () => {
  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  const S = ['./common.wxss', './page.wxss'];
  const G = ['./common.wxss', './evil.wxss', './page.wxss'];
  for (const snippet of [
    'function g(){ throw 1; } function f(){ if (true) return; g(); } try { f(); window = {}; } catch(e) {}',
    'function g(){ throw 1; } function f(){ lab: { return; } g(); } try { f(); window = {}; } catch(e) {}',
    'function g(){ throw 1; } function f(){ try { return; } finally {} g(); } try { f(); window = {}; } catch(e) {}',
    'function g(){ throw 1; } function f(){ switch (1) { case 1: return; } g(); } try { f(); window = {}; } catch(e) {}',
  ]) {
    assert.deepEqual(extract([...base, snippet, evilCall]), S, snippet);
  }
  assert.deepEqual(extract([...base, 'var window;', evilCall]), G);
});

test('round45: conditional prototype iterator mutations stay conservative', async () => {
  const cases = [
    [
      'function C(){} if (window.flag) { C.prototype[Symbol.iterator] = function(){ return [1][Symbol.iterator](); }; } function g(){} g[Symbol.iterator] = C.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"dead{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'function C(){} C.prototype[Symbol.iterator] = function(){ return [1][Symbol.iterator](); }; if (window.flag) { delete C.prototype[Symbol.iterator]; } function g(){} g[Symbol.iterator] = C.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"dead{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'function C(){} C.prototype[Symbol.iterator] = function(){ return [1][Symbol.iterator](); }; delete C.prototype[Symbol.iterator]; function g(){} g[Symbol.iterator] = C.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"dead{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round45-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round46: nullish sanitizer evaluates left once and stays linear', () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const script = 'var n = 0; function next(){ n++; return 1; } var x = next() ?? 0;';
  const sanitized = combineParseableScripts([script]);
  assert.equal(new Function(sanitized + ' return n;')(), 1);
  const chain = 'var x0=1,x1=2,x2=3,x3=4,x4=5,x5=6,x6=7,x7=8,x8=9,x9=10,x10=11,x11=12; ' +
    'var y = x0 ?? x1 ?? x2 ?? x3 ?? x4 ?? x5 ?? x6 ?? x7 ?? x8 ?? x9 ?? x10 ?? x11;';
  const chainSanitized = combineParseableScripts([chain]);
  assert.ok(chainSanitized.length < 5000, `chain output too large: ${chainSanitized.length}`);
  assert.equal(new Function(chainSanitized + ' return y;')(), 1);
});

test('round46: loop completion throws and abrupt branch shadow states propagate', () => {
  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  const S = ['./common.wxss', './page.wxss'];
  const G = ['./common.wxss', './evil.wxss', './page.wxss'];
  for (const snippet of [
    'function g(){ try {} finally { for (const c of "a") { throw 1; } } } try { g(); window = {}; } catch(e) {}',
    'function g(){ try {} finally { for (const k in [1]) { throw 1; } } } try { g(); window = {}; } catch(e) {}',
    'function g(){ try {} finally { for (const k in "a") { throw 1; } } } try { g(); window = {}; } catch(e) {}',
    'function g(){ switch(1){ case 1: throw 1; } } try { g(); window = {}; } catch(e) {}',
    'function g(){ for (const c of [1]) { throw 1; } } try { g(); window = {}; } catch(e) {}',
    'function g(){ for (const c of "a") { throw 1; } } try { g(); window = {}; } catch(e) {}',
    'function g(){ while(true){ throw 1; } } try { g(); window = {}; } catch(e) {}',
  ]) {
    assert.deepEqual(extract([...base, snippet, evilCall]), G, snippet);
  }
  for (const snippet of [
    'try { window = {}; if (window.cond) throw 1; window = globalThis; } catch(e) {}',
    'try { lab: { window = {}; if (window.cond) break lab; window = globalThis; } } catch(e){}',
    'try { while(true){ window = {}; if (window.cond) break; window = globalThis; } } catch(e){}',
  ]) {
    assert.deepEqual(extract([...base, snippet, evilCall]), S, snippet);
  }
});

test('round46: iterator assignment, builtin prototype kinds, and function.length', async () => {
  const cases = [
    [
      'function g(){} g[Symbol.iterator] = Array.prototype[Symbol.iterator]; g[Symbol.iterator] += g[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"body{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator] = function(){ return [1][Symbol.iterator](); }; g[Symbol.iterator] += g[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"body{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator] = Map.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"body{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
    [
      'function g(a){} g[Symbol.iterator] = Map.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"body{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator] = String.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"body{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.after\{\}$/,
      /caught|sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator] = Set.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"body{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
    [
      'function g(){} g[Symbol.iterator] = Uint8Array.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"body{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
    [
      'var n=0; function g(a, b = 1){ n++; } g[Symbol.iterator] = Array.prototype[Symbol.iterator]; for (const x of g) { n++; } setCssToHead([".",[1],"n"+n+"{}"]);',
      /^\.n1\{\}$/,
      /sibling/,
    ],
    [
      'function g(a = 1){} g[Symbol.iterator] = Array.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"body{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
      /body|caught|sibling/,
    ],
    [
      'function g(...r){} g[Symbol.iterator] = Array.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"body{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
      /body|caught|sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round46-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round47: labeled statements and plain-object for-of throws', () => {
  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  const S = ['./common.wxss', './page.wxss'];
  const G = ['./common.wxss', './evil.wxss', './page.wxss'];
  for (const snippet of [
    'lbl: { window = {}; }',
    'lbl: for (const x of [1]) { window = {}; }',
    'outer: { inner: { window = {}; } }',
  ]) {
    assert.deepEqual(extract([...base, snippet, evilCall]), S, snippet);
  }
  for (const snippet of [
    'function f(){ for (const x of {}) {} } try { f(); window = {}; } catch(e) {}',
    'function f(){ for (const x of {a:1}) {} } try { f(); window = {}; } catch(e) {}',
  ]) {
    assert.deepEqual(extract([...base, snippet, evilCall]), G, snippet);
  }
});

test('round47: labeled switch breaks and overwritten Array iterator prototype', async () => {
  const cases = [
    [
      'var o = {x: 1}; if ((o.x ?? 2) === 1) { setCssToHead([".",[1],"a{}"]); } setCssToHead([".",[1],"b{}"]);',
      /^\.a\{\}\.b\{\}$/,
      /sibling/,
    ],
    [
      'outer: for (let i=0;i<2;i++) { switch (i) { case 0: break outer; } setCssToHead([".",[1],"one{}"]); } setCssToHead([".",[1],"two{}"]);',
      /^\.two\{\}$/,
      /one|sibling/,
    ],
    [
      'Array.prototype[Symbol.iterator] = function(){ return [1][Symbol.iterator](); }; function g(){} g[Symbol.iterator] = Array.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.after\{\}$/,
      /caught|sibling/,
    ],
    [
      'Array.prototype[Symbol.iterator] = function(){ return [1][Symbol.iterator](); }; function g(){} g[Symbol.iterator] = [][Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.after\{\}$/,
      /caught|sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round47-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round48: iterator prototype mutations, nested labeled breaks, and sanitizer function headers', () => {
  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  const S = ['./common.wxss', './page.wxss'];
  assert.deepEqual(extract([
    ...base,
    'Array.prototype[Symbol.iterator] = function*(){}; function g(){ for (const x of [1]) { throw 1; } } try { g(); window = {}; } catch(e){}',
    evilCall,
  ]), S);
  assert.deepEqual(extract([
    ...base,
    'try { function h(){ outer: { inner: { break outer; } throw 1; } } h(); window = {}; } catch(e){}',
    evilCall,
  ]), S);
  const {combineParseableScripts, parseScript} = require('./wxappUnpacker/wuStatic.js');
  const arrowSanitized = combineParseableScripts(['var f = x => x ?? 2;']);
  assert.doesNotThrow(() => parseScript(arrowSanitized), arrowSanitized);
  assert.match(arrowSanitized, /var f = x =>/);
});

test('round48: static for-of iterators and prototype self-assignment', async () => {
  const cases = [
    [
      'Array.prototype[Symbol.iterator] = function*(){}; for (const x of [1,2]) { setCssToHead([".",[1],"dead{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'delete Array.prototype[Symbol.iterator]; try { for (const x of [1]) { setCssToHead([".",[1],"dead{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'String.prototype[Symbol.iterator] = function*(){}; for (const x of "ab") { setCssToHead([".",[1],"dead{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'setCssToHead([".",[1],"before{}"]); Array.prototype[Symbol.iterator] = Array.prototype[Symbol.iterator]; function g(a){} g[Symbol.iterator] = Array.prototype[Symbol.iterator]; for (const x of g) { setCssToHead([".",[1],"dead{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.before\{\}\.dead\{\}\.after\{\}$/,
      /sibling/,
    ],
    [
      'setCssToHead([".",[1],"before{}"]); Array.prototype[Symbol.iterator] = Array.prototype[Symbol.iterator] || function(){}; function g(){} g[Symbol.iterator] = Array.prototype[Symbol.iterator]; for (const x of g) { setCssToHead([".",[1],"dead{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.before\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'function render(a = 1 ?? 2) { setCssToHead([".",[1],"a{}"]); } render(); setCssToHead([".",[1],"after{}"]);',
      /^\.a\{\}\.after\{\}$/,
      /sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round48-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round49: parenthesized concise arrows and conditional prototype mutations', async () => {
  const {combineParseableScripts, parseScript} = require('./wxappUnpacker/wuStatic.js');
  for (const source of [
    'var css = () => ([".", [1], window.__theme?.css || "base{}"]);',
    'var f = x => ({ a: x?.y });',
    'var f = x => (x ?? 2);',
  ]) {
    const sanitized = combineParseableScripts([source]);
    assert.doesNotThrow(() => parseScript(sanitized), sanitized);
    assert.match(sanitized, /=>\s*\(/, sanitized);
  }
  const body = 'setCssToHead([".",[1],"before{}"]); if (window.flag) { Array.prototype[Symbol.iterator] = function*(){}; } for (const x of [1]) {} setCssToHead([".",[1],"after{}"]);';
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round49-'));
  fs.writeFileSync(path.join(directory, 'page-frame.html'), [
    '<html><head><script>',
    'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
    body,
    '</script><script src="app-wxss.js"></script></head></html>',
  ].join(''));
  fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
    const css = walk(directory)
      .filter(file => file.endsWith('.wxss'))
      .map(file => fs.readFileSync(file, 'utf8'))
      .join('\n');
    assert.match(css, /^\.before\{\}\.after\{\}$/, body);
    assert.doesNotMatch(css, /sibling/, body);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('round50: sanitizer patterns/templates and labeled loop completions', async () => {
  const {combineParseableScripts, parseScript} = require('./wxappUnpacker/wuStatic.js');
  const parseable = source => {
    const output = combineParseableScripts([source]);
    assert.doesNotThrow(() => parseScript(output), output);
    return output;
  };
  parseable('var a = null; [a] = [1 ?? 2];');
  const objectAssignment = parseable('var o={}; ({a: o.x} = {a: 1 ?? 2});');
  assert.doesNotThrow(() => new Function(objectAssignment)());
  const restIife = parseable('var restResult; (function({a, ...rest}) { restResult = [a, rest]; })({a:1,b:2});');
  assert.deepEqual(new Function(restIife + ' return restResult;')(), [1, {b: 2}]);
  const template = parseable('var css = `a${1 ?? 2}b`;');
  assert.equal(new Function(template + ' return css;')(), 'a1b');

  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  const G = ['./common.wxss', './evil.wxss', './page.wxss'];
  for (const snippet of [
    'function g(){ try { throw 1; } finally { lbl: while(true){ break lbl; } } } try { g(); window = {}; } catch(e) {}',
    'function g(){ try { throw 1; } finally { switch(1){ case 1: lbl: while(true){ break lbl; } } } } try { g(); window = {}; } catch(e) {}',
    'function g(){ try { throw 1; } finally { lbl: { while(true){ break lbl; } } } } try { g(); window = {}; } catch(e) {}',
  ]) {
    assert.deepEqual(extract([...base, snippet, evilCall]), G, snippet);
  }

  const cases = [
    [
      'setCssToHead([".",[1],"before{}"]); function g(){} g[Symbol.iterator]=function(){return [1][Symbol.iterator]();}; for (const x of g) { Array.prototype[Symbol.iterator]=function(){}; } for (const x of [1]) { setCssToHead([".",[1],"dead{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.before\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'setCssToHead([".",[1],"before{}"]); Array.prototype[Symbol.iterator]=function(){return [1][Symbol.iterator]();}; if (window.flag) { Array.prototype[Symbol.iterator]=1; } for (const x of [1]) { setCssToHead([".",[1],"dead{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.before\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'var list=[{}]; for (const {css = window.theme?.css ?? []} of list) { setCssToHead([".",[1],"lost{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.lost\{\}\.after\{\}$/,
      /sibling/,
    ],
    [
      'try { throw {}; } catch ({message = window.err?.message ?? "x"}) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /sibling/,
    ],
    [
      '(function({a, ...rest}) { setCssToHead([".",[1],"rest{}"]); })({a:1}); setCssToHead([".",[1],"after{}"]);',
      /^\.rest\{\}\.after\{\}$/,
      /sibling/,
    ],
    [
      'var css = `a${1 ?? 2}b`; setCssToHead([".",[1],css+"{}"]); setCssToHead([".",[1],"after{}"]);',
      /^\.a1b\{\}\.after\{\}$/,
      /sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round50-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round51: logical member assignment side effects, return-vs-throw, compound prototype additions', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  for (const source of [
    'var i=0; var arr=[]; arr[i++] ??= 5; var n=i;',
    'var i=0; var arr=[]; arr[i++] ||= 5; var n=i;',
    'var i=0; var arr=[9]; var r=arr[i++] &&= 5; var n=i;',
  ]) {
    const sanitized = combineParseableScripts([source]);
    assert.deepEqual(new Function(sanitized + ' return [i, n];')(), [1, 1], source);
  }

  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  assert.deepEqual(extract([
    ...base,
    'function g(){ if (window.flag) return; throw 1; } try { g(); window = {}; } catch(e) {}',
    evilCall,
  ]), ['./common.wxss', './page.wxss']);
  assert.deepEqual(extract([
    ...base,
    'function g(){ if (window.flag) throw 1; throw 2; } try { g(); window = {}; } catch(e) {}',
    evilCall,
  ]), ['./common.wxss', './evil.wxss', './page.wxss']);

  const cases = [
    [
      'var i = 0; var arr = []; arr[i++] ??= 5; setCssToHead([".",[1],"n"+i+"{}"]);',
      /^\.n1\{\}$/,
      /sibling/,
    ],
    [
      'var i = 0; var arr = []; arr[i++] ||= 5; setCssToHead([".",[1],"n"+i+"{}"]);',
      /^\.n1\{\}$/,
      /sibling/,
    ],
    [
      'Array.prototype[Symbol.iterator] += function(){}; try { for (const x of [1]) { setCssToHead([".",[1],"dead{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /dead|sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round51-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round52: await barriers, iterator updates, prototype uncertainty, and pending abrupt states', async () => {
  const {combineParseableScripts, parseScript} = require('./wxappUnpacker/wuStatic.js');
  const awaitOutput = combineParseableScripts([
    'async function f(){ var z = window?.x; var y = await Promise.resolve(1); return await y; }',
  ]);
  assert.doesNotThrow(() => parseScript(awaitOutput), awaitOutput);
  assert.match(awaitOutput, /var y = \(await/);
  assert.match(awaitOutput, /return \(await/);

  const symbolOutput = combineParseableScripts([
    'var i=0; var arr=[{}]; (arr[i++])[Symbol.iterator] ||= function(){}; var n=i;',
  ]);
  assert.equal(new Function(symbolOutput + ' return n;')(), 1);

  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  const G = ['./common.wxss', './evil.wxss', './page.wxss'];
  for (const snippet of [
    'function g(x){ switch(x){case 1: break;} throw 2; } try { g(); window = {}; } catch(e) {}',
    'try { for (;;) { try { if (window.flag) { window = {}; break; } } finally { throw 1; } } } catch (e) {}',
    'function g(){ try { throw 1; } finally { if (window.flag) throw 2; } } try { g(); window = {}; } catch(e) {}',
  ]) {
    assert.deepEqual(extract([...base, snippet, evilCall]), G, snippet);
  }

  const cases = [
    [
      'async function f(){ var z = window?.x; return await 1; setCssToHead([".",[1],"dead{}"]); } f(); setCssToHead([".",[1],"real{}"]);',
      /^\.real\{\}$/,
      /dead|sibling/,
    ],
    [
      'var i=0; var arr=[]; (arr[i++])[Symbol.iterator] ||= function(){}; setCssToHead([".",[1],"n"+i+"{}"]);',
      /^\.n1\{\}$/,
      /n2|sibling/,
    ],
    [
      'try { Array.prototype[Symbol.iterator]++; for (const x of [1]) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
    [
      'setCssToHead([".",[1],"before{}"]); Array.prototype[Symbol.iterator]=function(){}; if (window.flag) { Array.prototype[Symbol.iterator]=1; } try { for (const x of [1]) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.before\{\}\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round52-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round53: rest shadowing, template terminators, statement preservation, and branch merges', async () => {
  const {combineParseableScripts, parseScript} = require('./wxappUnpacker/wuStatic.js');
  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  const S = ['./common.wxss', './page.wxss'];

  const restSource = [
    base[0],
    '(function({a, ..._C}) { _C["./evil.wxss"] = [".",[1],"evil{}"]; })({a:1});',
  ].join('\n');
  const restSanitized = combineParseableScripts([restSource]);
  assert.match(restSanitized, /function\(__seewx_nc_\d+(?:, \.\.\.__seewx_nc_\d+)?\) \{var __seewx_nc_\d+ = __seewx_nc_\d+\["a"\], a = __seewx_nc_\d+, _C = __seewx_rest\(/);
  assert.deepEqual(Object.keys(_internals.extractStaticStylesheetData(restSanitized)).sort(), ['./page.wxss']);

  for (const terminator of ['\u2028', '\u2029']) {
    const source = `var css = \`a\${1 ?? 2}${terminator}b\`; setCssToHead([".",[1],css]);`;
    const output = combineParseableScripts([source]);
    assert.doesNotThrow(() => parseScript(output), output);
    assert.equal(output.includes(terminator), false, output);
    assert.match(output, terminator === '\u2028' ? /\\u2028/ : /\\u2029/, output);
  }

  const catchOutput = combineParseableScripts([
    'try { setCssToHead([".",[1],"body{}"]); } catch /* c */ { setCssToHead([".",[1],"caught{}"]); }',
  ]);
  assert.doesNotThrow(() => parseScript(catchOutput), catchOutput);
  assert.match(catchOutput, /catch \(__seewx_error\)/);

  for (const snippet of [
    'function g(){ lbl: { do { break lbl; } while(false); throw 1; } } try { g(); window = {}; } catch(e) {}',
    'function g(){ outer: for (const y of [1]) { for (const x of [1]) { continue outer; } throw 1; } } try { g(); window = {}; } catch(e) {}',
    'function g(){ outer: for (const y in {a:1}) { for (const x in {b:1}) { continue outer; } throw 1; } } try { g(); window = {}; } catch(e) {}',
    'function g(){ switch(1){ case 1: if (window.flag = true) return; case 2: throw 1; } } try { g(); window = {}; } catch(e) {}',
    'function g(){ switch(1){ case 1: if (window.flag = true) return; case 2: break; } throw 1; } try { g(); window = {}; } catch(e) {}',
  ]) {
    assert.deepEqual(extract([...base, snippet, evilCall]), S, snippet);
  }

  const cases = [
    [
      'if (false) var c = 1 ?? 2, d = 3; setCssToHead([".",[1],"d"+d+"{}"]);',
      /^\.dundefined\{\}$/,
      /d3|sibling/,
    ],
    [
      'function g(){ if (true) return new Date(1 ?? 2); setCssToHead([".",[1],"dead{}"]); } g(); setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
      /dead|sibling/,
    ],
    [
      'function g(){ throw new Error(1 ?? 2); } try { g(); } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /sibling/,
    ],
    [
      'try { Array.prototype[Symbol.iterator] &&= 1; for (const x of [1]) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
    [
      'setCssToHead([".",[1],"before{}"]); Array.prototype[Symbol.iterator]=function(){}; if (window.flag = true) { Array.prototype[Symbol.iterator]=1; } else { Array.prototype[Symbol.iterator]=2; } for (const x of [1]) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.before\{\}$/,
      /body|after|sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round53-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round54: exhaustive branch prototype merges and labeled do-while continuations', async () => {
  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  assert.deepEqual(extract([
    ...base,
    'function g(){ lbl: do { continue lbl; } while (true); throw 2; } try { g(); window = {}; } catch(e) {}',
    evilCall,
  ]), ['./common.wxss', './page.wxss']);
  assert.deepEqual(extract([
    ...base,
    'function g(){ lbl: do { continue lbl; } while (false); throw 2; } try { g(); window = {}; } catch(e) {}',
    evilCall,
  ]), ['./common.wxss', './evil.wxss', './page.wxss']);

  const cases = [
    [
      'if (window.flag) { Array.prototype[Symbol.iterator]=1; } else { Array.prototype[Symbol.iterator]=2; } try { for (const x of [1]) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
    [
      'Array.prototype[Symbol.iterator]=1; if (window.flag) { Array.prototype[Symbol.iterator]=function(){return [1][Symbol.iterator]();}; } else { Array.prototype[Symbol.iterator]=function(){return [1][Symbol.iterator]();}; } try { for (const x of [1]) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
      /body|caught|sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round54-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round55: comment-aware method detection, inner function contexts, callable unknowns, and toggle-fallthrough', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  for (const source of [
    'var log=0; var a={get b(){ log++; return {}; }}; a.b[Symbol.iterator] ||= function(){};',
    'var log=0; var a={get b(){ log++; return {}; }}; a.b[Symbol.iterator] ??= function(){};',
    'var log=0; var a={get b(){ log++; return {}; }}; a.b[Symbol.iterator] &&= function(){};',
  ]) {
    const output = combineParseableScripts([source]);
    assert.equal(new Function(output + ' return log;')(), 1, source);
  }

  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  const S = ['./common.wxss', './page.wxss'];
  const G = ['./common.wxss', './evil.wxss', './page.wxss'];
  for (const [snippet, expected] of [
    ['function g(){ lbl: do { continue lbl; } while (false); throw 2; } try { g(); window = {}; } catch(e) {}', G],
    ['function g(){ lbl: do { continue lbl; } while (true); throw 2; } try { g(); window = {}; } catch(e) {}', S],
    ['function g(){ outer: for (const y of [1]) { do { continue outer; } while(false); throw 1; } } try { g(); window = {}; } catch(e) {}', S],
  ]) {
    assert.deepEqual(extract([...base, snippet, evilCall]), expected, snippet);
  }

  const cases = [
    [
      'Array.prototype[Symbol.iterator] = 1; Array.prototype[Symbol.iterator] = Array.prototype[Symbol.iterator] || function(){ return [1][Symbol.iterator](); }; try { for (const x of [1]) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
    [
      'Array.prototype[Symbol.iterator] = 1; Array.prototype[Symbol.iterator] ||= function(){ return [1][Symbol.iterator](); }; try { for (const x of [1]) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
    [
      'function C(){} if (window.flag) { C.prototype[Symbol.iterator] = function(){ return [1][Symbol.iterator](); }; } else { C.prototype[Symbol.iterator] = function(){ return [1][Symbol.iterator](); }; } function g(){} g[Symbol.iterator] = C.prototype[Symbol.iterator]; try { for (const x of g) { setCssToHead([".",[1],"body{}"]); } } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.after\{\}$/,
      /caught|sibling/,
    ],
    [
      'if (window.flag) { Array.prototype[Symbol.iterator] = 1; } try { for (const x of [1]) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round55-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round56: single-evaluation logical members, iterator value states, and nested label conditions', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const getterSource = 'var log=0; var a={get prototype(){ log++; return {}; }}; a.prototype[Symbol.iterator] ||= function(){};';
  assert.equal(new Function(combineParseableScripts([getterSource]) + ' return log;')(), 1);
  const definePropertySource = 'var log=0; var o={}; Object.defineProperty(o, Symbol.iterator, {get(){ log++; return function(){}; }, configurable:true}); o[Symbol.iterator] ??= function(){};';
  assert.equal(new Function(combineParseableScripts([definePropertySource]) + ' return log;')(), 1);
  const arrayAccessorSource = [
    'var log=0;',
    'var orig=Object.getOwnPropertyDescriptor(Array.prototype, Symbol.iterator);',
    'try {',
    '  Object.defineProperty(Array.prototype, Symbol.iterator, {',
    '    get(){ log++; return function(){ return [][Symbol.iterator](); }; },',
    '    set(){ log+=10; },',
    '    configurable: true,',
    '  });',
    '  Array.prototype[Symbol.iterator] ||= function(){};',
    '} finally {',
    '  Object.defineProperty(Array.prototype, Symbol.iterator, orig);',
    '}',
  ].join('\n');
  assert.equal(new Function(combineParseableScripts([arrayAccessorSource]) + ' return log;')(), 1);

  const base = [
    'var _C = {"./page.wxss": [".", [1], "page{}"]};',
    'var __COMMON_STYLESHEETS__ = {"./common.wxss": [".", [1], "common{}"]};',
  ];
  const extract = lines => Object.keys(_internals.extractStaticStylesheetData(lines.join('\n'))).sort();
  const evilCall = '(function(_C){ _C["./evil.wxss"] = [".",[1],"evil{}"]; })(window.__COMMON_STYLESHEETS__);';
  assert.deepEqual(extract([
    ...base,
    'function g(){ a: b: do { continue a; } while (true); throw 2; } try { g(); window = {}; } catch(e) {}',
    evilCall,
  ]), ['./common.wxss', './page.wxss']);

  const cases = [
    [
      'Array.prototype[Symbol.iterator] = 0; Array.prototype[Symbol.iterator] = Array.prototype[Symbol.iterator] || function(){ return { next: function(){ return {done:true}; } }; }; try { for (const x of [1]) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
      /body|caught|sibling/,
    ],
    [
      'Array.prototype[Symbol.iterator] ??= 1; try { for (const x of [1]) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.after\{\}$/,
      /caught|sibling/,
    ],
    [
      'var g = {}; g[Symbol.iterator] = 1; Array.prototype[Symbol.iterator] = g[Symbol.iterator] || function(){ return { next: function(){ return {done:true}; } }; }; try { for (const x of [1]) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round56-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round57: logical assignment short-circuit evaluation and scalar sanitizer semantics', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  assert.equal(new Function(combineParseableScripts(['const x = 1; x ||= 2;']) + ' return x;')(), 1);
  assert.equal(new Function(combineParseableScripts(['const x = 1; x ??= 2;']) + ' return x;')(), 1);
  assert.equal(new Function(combineParseableScripts(['const x = 0; x &&= 2;']) + ' return x;')(), 0);
  const setterSource = [
    'var log=[];',
    'Object.defineProperty(globalThis, "__seewx_lx", {',
    '  get(){ log.push("get"); return 1; },',
    '  set(){ log.push("set"); },',
    '  configurable: true,',
    '});',
    'try { __seewx_lx ||= 2; } finally { delete globalThis.__seewx_lx; }',
    'return log.join(",");',
  ].join('\n');
  assert.equal(new Function(combineParseableScripts([setterSource]) + '\n')(), 'get');
  const nullishSource = [
    'var log=0;',
    'Object.defineProperty(globalThis, "__seewx_g", {',
    '  get(){ log++; return 0; },',
    '  configurable: true,',
    '});',
    'try { var r = __seewx_g ?? 5; } finally { delete globalThis.__seewx_g; }',
    'return [r, log];',
  ].join('\n');
  assert.deepEqual(new Function(combineParseableScripts([nullishSource]) + '\n')(), [0, 1]);

  const cases = [
    [
      'Array.prototype[Symbol.iterator] ||= (Array.prototype[Symbol.iterator] = 0, 0); try { for (const x of [1]) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.after\{\}$/,
      /caught|sibling/,
    ],
    [
      'function x(){ if (0) return; } x[Symbol.iterator] = 1; x[Symbol.iterator] ||= (x[Symbol.iterator] = function(){ return { next: function(){ return {done:true}; } }; }, function(){ return { next: function(){ return {done:true}; } }; }); try { for (const v of x) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
    [
      'Array.prototype[Symbol.iterator] ??= (Array.prototype[Symbol.iterator] = 0, 0); try { for (const x of [1]) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.after\{\}$/,
      /caught|sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round57-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round58: sanitizer temp declarations preserve directive prologues', () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  for (const source of [
    '"use strict"; var x = 0; x ||= 1; function f(){ return this; } return typeof f();',
    '"use strict"; var x = 0; var y = x ?? 5; function f(){ return this; } return typeof f();',
  ]) {
    const output = combineParseableScripts([source]);
    assert.equal(new Function(output)(), 'undefined', source);
  }
});

test('round59: sanitized identifier logical assignments preserve iterator augmentation on short-circuit', async () => {
  const cases = [
    [
      'function x(){ if (0) return; } x[Symbol.iterator] = function(){ return { next: function(){ return {done:true}; } }; }; x ||= 1; try { for (const v of x) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
      /body|caught|sibling/,
    ],
    [
      'function x(){ if (0) return; } x[Symbol.iterator] = function(){ return { next: function(){ return {done:true}; } }; }; x ??= 1; try { for (const v of x) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
      /body|caught|sibling/,
    ],
    [
      'var x = 0; x ||= 1; try { for (const v of x) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
      /body|sibling/,
    ],
  ];
  for (const [body, expect, reject] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round59-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n');
      assert.match(css, expect, body);
      assert.doesNotMatch(css, reject, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round60: nullish sanitization does not depend on a shadowable undefined binding', () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  for (const [source, expected] of [
    ['return (function(undefined){ var x = void 0; return x ?? 5; })(1);', 5],
    ['return (function(undefined){ var x = void 0; var y = x ?? 5; return y; })(1);', 5],
    ['return (function(undefined){ var x = void 0; x ??= 5; return x; })(1);', 5],
    ['return (function(undefined){ var o = {x: void 0}; o.x ??= 5; return o.x; })(1);', 5],
    ['return (function(undefined){ var o = {x: void 0}; return o.x ?? 5; })(1);', 5],
  ]) {
    const output = combineParseableScripts([source]);
    assert.equal(new Function(output)(), expected, source);
  }
});

test('round61: augmented non-function identifiers classify logical assignments by variable value', async () => {
  const cases = [
    [
      'var x = 0; x[Symbol.iterator] = function(){ return { next: function(){ return {done:true}; } }; }; x ||= setCssToHead([".",[1],"right{}"]); setCssToHead([".",[1],"after{}"]);',
      /\.right\{\}\.after\{\}/,
    ],
    [
      'var x = 0; x[Symbol.iterator] = function(){ return { next: function(){ return {done:true}; } }; }; x &&= setCssToHead([".",[1],"right{}"]); setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
    ],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round61-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round62: for-of respects custom iterators on known non-function identifiers', async () => {
  const empty = 'function(){ return { next: function(){ return {done:true}; } }; }';
  const yieldOnce = 'function(){ var i = 0; return { next: function(){ return i++ < 1 ? {done:false,value:1} : {done:true}; } }; }';
  const cases = [
    [
      `var x = {}; x[Symbol.iterator] = ${yieldOnce}; try { for (const v of x) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);`,
      /^\.body\{\}\.after\{\}$/,
    ],
    [
      `var x = [1,2]; x[Symbol.iterator] = ${empty}; try { for (const v of x) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);`,
      /^\.after\{\}$/,
    ],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round62-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round63: async iterator factories are not inferred as empty iterators', async () => {
  const body = 'var x = {}; x[Symbol.iterator] = async function(){ return { next: function(){ return {done:true}; } }; }; try { for (const v of x) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);';
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round63-'));
  fs.writeFileSync(path.join(directory, 'page-frame.html'), [
    '<html><head><script>',
    'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
    body,
    '</script><script src="app-wxss.js"></script></head></html>',
  ].join(''));
  fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
    const css = walk(directory)
      .filter(file => file.endsWith('.wxss'))
      .map(file => fs.readFileSync(file, 'utf8'))
      .join('\n')
      .replace(/\s+/g, '');
    assert.match(css, /^\.caught\{\}\.after\{\}$/, body);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('round64: duplicate iterator properties use the effective last definition', async () => {
  const body = 'var x = {}; x[Symbol.iterator] = function(){ var i = 0; return { next: function(){ return {done:true}; }, next: function(){ return i++ < 1 ? {done:false,value:1} : {done:true}; } }; }; try { for (const v of x) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);';
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round64-'));
  fs.writeFileSync(path.join(directory, 'page-frame.html'), [
    '<html><head><script>',
    'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
    body,
    '</script><script src="app-wxss.js"></script></head></html>',
  ].join(''));
  fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
    const css = walk(directory)
      .filter(file => file.endsWith('.wxss'))
      .map(file => fs.readFileSync(file, 'utf8'))
      .join('\n')
      .replace(/\s+/g, '');
    assert.match(css, /^\.body\{\}\.after\{\}$/, body);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('round65: throwing iterator factories, unknown arrayLike arity, and spread evaluation stay conservative', async () => {
  const cases = [
    [
      'var x = {}; x[Symbol.iterator] = function(){ throw 1; return { next: function(){ return {done:true}; } }; }; try { for (const v of x) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
    ],
    [
      'var x = {}; x[Symbol.iterator] = function(){ var y = undefined.foo; return { next: function(){ return {done:true}; } }; }; try { for (const v of x) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
    ],
    [
      'var g = true ? function(a, b){} : function(c, d){}; g[Symbol.iterator] = Array.prototype[Symbol.iterator]; for (const x of g) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.after\{\}$/,
    ],
    [
      'var x = {}; x[Symbol.iterator] = function(){ return { next: function(){ return {done:true}; }, [Symbol.iterator]: undefined.foo }; }; try { for (const v of x) {} } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
    ],
    [
      'var x = {}; x[Symbol.iterator] = function(){ return { ...undefined.foo, next: function(){ return {done:true}; } }; }; try { for (const v of x) {} } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
    ],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round65-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const spread = combineParseableScripts(['var base={a:1,b:2}; var o={...base,b:3}; return o;']);
  assert.deepEqual(new Function(spread)(), {a: 1, b: 3});
});

test('round66: generator and parameter iterator outcomes follow runtime semantics', async () => {
  const cases = [
    [
      'var x = {}; x[Symbol.iterator] = function*(){ yield 1; var y = undefined.foo; }; try { for (const v of x) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.caught\{\}\.after\{\}$/,
    ],
    [
      'var x = {}; x[Symbol.iterator] = function*(){}; for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
    ],
    [
      'var x = {}; x[Symbol.iterator] = function*(){ return { next: function(){ return {done:true}; } }; }; for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
    ],
    [
      'var x = {}; x[Symbol.iterator] = function(a = undefined.foo){ return { next: function(){ return {done:false,value:1}; } }; }; try { for (const v of x) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
    ],
    [
      'var x = {}; x[Symbol.iterator] = function({y}){ return { next: function(){ return {done:true}; } }; }; try { for (const v of x) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
    ],
    [
      'var x = {}; x[Symbol.iterator] = function(){ return { next: function(){ var z = undefined.foo; return {done:true}; } }; }; try { for (const v of x) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
    ],
    [
      'var x = {}; x[Symbol.iterator] = function(){ var undefined = {foo:1}; var y = undefined.foo; return { next: function(){ return {done:true}; } }; }; try { for (const v of x) { setCssToHead([".",[1],"body{}"]); } } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
    ],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round66-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round67: generator yield expressions and scoped undefined shadowing match runtime', async () => {
  const cases = [
    [
      'var x={};x[Symbol.iterator]=function*(){return yield 1;};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.after\{\}$/,
    ],
    [
      'var x={};x[Symbol.iterator]=function*(){var y=yield 1;};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.after\{\}$/,
    ],
    [
      'var x={};x[Symbol.iterator]=function*(){throw yield 1;};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.caught\{\}\.after\{\}$/,
    ],
    [
      'var x={};x[Symbol.iterator]=function(){var y=undefined.foo;{let undefined={foo:1};}return{next:function(){return{done:true};}};};try{for(const v of x){}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
    ],
    [
      'var x={};x[Symbol.iterator]=function(){var y=undefined.foo;try{}catch(undefined){}return{next:function(){return{done:true};}};};try{for(const v of x){}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
    ],
    [
      'var x={};x[Symbol.iterator]=function undefined(){var y=undefined.foo;return{next:function(){return{done:true};}};};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
    ],
    [
      'var undefined={foo:1};var x={};x[Symbol.iterator]=function(){var y=undefined.foo;return{next:function(){return{done:true};}};};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
    ],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round67-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round67: object spread lowering preserves intrinsic Object and prototype semantics', () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  for (const [source, expected] of [
    ['function f(Object){ return {...{a:1}}; } return f(null);', {a: 1}],
    ['var p={x:1}; var o={...{a:1}, __proto__: p}; return [o.a, Object.getPrototypeOf(o)===p];', [1, true]],
    ['var p={x:1}; var o={__proto__: p, ...[{a:1}][0]}; return [o.a, Object.getPrototypeOf(o)===p];', [1, true]],
    ['var p={x:1}; var o={...{a:1}, __proto__: 5}; return [o.a, Object.getPrototypeOf(o)===Object.prototype];', [1, true]],
    ['var s={a:1, get b(){ return 2; }}; var o={...s, c:3}; return [o.a,o.b,o.c];', [1, 2, 3]],
    ['var o={...null, ...undefined, ..."ab"}; return Object.keys(o);', ['0', '1']],
  ]) {
    const output = combineParseableScripts([source]);
    assert.deepEqual(new Function(output)(), expected, source);
  }
});

test('round68: generator logical and conditional yield expressions are detected', async () => {
  const cases = [
    [
      'var x={};x[Symbol.iterator]=function*(){return (false || (yield 1));};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.after\{\}$/,
    ],
    [
      'var x={};x[Symbol.iterator]=function*(){return (true ? (yield 1) : 0);};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.after\{\}$/,
    ],
    [
      'var x={};x[Symbol.iterator]=function*(){throw (false || (yield 1));};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.body\{\}\.caught\{\}\.after\{\}$/,
    ],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round68-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round68: object spread lowering handles literal keys and null prototype', () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  for (const [source, expected] of [
    ["var a={y:2}; var o={...a, 'x':1}; return [o.x,o.y];", [1, 2]],
    ['var a={y:2}; var o={...a, 1:3}; return [o[1],o.y];', [3, 2]],
    ['var o={...{a:1}, __proto__: null}; return [Object.getPrototypeOf(o)===null, Object.keys(o)];', [true, ['a']]],
  ]) {
    const output = combineParseableScripts([source]);
    assert.deepEqual(new Function(output)(), expected, source);
  }
});

test('round69: lexical undefined shadow, constant-truthy branches, and tagged template throws', async () => {
  const cases = [
    [
      'var x={};x[Symbol.iterator]=function(){let undefined={foo:1};var y=undefined.foo;return{next:function(){return{done:true};}};};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
    ],
    [
      'var x={};x[Symbol.iterator]=function*(){return ([] || (yield 1));};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
    ],
    [
      'var x={};x[Symbol.iterator]=function*(){return ([] ? 0 : (yield 1));};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
    ],
    [
      'var x={};x[Symbol.iterator]=function*(){undefined.x`a`;};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
    ],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round69-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const source = 'var k={};k[Symbol.toPrimitive]=function(){return Symbol.iterator;};var o={...{},[k]:1};return [Object.getOwnPropertySymbols(o).length,Object.keys(o),o[Symbol.iterator]];';
  assert.deepEqual(new Function(combineParseableScripts([source]))(), [1, [], 1]);
});

test('round70: generator constant nullish paths and spread key snapshots match runtime', async () => {
  const cases = [
    [
      'var x={};x[Symbol.iterator]=function*(){return (undefined ? (yield 1) : 0);};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
    ],
    [
      'var x={};x[Symbol.iterator]=function*(){return ((0,0) ? (yield 1, undefined.x) : undefined.x);};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.caught\{\}\.after\{\}$/,
    ],
    [
      'var x={};x[Symbol.iterator]=function*(){var undefined=1;return (undefined ?? (yield 1));};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);',
      /^\.after\{\}$/,
    ],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round70-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const source = 'var s=Symbol.for("late");var o={get a(){o[s]=1;return 2;}};var r={...o};return Object.getOwnPropertySymbols(r).length;';
  assert.equal(new Function(combineParseableScripts([source]))(), 0);
});

test('round71: generator constant tracking and lexical undefined TDZ match runtime', async () => {
  const loop = fn => `var x={};x[Symbol.iterator]=${fn};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const catchLoop = fn => `var x={};x[Symbol.iterator]=${fn};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('function*(){return (null ?? (yield 1));}'), /^\.body\{\}\.after\{\}$/],
    [loop('function*(){return (-1 ? (yield 1) : 0);}'), /^\.body\{\}\.after\{\}$/],
    [loop('function*(){var a=0;a=1;return (a && (yield 1));}'), /^\.body\{\}\.after\{\}$/],
    [loop('function*(){return (-1 && (yield 1));}'), /^\.body\{\}\.after\{\}$/],
    [loop('function*(){var a=0;a++;return (a ? (yield 1) : 0);}'), /^\.body\{\}\.after\{\}$/],
    [loop('function*(){var a=0;return (a=1, a ? (yield 1) : 0);}'), /^\.body\{\}\.after\{\}$/],
    [loop('function*(){var a=0;var b=(a=1);return (a ? (yield 1) : 0);}'), /^\.body\{\}\.after\{\}$/],
    [catchLoop('function*(){let undefined=null;return undefined.x;}'), /^\.caught\{\}\.after\{\}$/],
    [catchLoop('function(){var y=undefined.x;let undefined={foo:1};return {next:function(){return {done:true};}};}'), /^\.caught\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round71-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round72: generator branch isolation, assignment/update evaluation, and destructuring constants', async () => {
  const cases = [
    ['var x={};x[Symbol.iterator]=function*(){var u=[1][0];return u && (yield 1);};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.body\{\}\.after\{\}$/],
    ['var x={};x[Symbol.iterator]=function*(){var u=[1][0];return u ? (yield 1) : 0;};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.body\{\}\.after\{\}$/],
    ['var x={};x[Symbol.iterator]=function*(){var a=0;var u=[1][0];u ? (a=1) : (a=0);return a && (yield 1);};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.body\{\}\.after\{\}$/],
    ['var x={};x[Symbol.iterator]=function*(){var o={};o[yield 1]=2;};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.body\{\}\.after\{\}$/],
    ['var x={};x[Symbol.iterator]=function*(){var o={};o[(void 0).x] = yield 1;};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.caught\{\}\.after\{\}$/],
    ['var x={};x[Symbol.iterator]=function*(){var o={x:0};o[yield 1]++;};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.body\{\}\.after\{\}$/],
    ['var x={};x[Symbol.iterator]=function*(){var o={};o[(void 0).x]++;return yield 1;};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.caught\{\}\.after\{\}$/],
    ['var x={};x[Symbol.iterator]=function*(){var a=1;var {a}={a:0};return a && (yield 1);};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.after\{\}$/],
    ['var x={};x[Symbol.iterator]=function*(){let [undefined]=[null];return undefined ?? (yield 1);};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.body\{\}\.after\{\}$/],
    ['var x={};x[Symbol.iterator]=function*(){let undefined;return undefined ?? (yield 1);};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.body\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round72-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const proxySource = 'var once=0;var sym=Symbol("extra");var p=new Proxy({},{ownKeys:function(){once+=1;return once===1?["a"]:[sym];},getOwnPropertyDescriptor:function(){return {value:1,enumerable:true,configurable:true};},get:function(){return 1;}});var r={...p};return [once,Reflect.ownKeys(r).map(String)];';
  assert.deepEqual(new Function(combineParseableScripts([proxySource]))(), [1, ['a']]);
});

test('round73: destructuring defaults/computed keys and live spread descriptors match runtime', async () => {
  const cases = [
    ['var x={};x[Symbol.iterator]=function*(){var o=unknownSource;var {a=1}=o;return a && (yield 1);};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.body\{\}\.after\{\}$/],
    ['var x={};x[Symbol.iterator]=function*(){var o=unknownSource;var {a=1}=o;return a===2?(yield 1):0;};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.body\{\}\.after\{\}$/],
    ['var x={};x[Symbol.iterator]=function*(){var k="a";var {[k]:v}={a:1};return v && (yield 1);};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.body\{\}\.after\{\}$/],
    ['var x={};x[Symbol.iterator]=function*(){var {a=1}=null;return a && (yield 1);};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.caught\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round73-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const source = 'var src={get a(){delete this.b;return 1;},b:2};var r={...src};return [Object.keys(r).join(","),Object.prototype.hasOwnProperty.call(r,"b")];';
  assert.deepEqual(new Function(combineParseableScripts([source]))(), ['a', false]);
});

test('round74: destructuring sources/keys/pattern evaluation and update truthiness match runtime', async () => {
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const catchLoop = body => `var x={};x[Symbol.iterator]=function*(){${body}};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var {length}="abc";return length && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var [c]="ab";return c && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var {[true]:v}={true:1};return v && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [catchLoop('var {[(void 0).a]:v}={};return (yield 1);'), /^\.caught\{\}\.after\{\}$/],
    [catchLoop('var {a=(void 0).b}={};return (yield 1);'), /^\.caught\{\}\.after\{\}$/],
    [catchLoop('var {a:{b}}={a:null};return (yield 1);'), /^\.caught\{\}\.after\{\}$/],
    [loop('var {[yield 1]:v}={};return 1;'), /^\.body\{\}\.after\{\}$/],
    [loop('var a=1;return (a++ && (yield 1));'), /^\.body\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round74-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const source = 'var once=0;var p=new Proxy({a:1},{ownKeys:function(){once++;return ["a"];},getOwnPropertyDescriptor:function(){once++;return {value:1,enumerable:true,configurable:true};},get:function(){return 1;}});var r={...p};return [once,Object.keys(r).join(",")];';
  assert.deepEqual(new Function(combineParseableScripts([source]))(), [2, 'a']);
});

test('round75: update read ordering, rest patterns, destructuring assignments, and Reflect capture', async () => {
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const catchLoop = body => `var x={};x[Symbol.iterator]=function*(){${body}};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var a=1;var b=(a + a++);return (b===2) && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [catchLoop('var [...[{a}]]=[null];return yield 1;'), /^\.caught\{\}\.after\{\}$/],
    [loop('var [...[{a=(yield 1)}]]=[{}];return 1;'), /^\.body\{\}\.after\{\}$/],
    [loop('var [...r]=[];return r && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var v;({[(yield 1)]:v}={});'), /^\.body\{\}\.after\{\}$/],
    [catchLoop('var v;[v=(void 0).x]=[];return yield 1;'), /^\.caught\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round75-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const source = 'var saved=globalThis.Reflect;globalThis.Reflect={ownKeys:function(){return ["z"];},getOwnPropertyDescriptor:function(){return {enumerable:true,value:9};}};var r={...{a:1}};globalThis.Reflect=saved;return [Object.keys(r).join(","),r.a,r.z];';
  assert.deepEqual(new Function(combineParseableScripts([source]))(), ['a', 1, undefined]);
});

test('round76: unknown branch constants, assignment expressions, and update evaluation order', async () => {
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const catchLoop = body => `var x={};x[Symbol.iterator]=function*(){${body}};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var a={}.a || 1;a && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var c={}.c || 1;return (c ? (yield 1) : 0);'), /^\.body\{\}\.after\{\}$/],
    [catchLoop('var a={}.a || 1;a && null.x;'), /^\.caught\{\}\.after\{\}$/],
    [loop('var a=0;(a=1) && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var a=0,b=(a=1);return b && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var k=0;var {[k++]:a}={0:1,1:2};return a < 2 && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var k=0,a;a=k++;return a && (yield 1);'), /^\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round76-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round77: inherited members, sequence side effects, and assignment RHS ordering', async () => {
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var a="abc".constructor;return a && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var a=1;var b=(a--,a);return b && (yield 1);'), /^\.after\{\}$/],
    [loop('var a=0;a=(a++,a);return a && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var k=0,o={};var r=(o[k=1]=k);return r && (yield 1);'), /^\.body\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round77-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round78: template truthiness, lexical TDZ, function values, and computed proto keys', async () => {
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const catchLoop = body => `var x={};x[Symbol.iterator]=function*(){${body}};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var u="";var a=`${u}`;return a && (yield 1);'), /^\.after\{\}$/],
    [catchLoop('var a=undefined;let undefined=1;return yield 1;'), /^\.caught\{\}\.after\{\}$/],
    [loop('var f=function(){};return f && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var o={["__proto__"]:0};return o.__proto__ && (yield 1);'), /^\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round78-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round79: generator branch/mutation/TDZ semantics and object rest lowering', async () => {
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const catchLoop = body => `var x={};x[Symbol.iterator]=function*(){${body}};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('return (function(){return true})() ? (yield 1) : 0;'), /^\.body\{\}\.after\{\}$/],
    [loop('return (function(){return true})() && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var f=function(){return true};return f() && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var f=()=>true;return f() ? (yield 1) : 0;'), /^\.body\{\}\.after\{\}$/],
    [loop('var k=0,o={};o[k++]=5;return o[0] && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [catchLoop('undefined = 1; let undefined; return yield 1;'), /^\.caught\{\}\.after\{\}$/],
    [catchLoop('[undefined] = [1]; let undefined; return yield 1;'), /^\.caught\{\}\.after\{\}$/],
    [catchLoop('undefined = (yield 1); let undefined; return yield 2;'), /^\.body\{\}\.caught\{\}\.after\{\}$/],
    [loop('var o={};o.x=1;return o.x && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var o={x:1};o.x=0;return o.x ? (yield 1) : 0;'), /^\.after\{\}$/],
    [loop('var o={x:1};o.x++;return o.x ? (yield 1) : 0;'), /^\.body\{\}\.after\{\}$/],
    [loop('var o={x:1};delete o.x;return o.x ? (yield 1) : 0;'), /^\.after\{\}$/],
    [loop('var o={x:1};o.x+=1;return o.x>1 && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var o={x:0};[o.x]=[2];return o.x && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var o={x:0};var p=o;o.x=1;return p.x && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var a=[];a.push(1);var n=a.push(2);return n===2 && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var a=[1];a.pop();return a.length && (yield 1);'), /^\.after\{\}$/],
    [loop('return ("a" in {a:1}) && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('return ("b" in {a:1}) ? (yield 1) : 0;'), /^\.after\{\}$/],
    [catchLoop('("a" in null); return yield 1;'), /^\.caught\{\}\.after\{\}$/],
    [catchLoop('(1 instanceof null); return yield 1;'), /^\.caught\{\}\.after\{\}$/],
    [catchLoop('(1 instanceof {}); return yield 1;'), /^\.caught\{\}\.after\{\}$/],
    [loop('var {a,...r}={0:1,1:2};return r[0] && (yield 1);'), /^\.body\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round79-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const restCases = [
    'var {a,...r}={a:1,b:2}; return [a,r];',
    'var r; ({a: r, ...r} = {a:1,b:2}); return r;',
    'var k="a"; var {[k]:v, ...r}={a:1,b:2}; return [v,r];',
    'var {x:{a,...r}, ...s}={x:{a:1,b:2},c:3}; return [a,r,s];',
    'function f({a,...r}){ return [a,r]; } return f({a:1,b:2});',
    'var f=({a,...r})=>[a,r]; return f({a:1,b:2});',
    'try { throw {a:1,b:2}; } catch ({a,...r}) { return [a,r]; }',
    'var out=[]; for (const {a,...r} of [{a:1,b:2}]) out.push([a,r]); return out;',
    'var out=[],a,r; for ({a,...r} of [{a:1,b:2}]) out.push([a,r]); return out;',
    'var [{a,...r}] = [{a:1,b:2}]; return [a,r];',
    'var [{a,...r} = {a:1,b:2}] = []; return [a,r];',
    'function f([{a,...r}]){ return [a,r]; } return f([{a:1,b:2}]);',
  ];
  for (const source of restCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
});

test('round80: object rest scoping/coercion/order/defaults and remaining generator edge cases', async () => {
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const catchLoop = body => `var x={};x[Symbol.iterator]=function*(){${body}};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var a=[];a[String.fromCharCode(112,117,115,104)](1);return a.length && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var k=0,o={};[o[k]=(k=1,5)]=[];return o[1] && (yield 1);'), /^\.after\{\}$/],
    [loop('var k=0,o={};[o[k]=(k=1,5)]=[];return o[0] && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('return (delete [].length) && (yield 1);'), /^\.after\{\}$/],
    [loop('var o={};return (delete o.x) && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [catchLoop("return (function(){return (function(){throw new Error('x');})();})() && (yield 1);"), /^\.caught\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round80-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const restCases = [
    "var a='outer'; try { throw {a:'inner',b:2}; } catch ({a,...r}) {} return a;",
    'var calls=0; var key={toString(){calls++;return calls===1?"a":"b";}}; var {[key]:v,...r}={a:1,b:2}; return [v,r,calls];',
    'var log=[]; var src={x:{get a(){log.push("inner-a");return 1;},b:2},get y(){log.push("outer-y");return 3;}}; var {x:{a,...r},y}=src; return [log,a,r,y];',
    'function f({a,...r}=(0,{a:1,b:2}), x=1){ return [a,r,x]; } return f();',
  ];
  for (const source of restCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
});

test('round81: rest param body/scope preservation and generator edge cases', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const restCases = [
    'var f=({a,...r})=>({a,r}); return f({a:1,b:2});',
    'var f=({a,...r})=>(a); return f({a:1,b:2});',
    'function f({a,...r}={a:5,b:1}, x=a){ return x; } return f();',
    'function f({a,...r}={a:5,b:1}, x=r){ return x; } return f();',
    'function f({a,...r}, x=a, y=2){ return [a,r,x,y]; } return f({a:1,b:2});',
  ];
  for (const source of restCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const catchLoop = body => `var x={};x[Symbol.iterator]=function*(){${body}};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('return (delete "abc".length) && (yield 1);'), /^\.after\{\}$/],
    [loop('return (delete "abc"[0]) && (yield 1);'), /^\.after\{\}$/],
    [loop('return (delete "abc".x) && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [catchLoop('return String.fromCharCode(65) && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var o={x:0};(function(){o.x=1})();return o.x && (yield 1);'), /^\.body\{\}\.after\{\}$/],
    ['var x={};x[Symbol.iterator]=function*(String){return String.fromCharCode(65) && (yield 1);};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.caught\{\}\.after\{\}$/],
    [loop('var v=0;(function(){v=1})();return v && (yield 1);'), /^\.body\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round81-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round82: parameter scope/rest patterns, IIFE scope/closure, spread calls, and computed keys', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const staticCases = [
    'var y=5; function f({a,...r}, x = y){ var y = 2; return x; } return f({a:1});',
    'function f({a,...r}, b=c, c=1){ return b; } try { return f({a:1}); } catch(e){ return e.name; }',
    'function f(...{a,...r}){ return r[0].a; } return f({a:1});',
    'function f(...{a,...r}){ return [a,r]; } return f({a:1,c:2});',
  ];
  for (const source of staticCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const catchLoop = body => `var x={};x[Symbol.iterator]=function*(){${body}};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var v=5;return (function(){var v;return v;})()&&(yield 1);'), /^\.after\{\}$/],
    [loop('var a=[];return a.push(...[])&&(yield 1);'), /^\.after\{\}$/],
    [loop('var a=[];return a.push(...[1])&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('return String.fromCharCode(...[])&&(yield 1);'), /^\.after\{\}$/],
    [catchLoop('return String.fromCodePoint(-1)&&(yield 1);'), /^\.caught\{\}\.after\{\}$/],
    [loop('var k=0;var {[(function(){k=k+1;return k;})()]:a}={1:10,2:20};return (k===1&&a===10)&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var f=(function(){var v=1;return function(){return v;};})();return f()&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var v=0;(function(){v+=1;})();return (v===1)&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
    ['var x={};x[Symbol.iterator]=function(){return {next:function(String){return {value:String.fromCharCode(65),done:true};}};};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);', /^\.caught\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round82-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round83: wrapped generator/async bodies, parameter var binding, lexical rest lowering, hoisted shadows, and branch propagation', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  assert.deepEqual(new Function(combineParseableScripts([
    'function* g({a,...r}={a:1,b:2}){yield 1;} return g().next();',
  ]))(), {value: 1, done: false});
  assert.equal(await new Function(combineParseableScripts([
    'async function f({a,...r}={a:1,b:2}){return a;} return f();',
  ]))(), 1);
  const staticCases = [
    'function f({a,...r}){var a;return a;} return f({a:1,b:2});',
    'function f({a,...r}){var a=2;return a;} return f({a:1,b:2});',
    'const {a=1,...r}={b:2}; return [a,r];',
    'return (function({a=1,...r}, b){return [a,r,b];})({b:2},3);',
    'try{throw {a:1,b:2};}catch({a=1,...r}){return [a,r];}',
    'for (const {a=1,...r} of [{b:2}]) {} return 1;',
  ];
  for (const source of staticCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const catchLoop = body => `var x={};x[Symbol.iterator]=function*(){${body}};try{for(const v of x){setCssToHead([".",[1],"body{}"]);}}catch(e){setCssToHead([".",[1],"caught{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [catchLoop('var a=String.fromCharCode(65);var String;return a&&(yield 1);'), /^\.caught\{\}\.after\{\}$/],
    [catchLoop('var a=String.fromCharCode(65);function String(){}return a&&(yield 1);'), /^\.caught\{\}\.after\{\}$/],
    [catchLoop('var a=String.fromCharCode(65);var String=null;return a&&(yield 1);'), /^\.caught\{\}\.after\{\}$/],
    [loop('return (Date.now()>0)&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('return (Date.now()>0)?(yield 1):0;'), /^\.body\{\}\.after\{\}$/],
    [catchLoop('var f=(function(){return function(){};})();var a=null;f();var b=a.x;return b&&(yield 1);'), /^\.caught\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round83-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round84: parameter var destructuring/for-head bindings, closure locality, and block function hoisting', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const staticCases = [
    'function f({a,...r}){var before = a; var {a}={a:9}; return before;} return f({a:1,b:2});',
    'function f({a,...r}){var before = a; var [a]=[9]; return before;} return f({a:1,b:2});',
    'function f({a,...r}){var before = a; var {x:a}={x:9}; return before;} return f({a:1,b:2});',
    'function f({a,...r}){for (var a in {}) {} return a;} return f({a:1,b:2});',
    'function f({a,...r}){for (var a = a + 1; false; ) {} return a;} return f({a:1,b:2});',
  ];
  for (const source of staticCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var v=0;var f=(function(){var v=10;return function(){return v;};})();f();return v&&(yield 1);'), /^\.after\{\}$/],
    [loop('var v=0;var f=(function(){return function(){return v;};})();v=10;return f()&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var g=0;(function(){g=1;function g(){}})();return g&&(yield 1);'), /^\.after\{\}$/],
    [loop('var a=String;if(false){function String(){}}return a&&(yield 1);'), /^\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round84-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round85: wrapped parameter-binding rewrites preserve loop control flow and fresh destructuring locals', () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const cases = [
    "var log=''; function f({a,...rest}) { var cond=false; if (cond) for (var a=0,j=0; a<2; a++) { log+='x'; } return log; } return f({a:1});",
    "'use strict'; function f({a,...rest}) { var [a,b]=[1,2]; return b; } return f({a:{},rest:1});",
    "'use strict'; function f({a,...rest}) { for (var [a,b] of [[1,2]]) {} return b; } return f({a:{},rest:1});",
    "'use strict'; function f({a,...rest}) { for (var {x:a,y:b} of [{x:1,y:2}]) {} return b; } return f({a:{},rest:1});",
    "var log=''; function f({a,...rest}) { for (var a=(log+='a',1), j=(log+='j',2); false;) {} return [log,a,j]; } return f({a:0});",
  ];
  for (const source of cases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
});

test('round86: binding rewrites inside unbraced bodies, mixed for-init patterns, and for-of bound rest', () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const cases = [
    "'use strict'; function f({a,...rest}) { while (false) var [a,b] = [1,2]; return [a,b]; } return f({a:0,rest:1});",
    "'use strict'; function f({a,...rest}) { var out=0; if (true) var [a,b] = [1,2]; else out=3; return [a,b,out]; } return f({a:0,rest:1});",
    "'use strict'; function f({a,...rest}) { for (var a = a + 1, [b] = [2]; false;) {} return a; } return f({a:0,rest:1});",
    "'use strict'; function f({a,...rest}) { for (var {x:a, ...o} of []) {} return a; } return f({a:5,rest:1});",
    "'use strict'; function f({a,...rest}) { var out=[]; for (var {x:a, ...o} of [{x:3,y:4}]) out.push([a,o]); return [a,out]; } return f({a:5,rest:1});",
  ];
  for (const source of cases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
});

test('round87: object-rest var bindings, loop prelude scoping, and closure/branch precision', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const staticCases = [
    'function f({a,...r}){ var before=a; var {a,...r2}={a:9}; return before; } return f({a:1,b:2});',
    'function f({a,...r}){ var before=a; var {p:{a},...r2}={p:{a:9},b:2}; return before; } return f({a:1,b:2});',
    'function f({a,...r}){ var out=[]; for (var {a,b} of [[1,2]]) { let b=9; out.push([a,b]); } return [a,out]; } return f({a:5,b:2});',
    'function f({a,...r}){ var out=[]; for (var {a,...o} of [{a:1,b:2}]) { let o=7; out.push(o); } return [a,out]; } return f({a:5,b:2});',
    'function f({a,...r}){ var before=a; for (var {p:{a},...r2} of [{p:{a:9},b:2}]) {} return [before,a,r2]; } return f({a:1,b:2});',
  ];
  for (const source of staticCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var f=(function(){ return (function(){ return function(){ return y; }; })(); var y; })(); return f()&&(yield 1);'), /^\.after\{\}$/],
    [loop('var v=1;var f=(function(){var v=2;return (function(){return function(){return v;};})();})();return (f()===2)&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var flag=true;return flag?(yield 1):(null).x;'), /^\.body\{\}\.after\{\}$/],
    [loop('var flag=true;return flag?1:(null).x;'), /^\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round87-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round88: sequence precedence, pattern splitting, parameter environments, and live closure layers', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const staticCases = [
    "var log=[]; var {a,...q} = (log.push('s'), {a:2,b:3}); return [log,a,q];",
    "'use strict'; function f({x,...r}){ var x = (1, 2); return x; } return f({x:0});",
    "'use strict'; function f({x,...r}){ var [x] = (1, [2]); return x; } return f({x:0});",
    "'use strict'; function f({x,...rest}){ for (var {a,...q} = (1, {a:2,b:3}), i=0; i<1; i++) {} return [a,q]; } return f({x:0});",
    "'use strict'; function f({q,...rest}){ var before=q; var {p:{q = /'/}, ...r} = {p:{}}; return before; } return f({q:1});",
    "'use strict'; function f({q,...rest}){ var before=q; for (var {p:{q = /'/}, ...r} of [{p:{}}]) {} return before; } return f({q:1});",
    "'use strict'; function f({q,...rest}){ var before=q; for (var {p:{q = /* } */ 2}, ...r} = {p:{}}; false;) {} return before; } return f({q:1});",
    "'use strict'; function f({x,...r}, g=()=>x){ var x=9; return [g(),x]; } return f({x:1});",
    "'use strict'; function f(x, {a,...r}, g=()=>x){ var x=9; return [g(),x]; } return f(1,{a:2});",
    "'use strict'; function f({a,...r}, g=()=>a){ for (var {a,...q} of [{a:9,b:2}]) {} return [g(),a,q]; } return f({a:1});",
    "'use strict'; function f(g=()=>x, ...[{x,...r}]){ return [g(),x]; } return f(undefined,{x:1});",
    "'use strict'; function f(g=()=>x, ...[{x,...r}]){ var x=9; return [g(),x]; } return f(undefined,{x:1});",
  ];
  for (const source of staticCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var g=(function(){var u=2;var f=(function(){return function(){return u;};})();u=0;return f;})();return g()?(yield 1):0;'), /^\.after\{\}$/],
    [loop('var g=(function(){var u=0;var f=(function(){return function(){return u;};})();u=3;return f;})();return (g())&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var g=(function(){var v=0;return (function(){return (function(){return function(){return v;};})();})();})();return g()?(yield 1):0;'), /^\.after\{\}$/],
    [loop('var v=0;var g=(function(){var v=10;return (function(){return (function(){return function(){return v;};})();})();})();return g()&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round88-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round89: nested method binding scope, block functions, arguments identity, modern forms, and closure scope chains', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const staticCases = [
    "'use strict'; function f({x,...r}, g=()=>x){ var o={m(){ var x; return x; }}; x=7; return [g(),x]; } return f({x:1});",
    "'use strict'; function f({x,...r}){ var x; if (1) { function x(){} } return [typeof x, x]; } return f({x:1});",
    "'use strict'; function f({x,...r}, g=()=>x){ var x; if (1) { function x(){} } return g()===x; } return f({x:1});",
    "function f({x,...r}, g=()=>arguments){ return g() === arguments; } return f({x:1});",
    "function* f({x,...r}, g=()=>arguments){ yield g() === arguments; } return f({x:1}).next().value;",
    "function* f({x,...r}){ var inner=function(){return arguments;}; yield inner(1)[0] + arguments[0].x; } return f({x:2}).next().value;",
    "var x = new Array(1 ?? 2); return x.length;",
    "var tag=function(s,v){return s[0]+v+s[1];}; var x=tag`a${1 ?? 2}b`; return x;",
    "var A=class{m(){return window?.x;}}; return typeof A;",
  ];
  for (const source of staticCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var g=0;var f=(function(){return function(){return g;};})();var r=(function(){var g=9;return f();})();return r&&(yield 1);'), /^\.after\{\}$/],
    [loop('var g=0;var s=(function(){return function(){g=7;return 1;};})();var r=(function(){var g=9;s();return g;})();return (r===9)&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var f=(function(){var u=0;var set=(function(){return function(){u=1;};})();return function(){set();return u;};})();return f()&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var f=(function(){var u=1;var set=(function(){return function(){u=2;};})();return function(){set();return function(){return u;};};})();var g=f();return (g()===2)&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var f=(function(){return function(){g=7;return 1;};})();let g=0;f();return g&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var g=1;var get=function(){return g;};var r=(function(){var g=0;return get();})();return r&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var r=(function(){var g=0;var get=function(){return g;};return (function(){var g=5;return get();})();})();return r&&(yield 1);'), /^\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round89-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round90: arguments shadowing in arrows/blocks, template semantics, class super/keys, and frame base sync', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const staticCases = [
    "function* f({x,...r}) { const g = (v = arguments) => v; yield g() === arguments; } return f({x:1}).next().value;",
    "function* f({x,...r}) { const g = (arguments) => arguments; yield g(42); } return f({x:1}).next().value;",
    "function* f({x,...r}) { var arguments = 5; yield arguments; } return f({x:1}).next().value;",
    "function* f({x,...r}) { { let arguments = 7; yield arguments; } } return f({x:1}).next().value;",
    "function tag(s){ return s[0] === undefined; } return tag`\\unicode${1 ?? 2}`;",
    "function tag(s){ return s; } function f(){ return tag`x${1 ?? 2}`; } return f() === f();",
    "class B { constructor(x){ this.x=x; } } class A extends B { constructor({a,...r}) { super(a); } } return new A({a:1}).x;",
    "class B { m(){ return 7; } } class A extends B { m({a,...r}) { var v = super.m(); return v + a; } } return new A().m({a:1});",
    'var C = class { [({k:"m"}).k ?? "m"]({a,...r}) { return a; } }; return typeof C;',
  ];
  for (const source of staticCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var g=0;var r=(function(){(function(){g=1;})();return g;})();return r&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var g=1;var r=(function(){(function(){g=0;})();return g;})();return r&&(yield 1);'), /^\.after\{\}$/],
    [loop('var g=0;var r=(function(){var set=function(){g=(function(x){return x;})(1);};set();return g;})();return r&&(yield 1);'), /^\.body\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round90-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round91: arguments shadowing in loop/switch/arrow scope, computed outer keys, wrapper arguments, cross-script temps, and closure layer sync', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const staticCases = [
    "function* f({x,...r}) { var out=[]; for (let arguments = 0; arguments < 2; arguments++) out.push(arguments); yield out.join(','); } return f({x:1}).next().value;",
    "function* f({x,...r}) { switch (1) { case 1: let arguments = 7; yield arguments; } } return f({x:1}).next().value;",
    "function* f({x,...r}) { var g = () => { var arguments = 5; return arguments; }; yield g(); } return f({x:1}).next().value;",
    "function* f({x,...r}) { var g = () => { if (true) { function arguments(){return 9;} } return arguments(); }; yield g(); } return f({x:1}).next().value;",
    "function* f({x,...r}) { var a=arguments; var o = { [arguments===a?'same':'diff'](){return 1;} }; yield Object.keys(o).join(','); } return f({x:1}).next().value;",
    "class Base{constructor(){this.k=1;}} class Other{constructor(){this.k=2;}} function* f({x,...r}) { var a=arguments; class C extends (arguments===a?Base:Other) {} yield new C().k; } return f({x:1}).next().value;",
    "function* f({x,...r}) { var a=arguments; class C { [arguments===a?'same':'diff'](){return 1;} } yield Object.getOwnPropertyNames(C.prototype).join(','); } return f({x:1}).next().value;",
    "function* f({a,...r}, arguments) { yield 1; } return f({a:1}, 9).next().value;",
    "function* f({a,...r}, arguments) { yield arguments; } return f({a:1}, 9).next().value;",
    "function* f({arguments,...r}) { yield arguments; } return f({arguments:8,r:1}).next().value;",
    "class B{}; class A extends B{ m(){ this.x=0; super.x ??= 4; return this.x; } } return new A().m();",
  ];
  for (const source of staticCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
  const combined = combineParseableScripts([
    "globalThis.f = function(){ return tag`one${1 ?? 2}`; };",
    "globalThis.tag = function(s){ return s[0]; }; globalThis.g = function(){ return tag`two${3 ?? 4}`; };",
  ]);
  assert.deepEqual(new Function(combined + '; return [f(), g()];')(), ['one', 'two']);
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var g=1;var D=function(){return 0;};var r=(function(){var g=2;D();return g;})();return r===2?1:(yield 1);'), /^\.after\{\}$/],
    [loop('var C=(function(){var g=1;return function(){g=(window.unknown ? 0 : 0);var D=function(){};D();return g;};})();var R=C();return R?1:(yield 1);'), /^\.body\{\}\.after\{\}$/],
    [loop('var C=(function(){var g=1;var D=function(){};return function(){(function(){g=(window.unknown ? 0 : 0);})();D();return g;};})();var R=C();return R?1:(yield 1);'), /^\.body\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round91-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round92: generator arguments fallback, super methods, loop-head TDZ, shorthand defaults, and base write restoration', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const staticCases = [
    "function* f({x,...r}) { var arguments; yield arguments.length; } return f({x:1}).next().value;",
    "function* f({x,...r}) { yield eval('arguments.length'); } return f({x:1}).next().value;",
    "function* f({x,...r}) { if (0) { var arguments = 5; } yield arguments.length; } return f({x:1}).next().value;",
    "class B { m(){ return 1; } } class A extends B { *m({x,...r}) { yield super.m(); } } return new A().m({x:1}).next().value;",
    "function* f({x,...r}) { var obj={arguments:77}; ({arguments = 5} = obj); yield arguments; } return f({x:1}).next().value;",
  ];
  for (const source of staticCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
  const tdzSource = "function* f({x,...r}) { for (let arguments of [arguments.length]) { yield arguments; } } return f({x:1}).next().value;";
  assert.throws(() => new Function(combineParseableScripts([tdzSource]))(), /before initialization/);
  assert.throws(() => new Function(tdzSource)(), /before initialization/);
  const loop = body => `var runtime=function(){ return undefined; }; var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var g=1; g=runtime(); (function(){ g=0; })(); return g ? (yield 1) : 0;'), /^\.after\{\}$/],
    [loop('var g=1; g=runtime(); var f=function(){ g=0; }; f(); return g ? (yield 1) : 0;'), /^\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round92-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round93: generator lexical ambient names, frame sync, body/param separation with super, arguments semantics, and cross-script names', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const staticCases = [
    'class B { m(){ return 1; } } class A extends B { *m({x,...r}) { yield typeof x + ":" + super.m(); function x(){ return 5; } } } return new A().m({x:1}).next().value;',
    'class B { m(){ return 1; } } class A extends B { *m({x,...r}, y) { yield typeof x + ":" + super.m(); function x(){ return 5; } } } return new A().m({x:1}, 2).next().value;',
    'class B { m(){ return 1; } } function* f({x,...r}) { class C extends B { m(){ return super.m(); } } yield typeof x + ":" + new C().m(); function x(){ return 5; } } return f({x:1}).next().value;',
    'function* f({a,...r}) { yield eval("arguments") === arguments; } return f({a:1}).next().value;',
    'function* f({a,...r}, arguments) { yield eval("arguments"); } return f({a:1}, 9).next().value;',
    'function* f({x = (arguments[0] = 5, 1), ...r}) { yield [x, r.y].join(","); } return f({y:2}).next().value;',
  ];
  for (const source of staticCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
  const throwCases = [
    'class B { m(){ return 1; } } function* f({x,...r}, z = y) { class C extends B { m(){ return super.m(); } } yield [typeof z, z === undefined, new C().m()].join(","); var y = 5; } return f({x:1}).next().value;',
  ];
  for (const source of throwCases) {
    assert.throws(() => new Function(combineParseableScripts([source]))(), /y is not defined/);
    assert.throws(() => new Function(source)(), /y is not defined/);
  }
  const calleeSource = "function* f({x,...r}) { yield arguments.callee === f; } return f({x:1}).next().value;";
  assert.throws(() => new Function(combineParseableScripts([calleeSource]))(), /callee/);
  assert.throws(() => new Function(calleeSource)(), /callee/);
  const combinedTemp = combineParseableScripts([
    'globalThis.f = function(){ return tag`one${1 ?? 2}`; }; globalThis.tag = function(s){ return s[0]; };',
    'var __seewx_nc_0 = "boom";',
  ]);
  assert.equal(new Function(combinedTemp + '; return f();')(), 'one');
  const combinedHelper = combineParseableScripts([
    'globalThis.f2 = function({a,...r}){ return r.b; };',
    'var __seewx_rest = 5;',
  ]);
  assert.equal(new Function(combinedHelper + '; return f2({b:2});')(), 2);
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('let g=1; g=window.unknown; var f=function(){ g=0; }; f(); return g ? (yield 1) : 0;'), /^\.after\{\}$/],
    [loop('var r=(function(){ var g=1; (function(){ g=window.unknown; (function(){ g=0; })(); })(); return g; })(); return r ? (yield 1) : 0;'), /^\.after\{\}$/],
    [loop('var r=(function(){ let g=1; (function(){ g=window.unknown; (function(){ g=0; })(); })(); return g; })(); return r ? (yield 1) : 0;'), /^\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round93-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round94: strict nested generators, super nested classes/parentheses/updates, eval arguments sync, and named function expression scope', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const staticCases = [
    'class A { m(){ return function*({a,...r}){ yield [a, arguments.length, r.b]; }; } } const g = new A().m(); return g({a:1,b:2}, 9).next().value;',
    'class B { m(){ return 1; } } class A extends B { *g({x,...r}){ class C { [super.m()](){} } yield 1; } } return new A().g({x:1}).next().value;',
    'class B { m(){ return 1; } } class A extends B { *g({x,...r}){ class C extends super.constructor {} yield 1; } } return new A().g({x:1}).next().value;',
    'class B { m(a,b){return [a,b].join("|");} } class A extends B { *g({x,...r}){ yield super.m((1,2)); } } return new A().g({x:1}).next().value;',
    'class B {} class A extends B { *g({x,...r}){ super.v = (1, 7); yield this.v; } } return new A().g({x:1}).next().value;',
    'class B {} class A extends B { *g({x,...r}){ super[(1,"v")] = 5; yield this.v; } } return new A().g({x:1}).next().value;',
    'class B {} class A extends B { *g({x,...r}){ super.v ||= (1, 9); yield this.v; } } return new A().g({x:1}).next().value;',
    'class B { get v(){ return this._v || 0; } set v(n){ this._v = n; } } class A extends B { constructor(){ super(); this._v = 5; } m({x,...r}){ super.v++; return this._v; } } return new A().m({x:1});',
    'class B { get v(){ return this._v || 0; } set v(n){ this._v = n; } } class A extends B { constructor(){ super(); this._v = 4; } *g({x,...r}){ yield super.v++; } } class D extends A {} return new (class extends A { m(o){ return super.g(o); } })().m({x:1}).next().value;',
    'function* f({a,...r}) { arguments = 5; yield String(eval("arguments")); } return f({a:1}).next().value;',
    'function* f({a,...r}) { eval("arguments = 5"); yield String(arguments); } return f({a:1}).next().value;',
    'function* f({a,...r}) { var s = "use strict"; yield eval("arguments") === arguments; } return f({a:1}).next().value;',
    'function* f({a,...r}) { function g(){ "use strict"; } yield eval("arguments") === arguments; } return f({a:1}).next().value;',
  ];
  for (const source of staticCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('let foo = window.unknown; (function foo(){ foo = 1; })(); return foo === undefined ? (yield 1) : 0;'), /^\.body\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round94-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round95: super call helpers, super assignment targets, eval source handling, BigInt updates, and named function expression names', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const staticCases = [
    'class B { m(){ return 3; } } class A extends B { *g({x,...r}){ yield super.m(); } } return new A().g({x:1}).next().value;',
    'class B { m(a,b){ return [a,b].join("|"); } } class A extends B { *g({x,...r}){ yield super.m(1, 2); } } return new A().g({x:1}).next().value;',
    'class B {} class A extends B { *g({x,...r}){ [super.v] = [7]; yield this.v; } } return new A().g({x:1}).next().value;',
    'class B {} class A extends B { *g({x,...r}){ var o; ({a: super.v, ...o} = {a: 7, b: 2}); yield [this.v, o.b].join(","); } } return new A().g({x:1}).next().value;',
    'class B {} class A extends B { *g({x,...r}){ for (super.v of [5,6]) {} yield this.v; } } return new A().g({x:1}).next().value;',
    'class B {} class A extends B { *g({x,...r}){ for ([super.v] of [[8]]) {} yield this.v; } } return new A().g({x:1}).next().value;',
    'class B { get x(){ return 5; } } class A extends B { *g({x,...r}){ yield eval("super.x"); } } return new A().g({x:1}).next().value;',
    'function* f({a,...r}) { yield eval("({arguments: 42}).arguments"); } return f({a:1}).next().value;',
    'function* f({a,...r}) { yield eval("({arguments}).arguments"); } return f({a:1}).next().value;',
    'function* f({a,...r}) { const eval = (s) => "got:" + s; yield eval("arguments"); } return f({a:1}).next().value;',
    'function* f({a,...r}) { { let arguments = 7; yield eval("arguments"); } } return f({a:1}).next().value;',
    'function* f({a,...r}) { yield eval("var arguments = 5; arguments"); } return f({a:1}).next().value;',
    'function* f({a,...r}) { yield eval("let arguments = 5; arguments"); } return f({a:1}).next().value;',
    'function* f({a,...r}) { yield eval("(() => { var arguments = 5; return arguments; })()"); } return f({a:1}).next().value;',
    'function* f({a,...r}) { yield eval("arg" + "uments") === arguments; } return f({a:1}).next().value;',
    'function* f({a,...r}) { arguments.tag = 7; yield eval("arg" + "uments").tag; } return f({a:1}).next().value;',
    'class B { get v(){ return BigInt(2); } set v(n){ this._v = n; } } class A extends B { constructor(){ super(); this._v = BigInt(2); } *g({x,...r}){ yield super.v++; yield this._v; } } const it = new A().g({x:1}); return [it.next().value, it.next().value];',
    'class B { get v(){ return BigInt(2); } set v(n){ this._v = n; } } class A extends B { constructor(){ super(); this._v = BigInt(2); } *g({x,...r}){ yield ++super.v; yield this._v; } } const it = new A().g({x:1}); return [it.next().value, it.next().value];',
  ];
  for (const source of staticCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
  const errorCase = 'class B { get m(){ return { call(){ return 42; } }; } } class A extends B { *g({x,...r}){ yield super.m(); } } return new A().g({x:1}).next().value;';
  let expectedError;
  let actualError;
  try { new Function(errorCase)(); } catch (error) { expectedError = error; }
  try { new Function(combineParseableScripts([errorCase]))(); } catch (error) { actualError = error; }
  assert.equal(actualError.name, expectedError.name);
  assert.equal(actualError.message, expectedError.message);
  const deleteCase = 'class B { get x(){ return 1; } } class A extends B { *g({a,...r}){ yield delete super.x; } } return new A().g({a:1}).next().value;';
  let expectedDeleteError;
  let actualDeleteError;
  try { new Function(deleteCase)(); } catch (error) { expectedDeleteError = error; }
  try { new Function(combineParseableScripts([deleteCase]))(); } catch (error) { actualDeleteError = error; }
  assert.equal(actualDeleteError.name, expectedDeleteError.name);
  assert.equal(actualDeleteError.message, expectedDeleteError.message);
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var foo=1;var f=function foo(){return foo;};var r=f();return r?(yield 1):0;'), /^\.body\{\}\.after\{\}$/],
    [loop('var g=(function foo(){ foo=0; return foo?1:2; })(); return g===1?(yield 1):0;'), /^\.body\{\}\.after\{\}$/],
    [loop('var g=window.unknown; var f=function foo(){ return foo; }; var r=f(); return r?(yield 1):0;'), /^\.body\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round95-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});

test('round96: super call ordering, destructuring holders, eval scopes, numeric coercion, temp locality, and WXSS immutable scoping', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const staticCases = [
    'var log=[]; class B { get m(){ log.push("get"); return function(){ return "ok"; }; } } class A extends B { *g({a,...r}){ yield super.m((log.push("arg"), 1)); } } var v = new A().g({a:1}).next().value; return v + ":" + log.join(",");',
    'class B {} B.prototype.m = function(){ return "old"; }; class A extends B { *g({a,...r}){ yield super.m((B.prototype.m = function(){ return "new"; }, 1)); } } return new A().g({a:1}).next().value;',
    'var log=[]; class B { get m(){ log.push("get"); throw new Error("boom"); } } class A extends B { *g({a,...r}){ try { yield super.m((log.push("arg"), 1)); } catch(e) { return log.join(","); } } } return new A().g({a:1}).next().value;',
    'class B {} class A extends B { *g({a,...r}){ [super.v] = [7]; yield this.v; } } return new A().g({a:1}).next().value;',
    'class B { set x(v){ this._x = v; } } class A extends B { *g({a,...r}){ [super.x = 1] = []; yield this._x; } } return new A().g({a:1}).next().value;',
    'var log=[]; class B { set x(v){ log.push("sx"+v); this._x=v; } } class A extends B { *g({a,...r}){ var y = {x:0}; [super.x = 1, y.x] = []; yield log.join(","); } } return new A().g({a:1}).next().value;',
    'var log=[]; class B { set x(v){ log.push("sx"+v); } } class A extends B { *g({a,...r}){ var o={ set p(v){ log.push("sp"+v); } }; [super.x, o.p] = [1,2]; yield log.join(","); } } return new A().g({a:1}).next().value;',
    'var log=[]; class B { set x(v){ log.push("sx"+v); } } class A extends B { *g({a,...r}){ try { [super.x, null.y] = [1,2]; } catch(e) { log.push("caught"); } yield log.join(","); } } return new A().g({a:1}).next().value;',
    'var log=[]; class B { set x(v){ log.push("sx"+v); } } class A extends B { *g({a,...r}){ var o={ set p(v){ log.push("sp"+v); } }; for ([super.x, o.p] of [[1,2]]) {} yield log.join(","); } } return new A().g({a:1}).next().value;',
    'class B {} var saved; class C extends (function(){ saved = function*({a,...r}){ yield a; }; return B; })() {} return saved({a:1}).next().value;',
    '"use strict"; function* f({a,...r}){ yield eval("arg" + "uments") === arguments; } return f({a:1}).next().value;',
    '"use strict"; function* f({a,...r}){ arguments[0] = {a:99}; yield eval("arg" + "uments")[0].a; } return f({a:1}).next().value;',
    'class B { get x(){ return 5; } } class A extends B { *g({a,...r}){ yield eval(`super.x`); } } return new A().g({a:1}).next().value;',
    'class B { get x(){ return 5; } } class A extends B { *g({a,...r}){ yield eval("super." + "x"); } } return new A().g({a:1}).next().value;',
    'class B { get x(){ return 5; } } class A extends B { *g({a,...r}){ yield eval(\'eval("super.x")\'); } } return new A().g({a:1}).next().value;',
    'var eval = function(s){ return "got:" + s; }; class B { get x(){ return 5; } } class A extends B { *g({a,...r}){ yield eval("super.x"); } } return new A().g({a:1}).next().value;',
    'var eval = function(s){ return "got:" + s; }; function* f({a,...r}){ yield eval("arguments"); } return f({a:1}).next().value;',
    'var f = function* eval({a,...r}) { if (r[0]) { yield "R" + r[0] + r[1]; return; } var g = eval("arguments"); yield g.next().value; }; return f({a:1}).next().value;',
    'class B { get v(){ return { valueOf(){ return BigInt(2); } }; } set v(n){ this._v = n; } } class A extends B { constructor(){ super(); this._v = BigInt(0); } *g({a,...r}){ var old = super.v++; yield String(old); yield String(this._v); } } var it=new A().g({a:1}); return [it.next().value, it.next().value];',
    'class B { get v(){ return { valueOf(){ return BigInt(2); } }; } set v(n){ this._v = n; } } class A extends B { constructor(){ super(); this._v = BigInt(0); } *g({a,...r}){ var old = ++super.v; yield String(old); yield String(this._v); } } var it=new A().g({a:1}); return [it.next().value, it.next().value];',
    'class B { get v(){ return BigInt(2); } set v(n){ this._v = n; } } class A extends B { constructor(){ super(); this._v = BigInt(0); } *g({a,...r}, BigInt){ var old = super.v++; yield String(old); yield String(this._v); } } var it=new A().g({a:1}, 5); return [it.next().value, it.next().value];',
    'class B { get m(){ return {}; } } class A extends B { *g({a,...r}, TypeError){ try { yield super.m(); } catch(e) { return e.name + "|" + (e.name === "TypeError") + "|" + e.message; } } } return new A().g({a:1}, 3).next().value;',
    'class B { get m(){ return {}; } } class A extends B { *g({a,...r}, String){ try { yield super.m(); } catch(e) { return e.message; } } } return new A().g({a:1}, function(){ return "bad"; }).next().value;',
    'class B { get x(){ return this.v; } set x(n){ if (this.bump) this.bump(); this._x = n; } } class A extends B { constructor(v, b){ super(); this.v = v; this._x = 0; this.bump = b; } *g({a,...r}) { var old = super.x++; yield old + ":" + this._x; } } var a2 = new A(90, null); var a1 = new A(10, () => a2.g({a:2}).next()); return a1.g({a:1}).next().value;',
    'class B { set x(v){ this._x = v; } } class A extends B { constructor(){ super(); this._x=0; } getKey(){ return "x"; } *g({a,...r}) { var out=[]; for (super[this.getKey()] of [1]) out.push(this._x); yield out.join(","); } } return new A().g({a:1}).next().value;',
    'class B { get [\'a-b\'](){ return 1; } } class A extends B { *g({a,...r}){ var K = "a-b"; try { yield super[K](); } catch(e) { return e.message; } } } return new A().g({a:1}).next().value;',
  ];
  for (const source of staticCases) {
    assert.deepEqual(new Function(combineParseableScripts([source]))(), new Function(source)(), source);
  }
  const errorCase = 'class B { get m(){ return { call(){ return 42; } }; } } class A extends B { *g({a,...r}){ yield super.m(); } } return new A().g({x:1}).next().value;';
  let expectedError;
  let actualError;
  try { new Function(errorCase)(); } catch (error) { expectedError = error; }
  try { new Function(combineParseableScripts([errorCase]))(); } catch (error) { actualError = error; }
  assert.equal(actualError.name, expectedError.name);
  assert.equal(actualError.message, expectedError.message);
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const cases = [
    [loop('var f=(function foo(){ return function(){ foo=0; return foo; }; })(); var g=f(); return g ? (yield 1) : 0;'), /^\.body\{\}\.after\{\}$/],
    [loop('var g=(function foo(){ var h=function(){ foo=0; return foo; }; return h(); })(); return g ? (yield 1) : 0;'), /^\.body\{\}\.after\{\}$/],
    [loop('var g=(function foo(){ var h=()=>{ foo=0; return foo; }; return h(); })(); return g ? (yield 1) : 0;'), /^\.body\{\}\.after\{\}$/],
    [`var x = function* foo(){ foo = 0; return foo ? (yield 1) : 0; }(); for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);`, /^\.body\{\}\.after\{\}$/],
    [`var x = {}; x[Symbol.iterator] = function* foo(){ foo = 0; return foo ? (yield 1) : 0; }; for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);`, /^\.body\{\}\.after\{\}$/],
    [loop('var g=function foo(){ return foo -= 0; }(); return g ? (yield 1) : 0;'), /^\.after\{\}$/],
    [loop('var g=function foo(){ return foo++; }(); return g ? (yield 1) : 0;'), /^\.after\{\}$/],
    [loop('var g=function foo(){ return foo.name; }(); return g ? (yield 1) : 0;'), /^\.body\{\}\.after\{\}$/],
    [loop('var g=function foo(){ return foo.name === "foo"; }(); return g ? (yield 1) : 0;'), /^\.body\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round96-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
  const strictThrowBody = loop('var g=(function foo(){ "use strict"; foo = 0; return 1; })(); return g ? (yield 1) : 0;');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round96-strict-'));
  fs.writeFileSync(path.join(directory, 'page-frame.html'), [
    '<html><head><script>',
    'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
    strictThrowBody,
    '</script><script src="app-wxss.js"></script></head></html>',
  ].join(''));
  fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
    const css = walk(directory)
      .filter(file => file.endsWith('.wxss'))
      .map(file => fs.readFileSync(file, 'utf8'))
      .join('\n')
      .replace(/\s+/g, '');
    assert.doesNotMatch(css, /body\{\}|after\{\}/, strictThrowBody);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('round97: super call typing order, destructuring key timing, labels, coercion errors, strict closures, and generator call args', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const staticCases = [
    'var log=[];class B{};Object.setPrototypeOf(B.prototype,{get m(){log.push("get");return 1;}});class A extends B{*g({a,...r}){try{yield super.m((log.push("arg"),1));}catch(e){return log.join(",")+"|"+e.name;}}}return new A().g({a:1}).next().value;',
    'var log=[];class B{};class A extends B{*g({a,...r}){try{yield delete super[(log.push("key"),"x")];}catch(e){return log.join(",")+"|"+e.name;}}}return new A().g({a:1}).next().value;',
    'class B{};class A extends B{*g({a,...r}){try{yield delete super[(function(){throw new RangeError("boom")})()];}catch(e){return e.name+":"+e.message;}}}return new A().g({a:1}).next().value;',
    'var log=[];class B{set x(v){log.push("set"+v);}}class A extends B{*g({a,...r}){[super[(log.push("key"),"x")]=(log.push("def"),5)]=[undefined];yield log.join(",");}}return new A().g({a:1}).next().value;',
    'var log=[];class B{set x(v){log.push("set"+v);}}class A extends B{*g({a,...r}){var it={[Symbol.iterator](){log.push("iter");var d=false;return{next(){log.push("next");if(d)return{done:true};d=true;return{value:7,done:false};}};}};[super[(log.push("key"),"x")]]=it;yield log.join(",");}}return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){yield [super[yield 1]]=[2];yield 3;}}var it=new A().g({a:1});var a=it.next();var b=it.next("x");return [a.value,b.value];',
    'class B{set x(v){this._x=v;}}class A extends B{constructor(){super();this._x=0;}*g({a,...r}){outer:for([super.x]of[[1]]){continue outer;}yield this._x;}}return new A().g({a:1}).next().value;',
    'class B{get v(){return{[Symbol.toPrimitive](){return{};},valueOf(){return 5;}};}set v(n){this._n=n;}}class A extends B{constructor(){super();this._n=0;}*g({a,...r}){try{var old=super.v++;yield[old,this._n];}catch(e){return e.name+":"+e.message;}}}return new A().g({a:1}).next().value;',
    'class B{get v(){return{valueOf(){return{};},toString(){return{valueOf(){return 7;}};}};}set v(n){this._n=n;}}class A extends B{constructor(){super();this._n=0;}*g({a,...r}){try{var old=super.v++;yield[old,this._n];}catch(e){return e.name+":"+e.message;}}}return new A().g({a:1}).next().value;',
    'class B{get k(){return "a";}}class A extends B{*g({a,...r}){try{yield super[super.k]();}catch(e){return e.name+":"+e.message;}}}Object.defineProperty(B.prototype,"a",{value:3});return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){try{yield super[(0,"a-b")]();}catch(e){return e.message;}}}return new A().g({a:1}).next().value;',
    'var __seewx_missing_9__ = 1; class B { get x(){return 1;} } class A extends B { *g({a,...r}){ yield delete super.x; } } return new A().g({a:1}).next().value;',
  ];
  for (const source of staticCases) {
    let expected;
    let expectedError = null;
    let actual;
    let actualError = null;
    try { expected = new Function(source)(); } catch (error) { expectedError = error; }
    try { actual = new Function(combineParseableScripts([source]))(); } catch (error) { actualError = error; }
    if (expectedError || actualError) {
      assert.ok(expectedError && actualError, source);
      assert.equal(actualError.name, expectedError.name, source);
      assert.equal(actualError.message, expectedError.message, source);
    } else {
      assert.deepEqual(actual, expected, source);
    }
  }
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const expectBodyAfter = /^\.body\{\}\.after\{\}$/;
  const expectAfterOnly = /^\.after\{\}$/;
  const cases = [
    [loop('var g=(function foo(){ ("use strict"); foo=0; return 1; })(); return g ? (yield 1) : 0;'), expectBodyAfter],
    [loop('var g=(function foo(){ "use\\x20strict"; foo=0; return 1; })(); return g ? (yield 1) : 0;'), expectBodyAfter],
    [loop('var g=(function foo(){ var h=function(){ foo=0; return foo; }; return (function strictCaller(){ "use strict"; return h(); })(); })(); return g ? (yield 1) : 0;'), expectBodyAfter],
    [`var x = function* foo(...[foo]){ return foo ? (yield 1) : 0; }(0); for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);`, expectAfterOnly],
    [`var x = function* foo({foo} = {foo:0}){ return foo ? (yield 1) : 0; }(); for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);`, expectAfterOnly],
    [`function* g(a){ return a ? (yield 1) : 0; } var x = g(1); for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);`, expectBodyAfter],
    [`function* g([foo]){ return foo ? (yield 1) : 0; } var x = g([0]); for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);`, expectAfterOnly],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round97-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
  const strictClosureBody = loop('var g=(function foo(){ var h=(function(){ "use strict"; return function(){ foo=0; return 1; }; })(); return (function sloppyCaller(){ return h(); })(); })(); return g ? (yield 1) : 0;');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round97-strict-'));
  fs.writeFileSync(path.join(directory, 'page-frame.html'), [
    '<html><head><script>',
    'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
    strictClosureBody,
    '</script><script src="app-wxss.js"></script></head></html>',
  ].join(''));
  fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
    const css = walk(directory)
      .filter(file => file.endsWith('.wxss'))
      .map(file => fs.readFileSync(file, 'utf8'))
      .join('\n')
      .replace(/\s+/g, '');
    assert.doesNotMatch(css, /body\{\}|after\{\}/, strictClosureBody);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('round98: suspended super call args, spread typing, escaped capture names, display formatting, and WXSS generator argument timing', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const staticCases = [
    'var log=[];class B{}B.prototype.m=function(x){return x;};class A extends B{*g({a,...r}){yield super.m(yield 1);}}var it=new A().g({a:1});return [it.next().value,it.next(5).value];',
    'class B{}class A extends B{*g({a,...r}){try{yield super.m(...5);}catch(e){return e.name+":"+e.message;}}}B.prototype.m=function(){};return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){try{yield super.m(...null);}catch(e){return e.name+":"+e.message;}}}B.prototype.m=function(){};return new A().g({a:1}).next().value;',
    'var __seewx_tdz_ref__ = 1;class B{}class A extends B{*g({a,...r}){try{yield delete super.x;}catch(e){return e.name+":"+e.message;}}}return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){var a=1;try{yield super[!a]();}catch(e){return e.message;}}}return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){try{yield super[`tpl`]();}catch(e){return e.message;}}}return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){try{yield super[Symbol("s")]();}catch(e){return e.message;}}}return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){try{yield super[void 0]();}catch(e){return e.message;}}}return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){try{yield super[({a:1})]();}catch(e){return e.message;}}}return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){try{yield super[(function(){})]();}catch(e){return e.message;}}}return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){try{yield super[(()=>1)]();}catch(e){return e.message;}}}return new A().g({a:1}).next().value;',
    'class B{get v(){return {[Symbol.toPrimitive]:1};}set v(n){this._n=n;}}class A extends B{constructor(){super();this._n=0;}*g({a,...r}){try{var old=super.v++;yield[old,this._n];}catch(e){return e.name+":"+e.message;}}}return new A().g({a:1}).next().value;',
  ];
  for (const source of staticCases) {
    let expected;
    let expectedError = null;
    let actual;
    let actualError = null;
    try { expected = new Function(source)(); } catch (error) { expectedError = error; }
    try { actual = new Function(combineParseableScripts([source]))(); } catch (error) { actualError = error; }
    if (expectedError || actualError) {
      assert.ok(expectedError && actualError, source);
      assert.equal(actualError.name, expectedError.name, source);
      assert.equal(actualError.message, expectedError.message, source);
    } else {
      assert.deepEqual(actual, expected, source);
    }
  }
  const loop = body => `var x={};x[Symbol.iterator]=function*(){${body}};for(const v of x){setCssToHead([".",[1],"body{}"]);}setCssToHead([".",[1],"after{}"]);`;
  const expectBodyAfter = /^\.body\{\}\.after\{\}$/;
  const expectAfterOnly = /^\.after\{\}$/;
  const cases = [
    [`function* g(a,b){ return b ? (yield 1) : 0; } var x = g(...[], 5); for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);`, expectAfterOnly],
    [`function* g(a,b){ return b ? (yield 1) : 0; } var x = g(...[5,6], 0); for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);`, expectBodyAfter],
    [`var v=1; function* g(a,b){ return b ? (yield 1) : 0; } var x = g(v=0, v); for (const val of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);`, expectAfterOnly],
    [`function* g(o){ return o.x ? (yield 1) : 0; } var o = {x:0}; var x = g(o); o.x = 1; for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);`, expectBodyAfter],
    [`function* g(o){ return o.x ? (yield 1) : 0; } var o = {x:1}; var x = g(o); o.x = 0; for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);`, expectAfterOnly],
    [`function* g({a,...r}){ return a ? (yield 1) : 0; } var x = g({a:0}); for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);`, expectAfterOnly],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round98-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
  const strictOuterBody = 'function outer(){ "use strict"; var x = {}; x[Symbol.iterator] = function* foo(){ foo = 0; return 1; }; for (const v of x) { setCssToHead([".",[1],"body{}"]); } } outer(); setCssToHead([".",[1],"after{}"]);';
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round98-strict-'));
  fs.writeFileSync(path.join(directory, 'page-frame.html'), [
    '<html><head><script>',
    'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
    strictOuterBody,
    '</script><script src="app-wxss.js"></script></head></html>',
  ].join(''));
  fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
    const css = walk(directory)
      .filter(file => file.endsWith('.wxss'))
      .map(file => fs.readFileSync(file, 'utf8'))
      .join('\n')
      .replace(/\s+/g, '');
    assert.doesNotMatch(css, /body\{\}|after\{\}/, strictOuterBody);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('round99: super display constant folding, suspended spread typing, class-key suspend, and WXSS generator binding timing', async () => {
  const {combineParseableScripts} = require('./wxappUnpacker/wuStatic.js');
  const staticCases = [
    'class B{}class A extends B{*g({a,...r}){try{yield super[-1]();}catch(e){return e.name+":"+e.message;}}}return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){try{yield super[!0]();}catch(e){return e.name+":"+e.message;}}}return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){try{yield super[1+2*3]();}catch(e){return e.name+":"+e.message;}}}return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){try{yield super[-1+2]();}catch(e){return e.name+":"+e.message;}}}return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){try{yield super[1<<2]();}catch(e){return e.name+":"+e.message;}}}return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){try{yield super["a"+"b"]();}catch(e){return e.name+":"+e.message;}}}return new A().g({a:1}).next().value;',
    'class B{}class A extends B{*g({a,...r}){try{yield super[`a${1}`]();}catch(e){return e.name+":"+e.message;}}}return new A().g({a:1}).next().value;',
    'class B{get v(){return {[Symbol.toPrimitive]:BigInt(10)};}set v(n){this._n=n;}}class A extends B{constructor(){super();this._n=0;}*g({a,...r}){try{var old=super.v++;yield[old,this._n];}catch(e){return e.name+":"+e.message;}}}return new A().g({a:1}).next().value;',
    'class B{}B.prototype.m=function(){};class A extends B{*g({a,...r}){try{yield super.m(yield 1, ...5);}catch(e){return e.name+":"+e.message;}}}var it=new A().g({a:1});return [it.next().value,it.next().value];',
    'class B{}B.prototype.m=function(){};class A extends B{*g({a,...r}){try{yield super.m(yield 1, ...null);}catch(e){return e.name+":"+e.message;}}}var it=new A().g({a:1});return [it.next().value,it.next().value];',
    'class B{}B.prototype.m=function(){};class A extends B{*g({a,...r}){yield super.m(class { [yield 1](){} });}}class C extends A{m(x){return null;}}var it=new A().g({a:1});return [it.next().value,it.next().value];',
  ];
  for (const source of staticCases) {
    let expected;
    let expectedError = null;
    let actual;
    let actualError = null;
    try { expected = new Function(source)(); } catch (error) { expectedError = error; }
    try { actual = new Function(combineParseableScripts([source]))(); } catch (error) { actualError = error; }
    if (expectedError || actualError) {
      assert.ok(expectedError && actualError, source);
      assert.equal(actualError.name, expectedError.name, source);
      assert.equal(actualError.message, expectedError.message, source);
    } else {
      assert.deepEqual(actual, expected, source);
    }
  }
  const expectBodyAfter = /^\.body\{\}\.after\{\}$/;
  const expectAfterOnly = /^\.after\{\}$/;
  const cases = [
    ['function* g(a){ return a ? (yield 1) : 0; } function run(){ for (const v of x) { setCssToHead([".",[1],"body{}"]); } } var x = g(0); run(); var x = g(1); run(); setCssToHead([".",[1],"after{}"]);', expectBodyAfter],
    ['function* g({a}){ return a ? (yield 1) : 0; } var o={a:0}; var x=g(o); o.a=1; for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);', expectAfterOnly],
    ['function* g({a}){ return a ? (yield 1) : 0; } var o={a:1}; var x=g(o); o.a=0; for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);', expectBodyAfter],
    ['function* outer(){ return yield* (function*(x){ return x ? (yield 1) : 0; }).call(this, 1); } var it=outer(); for (const v of it) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);', expectBodyAfter],
    ['function* outer(){ return yield* (function*(x){ return x ? 0 : (yield 1); }).call(this, 1); } var it=outer(); for (const v of it) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);', expectAfterOnly],
    ['function* g(){ setCssToHead([".",[1],"inside{}"]); yield 1; } var x = g(); for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);', /^\.inside\{\}\.body\{\}\.after\{\}$/],
    ['function* g(a,b){ return b ? (yield 1) : 0; } var x = g(..."", 0); for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);', expectAfterOnly],
    ['function* g(a,b){ return b ? (yield 1) : 0; } var x = g(..."x", 0); for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);', expectAfterOnly],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round99-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
  const branchBody = 'if (window.unknownFlag) { var x = g(1); } function* g(a){ return a ? (yield 1) : 0; } for (const v of x) { setCssToHead([".",[1],"body{}"]); } setCssToHead([".",[1],"after{}"]);';
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-round99-branch-'));
  fs.writeFileSync(path.join(directory, 'page-frame.html'), [
    '<html><head><script>',
    'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
    branchBody,
    '</script><script src="app-wxss.js"></script></head></html>',
  ].join(''));
  fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
  const originalLog = console.log;
  console.log = () => {};
  try {
    await runWxss(directory);
    const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
    const css = walk(directory)
      .filter(file => file.endsWith('.wxss'))
      .map(file => fs.readFileSync(file, 'utf8'))
      .join('\n')
      .replace(/\s+/g, '');
    assert.doesNotMatch(css, /body\{\}|after\{\}/, branchBody);
  } finally {
    console.log = originalLog;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('release audit regressions: lazy generator effects, call argument order, and modern numeric sanitizer recovery', async () => {
  const {combineParseableScripts, parseScript} = require('./wxappUnpacker/wuStatic.js');
  const sanitizerCases = [
    'if ((-2) ** 2 > 0) { setCssToHead([".",[1],"real{}"]); } setCssToHead([".",[1],"after{}"]);',
    'if (1_000 > 0) { setCssToHead([".",[1],"real{}"]); } setCssToHead([".",[1],"after{}"]);',
    'if (1n > 0n) { setCssToHead([".",[1],"real{}"]); } setCssToHead([".",[1],"after{}"]);',
    'var x=2; if ((-x) ** 2 > 0) { setCssToHead([".",[1],"real{}"]); } setCssToHead([".",[1],"after{}"]);',
    'var x=({1_000:2}); if (x[1000]===2) { setCssToHead([".",[1],"real{}"]); } setCssToHead([".",[1],"after{}"]);',
  ];
  for (const source of sanitizerCases) {
    const combined = combineParseableScripts([source]);
    assert.doesNotThrow(() => parseScript(combined), source);
  }
  const cases = [
    ['function* g(){ setCssToHead([".",[1],"dead{}"]); yield 1; } var x = g(); setCssToHead([".",[1],"after{}"]);', /^\.after\{\}$/],
    ['function* g(){ setCssToHead([".",[1],"a{}"]); yield 1; setCssToHead([".",[1],"b{}"]); } var x=g(); setCssToHead([".",[1],"before{}"]); for (const v of x) { setCssToHead([".",[1],"loop{}"]); break; } setCssToHead([".",[1],"after{}"]);', /^\.before\{\}\.a\{\}\.loop\{\}\.after\{\}$/],
    ['function* g(){ setCssToHead([".",[1],"a{}"]); yield 1; setCssToHead([".",[1],"b{}"]); } var x=g(); setCssToHead([".",[1],"before{}"]); for (const v of x) { setCssToHead([".",[1],"loop{}"]); } setCssToHead([".",[1],"after{}"]);', /^\.before\{\}\.a\{\}\.loop\{\}\.b\{\}\.after\{\}$/],
    ['function* g(){ setCssToHead([".",[1],"a{}"]); yield 1; setCssToHead([".",[1],"b{}"]); } var x=g(); setCssToHead([".",[1],"before{}"]); x.next(); setCssToHead([".",[1],"mid{}"]); x.next(); setCssToHead([".",[1],"after{}"]);', /^\.before\{\}\.a\{\}\.mid\{\}\.b\{\}\.after\{\}$/],
    ['function* g(){ setCssToHead([".",[1],"a{}"]); yield 1; setCssToHead([".",[1],"b{}"]); } var x=g(); x.next(); setCssToHead([".",[1],"after{}"]);', /^\.a\{\}\.after\{\}$/],
    ['function* g(){ setCssToHead([".",[1],"a{}"]); } var x=g(); for (const v of x) { setCssToHead([".",[1],"loop{}"]); } setCssToHead([".",[1],"after{}"]);', /^\.a\{\}\.after\{\}$/],
    ['function* g(){ setCssToHead([".",[1],"a{}"]); yield 1; setCssToHead([".",[1],"b{}"]); } for (const v of g()) { setCssToHead([".",[1],"loop{}"]); break; } setCssToHead([".",[1],"after{}"]);', /^\.a\{\}\.loop\{\}\.after\{\}$/],
    ['function* g(){ setCssToHead([".",[1],"a{}"]); yield 1; setCssToHead([".",[1],"b{}"]); } g().next(); setCssToHead([".",[1],"after{}"]);', /^\.a\{\}\.after\{\}$/],
    ['function f(){ setCssToHead([".",[1],"body{}"]); } f(setCssToHead([".",[1],"arg{}"]));', /^\.arg\{\}\.body\{\}$/],
    ['function f(){ setCssToHead([".",[1],"body{}"]); } try { f((void 0).x); } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /^\.caught\{\}\.after\{\}$/],
    ['try { var o; o.a=(setCssToHead([".",[1],"rhs{}"]),1); } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /^\.rhs\{\}\.caught\{\}\.after\{\}$/],
    ['function* g(){ if (1) { setCssToHead([".",[1],"a{}"]); yield 1; } setCssToHead([".",[1],"b{}"]); } for (const v of g()) { setCssToHead([".",[1],"loop{}"]); } setCssToHead([".",[1],"after{}"]);', /^\.a\{\}\.loop\{\}\.b\{\}\.after\{\}$/],
    ['function* g(){ (setCssToHead([".",[1],"a{}"]), yield 1, setCssToHead([".",[1],"c{}"])); setCssToHead([".",[1],"b{}"]); } for (const v of g()) { setCssToHead([".",[1],"loop{}"]); } setCssToHead([".",[1],"after{}"]);', /^\.a\{\}\.loop\{\}\.c\{\}\.b\{\}\.after\{\}$/],
    ['function* g(){ var x = yield setCssToHead([".",[1],"a{}"]); setCssToHead([".",[1],"b{}"]); } for (const v of g()) { setCssToHead([".",[1],"loop{}"]); } setCssToHead([".",[1],"after{}"]);', /^\.a\{\}\.loop\{\}\.b\{\}\.after\{\}$/],
    ['function* g(){ for (let i=0;i<1;i++){ setCssToHead([".",[1],"a{}"]); yield 1; } setCssToHead([".",[1],"b{}"]); } for (const v of g()) { setCssToHead([".",[1],"loop{}"]); } setCssToHead([".",[1],"after{}"]);', /^\.a\{\}\.loop\{\}\.b\{\}\.after\{\}$/],
    ['var o; if (window.flag) { o = {x:1}; } else { o = {x:2}; } setCssToHead([".",[1],"before{}"]); o.x; setCssToHead([".",[1],"after{}"]);', /^\.before\{\}\.after\{\}$/],
    ['try { var o; if (window.flag) { o = {x:1}; } else { o = {x:2}; } o.x; setCssToHead([".",[1],"ok{}"]); } catch(e){ setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /^\.ok\{\}\.after\{\}$/],
    ['function* g(){ setCssToHead([".",[1],"a{}"]); yield 1; setCssToHead([".",[1],"b{}"]); } var x = g(); for (const v of x) { setCssToHead([".",[1],"loop{}"]); break; } x.next(); setCssToHead([".",[1],"after{}"]);', /^\.a\{\}\.loop\{\}\.after\{\}$/],
    ['if (window.flag) { o = {}; } var o = null; setCssToHead([".",[1],"before{}"]); o.x; setCssToHead([".",[1],"dead{}"]);', /^\.before\{\}$/],
    ['var o; if (window.flag) { o = {x:1}; } o = null; try { o.x; setCssToHead([".",[1],"ok{}"]); } catch(e) { setCssToHead([".",[1],"caught{}"]); } setCssToHead([".",[1],"after{}"]);', /^\.caught\{\}\.after\{\}$/],
  ];
  for (const [body, expect] of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-release-audit-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      body,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.match(css, expect, body);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
  for (const source of sanitizerCases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'seewx-release-num-'));
    fs.writeFileSync(path.join(directory, 'page-frame.html'), [
      '<html><head><script>',
      'window.__wcc_version__=4;var _C={};var setCssToHead=function(f){return f;};var __wxAppCode__={};',
      source,
      '</script><script src="app-wxss.js"></script></head></html>',
    ].join(''));
    fs.writeFileSync(path.join(directory, 'app-wxss.js'), 'setCssToHead([".",[1],"sibling{}"]);');
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runWxss(directory);
      const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
      const css = walk(directory)
        .filter(file => file.endsWith('.wxss'))
        .map(file => fs.readFileSync(file, 'utf8'))
        .join('\n')
        .replace(/\s+/g, '');
      assert.equal(css, '.real{}.after{}', source);
    } finally {
      console.log = originalLog;
      fs.rmSync(directory, {recursive: true, force: true});
    }
  }
});
