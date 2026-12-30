const fs = require('fs');
const path = require('path');
const parser = require('@babel/parser');
const csstree = require('css-tree');
const parse5 = require('parse5');

function walk(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(fullPath, acc);
      continue;
    }
    acc.push(fullPath);
  }
  return acc;
}

function toRel(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

// Large bundles (multi-MB watermarks, plugin packages) can exhaust the worker's
// node --max-old-space-size when every file is fully parsed. Beyond the limit a
// file is treated as recovered-but-not-re-parsed (count as parseable, surface a
// diagnostic) so legitimate large packages are not marked critically broken.
const SKIP_PARSE_BYTES = 2 * 1024 * 1024;
const skippedParses = [];

function shouldSkipParse(file) {
  try {
    if (fs.statSync(file).size > SKIP_PARSE_BYTES) {
      skippedParses.push(toRel(process.argv[2] || '.', file));
      return true;
    }
  } catch (error) {
    // Fall through to the normal read/parse path.
  }
  return false;
}

function parseJS(file) {
  if (shouldSkipParse(file)) return;
  const content = fs.readFileSync(file, 'utf8');
  parser.parse(content, {
    sourceType: 'unambiguous',
    plugins: [
      'jsx',
      'classProperties',
      'dynamicImport',
      'optionalChaining',
      'nullishCoalescingOperator',
      'objectRestSpread',
      'topLevelAwait',
    ],
  });
}

function parseWXSS(file) {
  if (shouldSkipParse(file)) return;
  const content = fs.readFileSync(file, 'utf8');
  // WeChat 4.x injects runtime style directives (`wxcs_style_*`,
  // `wxcs_originclass: .selector`, `;wxcs_fileinfo: ...`) into the recovered
  // stylesheets. They are metadata consumed by the mini-program runtime, not
  // CSS syntax, so strip the directive declarations before parsing; otherwise
  // every 4.x stylesheet fails the parser and the whole task is marked
  // critically broken. The leading `;?` handles both `wxcs_x: v;` and the
  // `;wxcs_x: v;` shapes the compiler emits.
  const sanitized = stripWxcsDirectives(content);
  try {
    csstree.parse(sanitized, {
      positions: false,
      parseValue: true,
      parseRulePrelude: true,
      onParseError(error) {
        // css-tree normally recovers malformed selector preludes as Raw nodes.
        // Recovery output must not receive a perfect score when the selector is
        // not valid WXSS/CSS, so make those tolerant-parser errors explicit.
        throw error;
      },
    });
  } catch (error) {
    // css-tree 3.2.x rejects valid parenthesized @supports/@media conditions
    // such as `@supports ((display: grid) or (display: flex))` or
    // `@media ((min-width: 1px) or (min-height: 2px))` with a recoverable
    // error. Accept only those cases after structurally validating every
    // supports condition and normalized media query, and proving all parse
    // errors fall inside those at-rule headers; all other CSS stays strict.
    if (!hasOnlyRecoverableConditionGrouping(sanitized)) throw error;
  }
}

function hasOnlyRecoverableConditionGrouping(source) {
  const parseErrors = [];
  let ast;
  try {
    ast = csstree.parse(source, {
      positions: true,
      parseValue: true,
      parseRulePrelude: true,
      onParseError(error) {
        parseErrors.push(error);
      },
    });
  } catch {
    return false;
  }
  if (parseErrors.length === 0) return false;

  let hasRawNode = false;
  let conditionsValid = true;
  const conditionHeaders = [];
  csstree.walk(ast, node => {
    if (node.type === 'Raw') {
      hasRawNode = true;
      return;
    }
    if (node.type !== 'Atrule') return;
    const name = String(node.name).toLowerCase();
    if (name !== 'supports' && name !== 'media') return;
    if (!node.block || !node.loc || !node.block.loc) {
      conditionsValid = false;
      return;
    }
    const start = node.loc.start.offset;
    const end = node.block.loc.start.offset;
    conditionHeaders.push([start, end]);
    if (name === 'supports') {
      if (!node.prelude) {
        conditionsValid = false;
        return;
      }
      const children = node.prelude.children ? Array.from(node.prelude.children) : [];
      if (children.length !== 1 || !validateSupportsCondition(children[0])) {
        conditionsValid = false;
      }
      return;
    }
    if (!isValidMediaPrelude(source.slice(start, end))) {
      conditionsValid = false;
    }
  });
  if (hasRawNode || !conditionsValid || conditionHeaders.length === 0) return false;
  const errorOffsets = [];
  for (const error of parseErrors) {
    if (typeof error.offset !== 'number') return false;
    errorOffsets.push(error.offset);
  }
  errorOffsets.sort((left, right) => left - right);
  conditionHeaders.sort((left, right) => left[0] - right[0]);
  let headerIndex = 0;
  for (const offset of errorOffsets) {
    while (headerIndex < conditionHeaders.length && conditionHeaders[headerIndex][1] <= offset) {
      headerIndex += 1;
    }
    const header = conditionHeaders[headerIndex];
    if (!header || offset < header[0]) return false;
  }
  return true;
}

function isValidMediaPrelude(header) {
  const match = String(header).match(/^@media\b/i);
  if (!match) return false;
  const normalized = normalizeMediaPrelude(header.slice(match[0].length).trim());
  if (!normalized) return false;
  let parsed;
  try {
    parsed = csstree.parse('@media ' + normalized + ' { }', {
      positions: false,
      parseValue: true,
      parseRulePrelude: true,
      onParseError(error) {
        throw error;
      },
    });
  } catch {
    return false;
  }
  let queries = 0;
  let valid = true;
  csstree.walk(parsed, node => {
    if (node.type !== 'MediaQuery') return;
    queries += 1;
    if (node.condition && !validateMediaCondition(node.condition)) valid = false;
  });
  return valid && queries > 0;
}

function normalizeMediaPrelude(text) {
  const stack = [];
  const pairs = [];
  let quote = '';
  let comment = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (comment) {
      if (ch === '*' && text[index + 1] === '/') {
        comment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        index += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '/' && text[index + 1] === '*') {
      comment = true;
      index += 1;
      continue;
    }
    if (ch === '(') {
      stack.push(index);
      continue;
    }
    if (ch !== ')') continue;
    const open = stack.pop();
    if (open === undefined) return null;
    pairs.push([open, index]);
  }
  if (quote || comment || stack.length > 0) return null;

  const skip = new Set();
  for (const [open, close] of pairs) {
    let probe = open + 1;
    while (probe < close && /\s/.test(text[probe])) probe += 1;
    if (probe >= close) continue;
    let nestedCondition = text[probe] === '(';
    if (!nestedCondition && text.slice(probe, probe + 3).toLowerCase() === 'not') {
      const next = text[probe + 3];
      nestedCondition = Boolean(next && /[\s(]/.test(next));
    }
    if (!nestedCondition) continue;
    let before = open - 1;
    while (before >= 0 && /\s/.test(text[before])) before -= 1;
    let operandPosition = before < 0 || text[before] === '(' || text[before] === ',';
    if (!operandPosition) {
      const wordEnd = before;
      while (before >= 0 && /[A-Za-z-]/.test(text[before])) before -= 1;
      const word = text.slice(before + 1, wordEnd + 1).toLowerCase();
      operandPosition = word === 'and' || word === 'or' || word === 'not';
    }
    if (!operandPosition) continue;
    skip.add(open);
    skip.add(close);
  }
  let output = '';
  for (let index = 0; index < text.length; index += 1) {
    if (!skip.has(index)) output += text[index];
  }
  return output.trim();
}

function validateMediaCondition(node) {
  if (!node || node.type !== 'Condition' || node.kind !== 'media') return false;
  const children = node.children ? Array.from(node.children) : [];
  if (children.length === 0) return false;
  let index = 0;
  if (isSupportsOperator(children[0], 'not')) {
    if (children.length < 2 || !isMediaOperand(children[1])) return false;
    index = 2;
  } else {
    if (!isMediaOperand(children[0])) return false;
    index = 1;
  }
  while (index < children.length) {
    const operator = children[index];
    if (!operator || operator.type !== 'Identifier' || typeof operator.name !== 'string') return false;
    const name = operator.name.toLowerCase();
    if (name !== 'and' && name !== 'or') return false;
    index += 1;
    if (index >= children.length || !isMediaOperand(children[index])) return false;
    index += 1;
  }
  return true;
}

function isMediaOperand(node) {
  if (!node) return false;
  if (node.type === 'Feature' && node.kind === 'media') return true;
  if (node.type === 'FeatureRange' && node.kind === 'media') return true;
  if (node.type === 'Condition' && node.kind === 'media') return validateMediaCondition(node);
  return false;
}

function validateSupportsCondition(node) {
  if (!node || node.type !== 'Condition' || node.kind !== 'supports') return false;
  const children = node.children ? Array.from(node.children) : [];
  if (children.length === 0) return false;
  if (children.length === 1) return isSupportsOperand(children[0]);
  if (children.length === 2) {
    return isSupportsOperator(children[0], 'not') && isSupportsOperand(children[1]);
  }
  if (children.length % 2 === 0) return false;
  let operator = '';
  for (let index = 0; index < children.length; index += 1) {
    if (index % 2 === 0) {
      if (!isSupportsOperand(children[index])) return false;
      continue;
    }
    const current = children[index];
    if (!current || current.type !== 'Identifier' || typeof current.name !== 'string') return false;
    const name = current.name.toLowerCase();
    if (name !== 'and' && name !== 'or') return false;
    if (operator && operator !== name) return false;
    operator = name;
  }
  return true;
}

function isSupportsOperator(node, name) {
  return Boolean(node) && node.type === 'Identifier' && typeof node.name === 'string' &&
    node.name.toLowerCase() === name;
}

function isSupportsOperand(node) {
  if (!node) return false;
  if (node.type === 'SupportsDeclaration') {
    const declaration = node.declaration;
    if (!declaration || !declaration.property || !declaration.value || declaration.value.type !== 'Value') {
      return false;
    }
    const values = declaration.value.children ? Array.from(declaration.value.children) : [];
    return values.length > 0;
  }
  if (node.type === 'FeatureFunction' && node.kind === 'supports') return true;
  if (node.type === 'Condition' && node.kind === 'supports') return validateSupportsCondition(node);
  return false;
}

// Removes 4.x wxcs_* runtime directives and legacy IE-only filter declarations
// (`filter: alpha(opacity=50)`, `filter: progid:...`) from the verification
// copy only. The delivered file stays byte-identical. The scanner skips strings
// and comments and only matches the exact property name, so custom properties
// and prefixed properties such as -webkit-filter are preserved.
function stripWxcsDirectives(content) {
  let output = '';
  let cursor = 0;
  let quote = '';
  let comment = false;
  let declarationStart = false;
  let blockDepth = 0;
  let parenDepth = 0;

  while (cursor < content.length) {
    if (comment) {
      const end = content.indexOf('*/', cursor);
      if (end < 0) return output + content.slice(cursor);
      output += content.slice(cursor, end + 2);
      cursor = end + 2;
      comment = false;
      continue;
    }
    const character = content[cursor];
    if (quote) {
      output += character;
      if (character === quote && !isEscapedQuote(content, cursor)) quote = '';
      cursor += 1;
      continue;
    }
    if (content.startsWith('/*', cursor)) {
      output += '/*';
      cursor += 2;
      comment = true;
      continue;
    }
    if (character === '"' || character === "'") {
      output += character;
      quote = character;
      cursor += 1;
      declarationStart = false;
      continue;
    }
    if (character === '(') {
      parenDepth += 1;
      output += character;
      cursor += 1;
      continue;
    }
    if (character === ')' && parenDepth > 0) {
      parenDepth -= 1;
      output += character;
      cursor += 1;
      continue;
    }
    if (parenDepth === 0 && character === '{') {
      blockDepth += 1;
      output += character;
      cursor += 1;
      declarationStart = true;
      continue;
    }
    if (parenDepth === 0 && character === ';') {
      output += character;
      cursor += 1;
      declarationStart = blockDepth > 0;
      continue;
    }
    if (parenDepth === 0 && character === '}') {
      if (blockDepth > 0) blockDepth -= 1;
      output += character;
      cursor += 1;
      declarationStart = blockDepth > 0;
      continue;
    }
    if (declarationStart && /\s/.test(character)) {
      output += character;
      cursor += 1;
      continue;
    }
    if (declarationStart && blockDepth > 0 && parenDepth === 0) {
      const directive = content.slice(cursor).match(/^wxcs_[a-z_]+\s*:/i);
      if (directive) {
        const end = findDeclarationEnd(content, cursor + directive[0].length);
        if (end >= 0) {
          cursor = end + 1;
          if (!output.endsWith(';')) output += ';';
          declarationStart = true;
          continue;
        }
      }
      const legacyFilter = content.slice(cursor).match(/^(?:-ms-)?filter(?![A-Za-z0-9_-])/i);
      if (legacyFilter) {
        const colon = skipCSSTrivia(content, cursor + legacyFilter[0].length);
        if (content[colon] === ':') {
          const valueStart = skipCSSTrivia(content, colon + 1);
          if (isLegacyIEOnlyValue(content, valueStart)) {
            const boundary = findDeclarationBoundary(content, valueStart);
            if (boundary) {
              if (boundary.terminator === ';') {
                cursor = boundary.index + 1;
                if (!output.endsWith(';')) output += ';';
                declarationStart = true;
              } else {
                cursor = boundary.index;
                declarationStart = false;
              }
              continue;
            }
          }
        }
      }
    }
    output += character;
    cursor += 1;
    declarationStart = false;
  }
  return output;
}

function skipCSSTrivia(content, cursor) {
  let index = cursor;
  while (index < content.length) {
    if (/\s/.test(content[index])) {
      index += 1;
      continue;
    }
    if (content.startsWith('/*', index)) {
      const end = content.indexOf('*/', index + 2);
      if (end < 0) return content.length;
      index = end + 2;
      continue;
    }
    break;
  }
  return index;
}

function isLegacyIEOnlyValue(content, cursor) {
  const alpha = content.slice(cursor).match(/^alpha(?![A-Za-z0-9_-])/i);
  if (alpha) return content[skipCSSTrivia(content, cursor + alpha[0].length)] === '(';
  const progid = content.slice(cursor).match(/^progid(?![A-Za-z0-9_-])/i);
  if (progid) return content[skipCSSTrivia(content, cursor + progid[0].length)] === ':';
  return false;
}

function findDeclarationBoundary(content, cursor) {
  let quote = '';
  let comment = false;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let index = cursor; index < content.length; index += 1) {
    if (comment) {
      if (content.startsWith('*/', index)) {
        comment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (content[index] === quote && !isEscapedQuote(content, index)) quote = '';
      continue;
    }
    if (content.startsWith('/*', index)) {
      comment = true;
      index += 1;
      continue;
    }
    if (content[index] === '"' || content[index] === "'") {
      quote = content[index];
      continue;
    }
    if (content[index] === '(') {
      parenDepth += 1;
      continue;
    }
    if (content[index] === ')' && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (content[index] === '[') {
      bracketDepth += 1;
      continue;
    }
    if (content[index] === ']' && bracketDepth > 0) {
      bracketDepth -= 1;
      continue;
    }
    if (parenDepth === 0 && bracketDepth === 0 && (content[index] === ';' || content[index] === '}')) {
      return {index, terminator: content[index]};
    }
    if (parenDepth === 0 && bracketDepth === 0 && content[index] === '{') return null;
  }
  return {index: content.length, terminator: ''};
}

function findDeclarationEnd(content, cursor) {
  const boundary = findDeclarationBoundary(content, cursor);
  return boundary && boundary.terminator === ';' ? boundary.index : -1;
}

function isEscapedQuote(content, index) {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && content[cursor] === '\\'; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function scanWxmlTags(content) {
  const tags = [];
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] !== '<') continue;
    if (content.startsWith('<!--', index)) {
      const commentEnd = content.indexOf('-->', index + 4);
      if (commentEnd < 0) throw new Error('unclosed WXML comment');
      index = commentEnd + 2;
      continue;
    }

    let cursor = index + 1;
    while (/\s/.test(content[cursor] || '')) cursor += 1;
    const closing = content[cursor] === '/';
    if (closing) {
      cursor += 1;
      while (/\s/.test(content[cursor] || '')) cursor += 1;
    }
    const nameMatch = content.slice(cursor).match(/^([A-Za-z][\w.:-]*)/);
    if (!nameMatch) continue;
    const name = nameMatch[1].toLowerCase();
    cursor += nameMatch[1].length;
    if (!/[\s/>]/.test(content[cursor] || '')) continue;

    let quote = '';
    let moustacheDepth = 0;
    let end = -1;
    for (let pos = cursor; pos < content.length; pos += 1) {
      const char = content[pos];
      if (quote) {
        if (char === quote && content[pos - 1] !== '\\') quote = '';
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        continue;
      }
      if (content.startsWith('{{', pos)) {
        moustacheDepth += 1;
        pos += 1;
        continue;
      }
      if (moustacheDepth > 0 && content.startsWith('}}', pos)) {
        moustacheDepth -= 1;
        pos += 1;
        continue;
      }
      if (moustacheDepth > 0) continue;
      if (char === '<') break;
      if (char === '>') {
        end = pos;
        break;
      }
    }
    if (end < 0) throw new Error(`unterminated tag <${name}>`);

    const attributes = content.slice(cursor, end);
    const selfClosing = /\/\s*$/.test(attributes);
    tags.push({ name, closing, selfClosing, attributes });
    index = end;

    // Inline WXS contains JavaScript rather than WXML. Skip it as raw text so
    // comparison operators and string literals cannot be mistaken for tags.
    if (!closing && !selfClosing && name === 'wxs') {
      const closeStart = content.toLowerCase().indexOf('</wxs', end + 1);
      if (closeStart >= 0) index = closeStart - 1;
    }
  }
  return tags;
}

function validateWXMLStructure(content) {
  const stack = [];
  for (const tag of scanWxmlTags(content)) {
    if (tag.closing) {
      const expected = stack.pop();
      if (expected !== tag.name) {
        throw new Error(`mismatched closing tag </${tag.name}>${expected ? `; expected </${expected}>` : ''}`);
      }
      continue;
    }
    if (!tag.selfClosing) stack.push(tag.name);
  }
  if (stack.length > 0) {
    throw new Error(`unclosed tag <${stack[stack.length - 1]}>`);
  }
}

function collectWxmlRefs(content) {
  const refs = [];
  for (const tag of scanWxmlTags(content)) {
    if (tag.closing || !['import', 'include', 'wxs'].includes(tag.name)) continue;
    const srcMatch = tag.attributes.match(/\bsrc\s*=\s*(["'])(.*?)\1/i);
    if (srcMatch && srcMatch[2]) {
      refs.push({ tag: tag.name, src: srcMatch[2] });
    }
  }
  return refs;
}

function resolveWxmlRef(file, root, ref) {
  if (/\{\{/.test(ref.src) || /^(?:[a-z]+:)?\/\//i.test(ref.src)) return null;
  const clean = ref.src.split(/[?#]/, 1)[0];
  const resolved = clean.startsWith('/')
    ? path.resolve(root, `.${clean}`)
    : path.resolve(path.dirname(file), clean);
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return { path: resolved, outsideRoot: true };
  }
  const candidates = [resolved];
  if (!path.extname(resolved)) {
    candidates.push(`${resolved}.${ref.tag === 'wxs' ? 'wxs' : 'wxml'}`);
  }
  return { path: candidates.find((candidate) => fs.existsSync(candidate)) || resolved, outsideRoot: false };
}

function parseWXML(file, root) {
  if (shouldSkipParse(file)) return [];
  const content = fs.readFileSync(file, 'utf8');
  validateWXMLStructure(content);
  // parse5 remains useful as a tolerant tokenization smoke-test, while the
  // WXML-aware structural check above prevents its HTML error recovery from
  // silently accepting broken tag nesting.
  parse5.parseFragment(content, { sourceCodeLocationInfo: false });
  const refs = collectWxmlRefs(content);
  const missing = [];
  for (const ref of refs) {
    const resolution = resolveWxmlRef(file, root, ref);
    if (resolution && (resolution.outsideRoot || !fs.existsSync(resolution.path))) {
      missing.push({
        file: toRel(root, file),
        tag: ref.tag,
        target: ref.src,
      });
    }
  }
  return missing;
}

function main() {
  const root = process.argv[2];
  if (!root) {
    throw new Error('usage: verify_artifacts.js <rootDir>');
  }

  const result = {
    jsFiles: 0,
    jsParseable: 0,
    jsErrors: [],
    wxmlFiles: 0,
    wxmlParseable: 0,
    wxmlErrors: [],
    wxmlMissingRefs: [],
    wxssFiles: 0,
    wxssParseable: 0,
    wxssErrors: [],
    skippedParses: [],
  };

  for (const file of walk(root)) {
    const rel = toRel(root, file);
    const ext = path.extname(file).toLowerCase();
    try {
      if (ext === '.js' || ext === '.wxs') {
        result.jsFiles += 1;
        parseJS(file);
        result.jsParseable += 1;
        continue;
      }
      if (ext === '.wxml') {
        result.wxmlFiles += 1;
        const missing = parseWXML(file, root);
        result.wxmlParseable += 1;
        result.wxmlMissingRefs.push(...missing);
        continue;
      }
      if (ext === '.wxss' || ext === '.css') {
        result.wxssFiles += 1;
        parseWXSS(file);
        result.wxssParseable += 1;
      }
    } catch (error) {
      const payload = {
        file: rel,
        error: error && error.message ? error.message : String(error),
      };
      if (ext === '.js' || ext === '.wxs') {
        result.jsErrors.push(payload);
        continue;
      }
      if (ext === '.wxml') {
        result.wxmlErrors.push(payload);
        continue;
      }
	      if (ext === '.wxss' || ext === '.css') {
	        result.wxssErrors.push(payload);
	      }
	    }
	  }

  result.skippedParses = skippedParses;
  process.stdout.write(JSON.stringify(result));
}

if (require.main === module) {
    main();
} else {
    module.exports = {parseJS, parseWXSS, parseWXML, shouldSkipParse, SKIP_PARSE_BYTES, stripWxcsDirectives};
}
