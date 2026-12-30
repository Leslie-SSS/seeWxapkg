const assert = require('node:assert/strict');
const test = require('node:test');
const {mkdtempSync, readFileSync, writeFileSync, rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');

const {parseJS, parseWXSS, parseWXML, shouldSkipParse, SKIP_PARSE_BYTES, stripWxcsDirectives} = require('./verify_artifacts.js');

test('wxcs stripping removes only declaration-start metadata and preserves literals', () => {
  const samples = [
    'content: "wxcs_fileinfo: literal;";',
    "content: 'wxcs_originclass: literal;';",
    '/* wxcs_style_padding: comment; */ color: red;',
    'background: url("wxcs_fileinfo: path;");',
    '.a { content: "escaped slash \\\\"; wxcs_originclass: .a; color: red; }',
    'a:wxcs_selector { color: red; }',
    '@supports (display: wxcs_value) { .a { color: red; } }',
    '.x { color: red; wxcs_originclass: .mask; padding: 1px; }',
    '.x { ;wxcs_fileinfo: ./pages/a; color: red; }',
  ];
  for (const sample of samples.slice(0, 4)) {
    assert.equal(stripWxcsDirectives(sample), sample);
  }
  const escapedQuoteDirective = stripWxcsDirectives(samples[4]);
  assert.match(escapedQuoteDirective, /content: "escaped slash \\\\"/);
  assert.doesNotMatch(escapedQuoteDirective, /wxcs_originclass/);
  assert.match(stripWxcsDirectives(samples[7]), /color: red;\s*;\s*padding: 1px;/);
  assert.match(stripWxcsDirectives(samples[8]), /\{\s*;\s*color: red;/);
});

test('wxcs stripping is idempotent for generated directive placements', () => {
  for (let index = 0; index < 128; index += 1) {
    const property = `wxcs_meta_${'x'.repeat((index % 10) + 1)}`;
    const directive = `${property}: value-${index};`;
    const css = `.p${index} { color: red; ${directive} margin: ${index}px; }`;
    const once = stripWxcsDirectives(css);
    assert.equal(stripWxcsDirectives(once), once);
    assert.doesNotMatch(once, new RegExp(property));
    assert.match(once, new RegExp(`margin: ${index}px`));
  }
});

test('wxcs stripping preserves generated literals across escaped-quote parity', () => {
  for (let slashCount = 0; slashCount <= 12; slashCount += 1) {
    const escapedSlashes = '\\'.repeat(slashCount);
    const escapedQuote = slashCount % 2 === 1 ? '"' : '';
    const content = `content: "before${escapedSlashes}${escapedQuote}";`;
    const css = `.p${slashCount} { ${content} wxcs_fileinfo: ./p${slashCount}; color: red; }`;
    const stripped = stripWxcsDirectives(css);
    assert.ok(stripped.includes(content), `string content changed with ${slashCount} preceding slashes`);
    assert.doesNotMatch(stripped, new RegExp(`wxcs_fileinfo\\s*:`));
    assert.equal(stripWxcsDirectives(stripped), stripped);
  }

  for (let slashCount = 0; slashCount <= 12; slashCount += 1) {
    const escapedSlashes = '\\'.repeat(slashCount);
    const escapedQuote = slashCount % 2 === 1 ? '"' : '';
    const css = `.p${slashCount} { content: "value${escapedSlashes}${escapedQuote}"; wxcs_originclass: .p${slashCount}; margin: 0; }`;
    const stripped = stripWxcsDirectives(css);
    assert.ok(stripped.includes(`content: "value${escapedSlashes}${escapedQuote}";`));
    assert.doesNotMatch(stripped, /wxcs_originclass\\s*:/);
  }
});

test('parse skip threshold is strict and uses actual file bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'parse-size-boundary-'));
  const file = join(dir, 'input.js');
  try {
    for (const size of [0, 1, SKIP_PARSE_BYTES - 1, SKIP_PARSE_BYTES]) {
      writeFileSync(file, Buffer.alloc(size));
      assert.equal(shouldSkipParse(file), false, `size ${size} must be parsed`);
    }
    for (const size of [SKIP_PARSE_BYTES + 1, SKIP_PARSE_BYTES + 2, SKIP_PARSE_BYTES * 2]) {
      writeFileSync(file, Buffer.alloc(size));
      assert.equal(shouldSkipParse(file), true, `size ${size} must be skipped`);
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('parseJS executes the strict size threshold on generated invalid sources', () => {
  const dir = mkdtempSync(join(tmpdir(), 'parse-js-threshold-'));
  const file = join(dir, 'input.js');
  try {
    for (const size of [SKIP_PARSE_BYTES - 1, SKIP_PARSE_BYTES]) {
      writeFileSync(file, `${' '.repeat(size - 1)}!`);
      assert.throws(() => parseJS(file), undefined, `invalid source at ${size} bytes must reach parser`);
    }
    for (const size of [SKIP_PARSE_BYTES + 1, SKIP_PARSE_BYTES * 2]) {
      writeFileSync(file, `${' '.repeat(size - 1)}!`);
      assert.doesNotThrow(() => parseJS(file), `oversized source at ${size} bytes must be skipped`);
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('all parser entry points skip oversized generated malformed files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'parse-entry-threshold-'));
  const cases = [
    {name: 'input.js', parse: parseJS, invalid: '!'},
    {name: 'input.wxss', parse: parseWXSS, invalid: '{'},
    {name: 'input.wxml', parse: (file) => parseWXML(file, dir), invalid: '<view>'},
  ];
  try {
    for (const item of cases) {
      const file = join(dir, item.name);
      writeFileSync(file, `${' '.repeat(SKIP_PARSE_BYTES + 1 - item.invalid.length)}${item.invalid}`);
      assert.doesNotThrow(() => item.parse(file), `${item.name} above limit must skip parser`);
      writeFileSync(file, `${' '.repeat(SKIP_PARSE_BYTES - item.invalid.length)}${item.invalid}`);
      assert.throws(() => item.parse(file), undefined, `${item.name} at limit must reach parser`);
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('4.x wxcs runtime directives are stripped before CSS parsing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wxcs-'));
  const file = join(dir, 'comp.wxss');
  writeFileSync(file, [
    '.mask {',
    '    padding: 48rpx;',
    '    ;wxcs_style_padding: 48rpx;',
    '    position: fixed;',
    '    wxcs_originclass: .mask;',
    '    wxcs_fileinfo: ./components/mask;',
    '}'
  ].join('\n'));
  try {
    parseWXSS(file); // must not throw (strict parser mode)
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('plain CSS still parses unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wxcs2-'));
  const file = join(dir, 'plain.css');
  writeFileSync(file, '.a { color: red; background: #fff; }\n.a .b { margin: 0 auto; }\n');
  try {
    parseWXSS(file);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('valid nested @supports condition grouping parses while malformed conditions still fail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wxss-supports-'));
  try {
    const valid = [
      '@supports ((-webkit-backdrop-filter: blur(1px)) or (backdrop-filter: blur(1px))) { .a { color: red; } }',
      '@supports ((display: grid) and ((display: flex) or (display: inline-grid))) { .a { color: red; } }',
      '@supports (not ((display: grid) or (display: flex))) { .a { color: red; } }',
      '@supports ((selector(a > b)) or (display: flex)) { .a { color: red; } }',
      '@media ((min-width: 1px) or (min-height: 2px)) { .a { color: red; } }',
      '@media ((min-width: 1px) and ((max-width: 3px) or (orientation: landscape))) { .a { color: red; } }',
      '@media ((min-width: 1px) and (max-width: 2px)) or (height: 3px) { .a { color: red; } }',
      '@media not ((min-width: 1px) and (max-width: 3px)) { .a { color: red; } }',
      '@media screen and ((min-width: 1px) or (max-width: 3px)) { .a { color: red; } }',
      '@media (/*group*/(min-width: 1px) or (max-width: 2px)) { .a { color: red; } }',
      '@media screen and /*before*/ ((min-width: 1px) or (max-width: 2px)) { .a { color: red; } }',
      '@media ((min-width: 1px) /* inner */ and (max-width: 2px)) { .a { color: red; } }',
      '@supports (display: grid) and (not (color: red)) { .a { color: red; } }',
      '@supports (--theme: dark) { .a { color: red; } }',
      '@supports (--theme: ) { .a { color: red; } }',
    ];
    valid.forEach((css, index) => {
      const file = join(dir, `valid-${index}.wxss`);
      writeFileSync(file, css);
      assert.doesNotThrow(() => parseWXSS(file), `valid condition case ${index} must parse`);
    });
    const invalid = [
      '@supports ((display: flex) or ) { .a { color: red; } }',
      '@supports (display: flex { .a { color: red; } }',
      '@supports ((display: flex) or (display: grid) and (display: block)) { .a { color: red; } }',
      '@supports ((display:) or (color: red)) { .a { color: red; } }',
      '@supports ((display: grid) or (color:)) { .a { color: red; } }',
      '@supports (display:) { .a { color: red; } }',
      '@supports (display: ) { .a { color: red; } }',
      '@supports (display:/* comment */) { .a { color: red; } }',
      '@supports (display: grid) and (color: red) or (border: 1px) { .a { color: red; } }',
      '@supports not (display: grid) and (color: red) { .a { color: red; } }',
      '@media ((min-width: 1px) or ) { .a { color: red; } }',
      '@media ((min-width: 1px) and ) { .a { color: red; } }',
      '@media screen and ((min-width: 1px) or ) { .a { color: red; } }',
      '@media ((min-width: 1px) and (max-width: 2px) or (height: 3px)) { .a { color: red; } }',
      '@media ((min-width: 1px) or (max-width: 2px) and (height: 3px)) { .a { color: red; } }',
      '@media (min-width: 1px) and (max-width: 2px) or (height: 3px) { .a { color: red; } }',
      '@media screen and (min-width: 1px) or (max-width: 2px) { .a { color: red; } }',
      '@media not (min-width: 1px) and (max-width: 2px) { .a { color: red; } }',
    ];
    invalid.forEach((css, index) => {
      const file = join(dir, `invalid-${index}.wxss`);
      writeFileSync(file, css);
      assert.throws(() => parseWXSS(file), undefined, `invalid condition case ${index} must fail`);
    });
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('escaped identifiers, raw legacy values, and general-enclosed supports parse', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wxss-condition-variants-'));
  try {
    const valid = [
      '.a { --brand: red; color: var(--brand); } @supports ((display: grid) or (display: flex)) { .b { color: red; } }',
      '@supports ((--theme: dark) or (display: grid)) { .a { color: red; } }',
      '@supports ((--x: ) or (display: grid)) { .a { color: red; } }',
      '@supports ((display: grid) or (display: flex)) { .a { filter: alpha(opacity=50); } }',
      String.raw`@media n\6ft (color) { .a { color: red; } }`,
      String.raw`@media \73 creen and ((min-width: 1px) or (max-width: 2px)) { .a { color: red; } }`,
      String.raw`@media s\63reen and ((min-width: 1px) or (max-width: 2px)) { .a { color: red; } }`,
      String.raw`@media (color) a\6e d (hover) { .a { color: red; } }`,
      '@supports (unknown syntax) { .a { color: red; } }',
      '@supports font-tech(color-COLRv1) { .a { color: red; } }',
      '@supports font-format(woff2) { .a { color: red; } }',
      '@supports (foo 1px) { .a { color: red; } }',
      '@supports font-tech(color-COLRv1) and (display: grid) { .a { color: red; } }',
      '@supports (foo (bar)) { .a { color: red; } }',
      '@supports (foo var(--x)) { .a { color: red; } }',
      '@supports (foo calc(1px)) { .a { color: red; } }',
      '@supports ((color: red) or (foo (bar))) { .a { color: red; } }',
      '@supports (foo var(--x, (bar))) { .a { color: red; } }',
      '@supports (foo [bar]) { .a { color: red; } }',
      '@supports ((foo) and (bar)) { .a { color: red; } }',
      '@supports (((foo) or (bar))) { .a { color: red; } }',
      '@media foo(color) { .a { color: red; } }',
      '@media screen and foo(color) { .a { color: red; } }',
      '@media foo(var(--x)) { .a { color: red; } }',
      '@media (unknown syntax) { .a { color: red; } }',
      '@media ((foo 1px) or (bar)) { .a { color: red; } }',
      '@media ((foo var(--x)) or (color)) { .a { color: red; } }',
      '@media font-tech() { .a { color: red; } }',
      '@media font-format() { .a { color: red; } }',
      '@media font-tech(a b) { .a { color: red; } }',
      '@media foo(a:b) { .a { color: red; } }',
      '@supports selector(.a > .b) { .a { color: red; } }',
      '@supports selector(:is(.a, .b)) { .a { color: red; } }',
      '@supports selector(.a:has(+ .b)) { .a { color: red; } }',
      '@supports selector(.a::part(foo bar)) { .a { color: red; } }',
      '@supports selector(:lang(en, fr)) { .a { color: red; } }',
      '@supports selector(::part(--foo)) { .a { color: red; } }',
      '@supports selector(::cue(.a)) { .a { color: red; } }',
      '@supports selector(::cue-region(.a)) { .a { color: red; } }',
      String.raw`@supports selector(.a:state(\66 oo)) { .a { color: red; } }`,
      '@supports selector(::part(foo /*c*/ bar)) { .a { color: red; } }',
      String.raw`@supports selector(::part(\31 23)) { .a { color: red; } }`,
      '@supports selector(.a:state(/*c*/foo)) { .a { color: red; } }',
      '@supports (foo bar: baz) { .a { color: red; } }',
      '@media (foo = bar) { .a { color: red; } }',
      '@media foo(url("a b")) { .a { color: red; } }',
      String.raw`@media screen\( and ((min-width: 1px) or (max-width: 2px)) { .a { color: red; } }`,
      String.raw`@media screen\,and and ((min-width: 1px) or (max-width: 2px)) { .a { color: red; } }`,
      String.raw`@\6d edia ((min-width: 1px) or (max-width: 2px)) { .a { color: red; } }`,
      String.raw`@\6d edia screen { .a { color: red; } }`,
      String.raw`@\6d edia not (color) { .a { color: red; } }`,
      String.raw`@\6d edia screen, print { .a { color: red; } }`,
      String.raw`@\73 upports ((display: grid) or (display: flex)) { .a { color: red; } }`,
      String.raw`@\73 upports (foo) { .a { color: red; } }`,
    ];
    valid.forEach((css, index) => {
      const file = join(dir, `valid-${index}.wxss`);
      writeFileSync(file, css);
      assert.doesNotThrow(() => parseWXSS(file), `valid condition variant ${index} must parse`);
    });
    const invalid = [
      '@supports font-tech() { .a { color: red; } }',
      '@supports font-format() { .a { color: red; } }',
      '@supports font-tech(,) { .a { color: red; } }',
      '@supports font-format(,) { .a { color: red; } }',
      '@supports font-tech(foo,) { .a { color: red; } }',
      '@supports font-tech(,foo) { .a { color: red; } }',
      '@supports font-tech(foo,,bar) { .a { color: red; } }',
      '@supports (foo !important) { .a { color: red; } }',
      '@supports (foo;) { .a { color: red; } }',
      '@supports (foo } bar) { .a { color: red; } }',
      '@supports (foo ]) { .a { color: red; } }',
      '@supports (foo url(bad"url)) { .a { color: red; } }',
      '@media - { .a { color: red; } }',
      '@media - and ((min-width: 1px) or (max-width: 2px)) { .a { color: red; } }',
      String.raw`@media n\6ft and ((min-width: 1px) or (max-width: 2px)) { .a { color: red; } }`,
      String.raw`@\6d edia screen and { .a { color: red; } }`,
      String.raw`@\73 upports foo bar { .a { color: red; } }`,
      String.raw`@media ((min-width: 1px) a\6e d (max-width: 2px) or (height: 3px)) { .a { color: red; } }`,
      String.raw`@media n\6ft (min-width: 1px) and (max-width: 2px) { .a { color: red; } }`,
      '@supports ((foo) and) { }',
      '@supports ((foo) or ) { }',
      '@supports ((foo) or or (bar)) { }',
      '@supports ((foo) and (bar) or (baz)) { }',
      '@supports (not (foo) and (bar)) { }',
      '@supports ((foo) not (bar)) { }',
      '@media screen, { .a { color: red; } }',
      '@media screen, print, { }',
      '@media only screen, { }',
      '@media screen and (color), { }',
      '@supports ((foo and)) { }',
      '@supports (((foo) or or (bar))) { }',
      '@media (color)and(hover) { }',
      '@media screen and(min-width: 1px) { }',
      '@media (color) and(hover) { }',
      '@supports (and) { }',
      '@supports ((and)) { }',
      '@supports (((or))) { }',
      '@supports ((not)) and (display: grid) { }',
      '@media foo(;) { }',
      '@media foo(!important) { }',
      '@media foo(}) { }',
      '@media foo(;) and (color) { }',
      '@media ( /* comment */ ) { }',
      '@supports ( /* comment */ ) and (display: grid) { }',
      '@supports selector() { }',
      '@supports selector(,) { }',
      '@supports selector(>>) { }',
      '@supports selector(.a:nth-child()) { }',
      '@supports selector(.a::slotted(.b .c)) { }',
      '@supports selector(:lang(foo bar)) { }',
      '@supports selector(.a:state(foo;bar)) { }',
      '@supports selector(.a::before(x)) { }',
      '@supports selector(.a:state(foo bar)) { }',
      '@supports selector(.a:state(foo/**/bar)) { }',
      '@media (color: red !important) { }',
      '@media (min-width: 1px !important) { }',
      '@supports ((display: grid) or (--x: url(bad"quote))) { }',
      '.a { --x: url(bad"quote); }',
      '.a > { color: red; }',
      '.a::slotted(.b .c) { color: red; }',
      '.a:not() { color: red; }',
      '.a:nth-child() { color: red; }',
      '.a { color: ; }',
      '.a { color: red; } .b > { width: 1px; }',
      '@supports ((display: grid) or (display: flex)) { .b { color: blue; } } .a > { color: red; }',
      '@supports ((display: grid) or (display: flex)) { .b { color: blue; } } .a { color: ; }',
      '@media ((min-width: 1px) or (min-height: 2px)) { .x { color: red; } } .a:nth-child() { color: red; }',
      '.a { --x: "bad\nstring"; }',
      '.a { color: var(--x, url(bad"quote)); }',
      '@supports (foo, and) { }',
      '@supports (foo/and) { }',
      '@supports (foo 1px and 2px) { }',
      '@media foo(;) { }',
      '@media foo(!important) { }',
      '@media foo(}) { }',
      '@media foo(url(a b)) { }',
      '@media foo(url(a\nb)) { }',
    ];
    invalid.forEach((css, index) => {
      const file = join(dir, `invalid-${index}.wxss`);
      writeFileSync(file, css);
      assert.throws(() => parseWXSS(file), undefined, `invalid condition variant ${index} must fail`);
    });
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('truncated WXML tag at EOF is rejected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wxml-truncated-'));
  try {
    for (const content of ['<view', '<view a="1"', 'text<view></view><view']) {
      const file = join(dir, 'truncated.wxml');
      writeFileSync(file, content);
      assert.throws(() => parseWXML(file, dir), undefined, `truncated WXML must fail: ${content}`);
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('WXML WXS close, text moustache, and src attribute references are parsed structurally', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wxml-structure-'));
  try {
    writeFileSync(join(dir, 'real.wxml'), '<view></view>');
    const valid = [
      '<wxs>var s = "</wxsx>";</wxs><view></view>',
      '<view>\u0130</view><wxs>var a=1;</wxs><view></view>',
      '<view>{{ a < b }}</view>',
      '<view>{{ a < b && b > c ? 1 : 2 }}</view>',
      '<view>{{ "}}" < x ? "a" : "b" }}</view>',
      '<view>{{ "{{" }}</view>',
      '<view data-v="a\\"></view>',
      '<view data-v="a\\\\"></view>',
      '<view data-title="a\\""></view>',
      '<view data-title="a\\\"\"></view>',
      '<view title="a\\"b=c"></view>',
      '<view title="a\\" b=c"></view>',
      '<view title="a\\" data="{{x > y}}"></view>',
      '<view title="' + '\\" a='.repeat(200) + '"></view>',
      '<view title="' + '\\" a='.repeat(3000) + '"></view>',
    ];
    valid.forEach((content, index) => {
      const file = join(dir, `valid-${index}.wxml`);
      writeFileSync(file, content);
      assert.doesNotThrow(() => parseWXML(file, dir));
    });
    const refFile = join(dir, 'refs.wxml');
    writeFileSync(refFile, `<import data-src="./nonexistent.wxml" src="./real.wxml"/><include title=' src="./fake.wxml"'/>`);
    assert.deepEqual(parseWXML(refFile, dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wxcs directives terminated by a block brace are stripped before parsing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wxcs-brace-'));
  try {
    const file = join(dir, 'brace.wxss');
    writeFileSync(file, '.a { color: red; wxcs_fileinfo: ./x }');
    assert.doesNotThrow(() => parseWXSS(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WeChat deep descendant selectors remain parseable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wxss-deep-selector-'));
  try {
    for (const css of ['page .a >>> .b{color:red}', '.a>>>.b{color:red}']) {
      const file = join(dir, 'deep.wxss');
      writeFileSync(file, css);
      assert.doesNotThrow(() => parseWXSS(file));
    }
    for (const css of ['.a >> .b{color:red}', '.a > {color:red}']) {
      const file = join(dir, 'invalid-deep.wxss');
      writeFileSync(file, css);
      assert.throws(() => parseWXSS(file));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy IE-only filter declarations are tolerated during WXSS verification', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wxss-legacy-ie-'));
  const file = join(dir, 'legacy.wxss');
  writeFileSync(file, [
    '.legacy {',
    '    filter: alpha(opacity=50);',
    '    filter: alpha(opacity=80);',
    '    -ms-filter: "alpha(opacity=50)";',
    '    /* legacy fallback */ filter: alpha(opacity=30);',
    '    filter: alpha(opacity=50) !important;',
    '    filter: /* comment */ alpha(opacity=40);',
    '    filter /* comment */ : alpha(opacity=20);',
    '    filter: alpha /* comment */ (opacity=10);',
    '    filter: progid:DXImageTransform.Microsoft.gradient(startColorstr="#fff", endColorstr="#000");',
    '    filter: progid:DXImageTransform.Microsoft.gradient(startColorstr="#000", endColorstr="#fff");',
    '    opacity: .5;',
    '}',
    '.modern {',
    '    -webkit-filter: blur(2px);',
    '    --filter: alpha(opacity=50);',
    '    content: "filter: alpha(opacity=50)";',
    '}'
  ].join('\n'));
  const preserved = stripWxcsDirectives(readFileSync(file, 'utf8'));
  assert.match(preserved, /-webkit-filter: blur\(2px\)/);
  assert.match(preserved, /--filter: alpha\(opacity=50\)/);
  assert.match(preserved, /content: "filter: alpha\(opacity=50\)"/);
  try {
    parseWXSS(file); // strict CSS parser must not reject WebView-ignored IE filters
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

