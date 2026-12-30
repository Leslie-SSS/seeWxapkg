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

function hasBadCssValueToken(source) {
  let bad = false;
  try {
    csstree.tokenize(source, type => {
      if (type === csstree.tokenTypes.BadUrl || type === csstree.tokenTypes.BadString) bad = true;
    });
  } catch {
    return true;
  }
  return bad;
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
  if (hasBadCssValueToken(sanitized)) {
    throw new Error('Invalid CSS value token in WXSS');
  }
  let ast;
  try {
    ast = csstree.parse(sanitized, {
      positions: true,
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
    // supports condition and media query, and proving all parse errors fall
    // inside those at-rule headers; all other CSS stays strict.
    if (!hasOnlyRecoverableConditionGrouping(sanitized)) throw error;
    return;
  }
  if (!hasValidConditionStructure(ast, sanitized)) {
    throw new Error('Invalid conditional rule in WXSS');
  }
}

function hasValidConditionStructure(ast, source) {
  let valid = true;
  csstree.walk(ast, node => {
    if (!valid) return;
    if (node.type === 'Atrule') {
      const name = normalizeCssIdentifier(node.name);
      if (name === 'supports' || name === 'media') {
        if (!node.block || !node.loc || !node.block.loc) {
          valid = false;
          return;
        }
        const header = source.slice(node.loc.start.offset, node.block.loc.start.offset);
        if (name === 'supports') {
          if (!isValidSupportsPrelude(header)) valid = false;
        } else if (!isValidMediaPrelude(header)) {
          valid = false;
        }
      }
      return;
    }
    if (node.type === 'Rule') {
      if (!node.prelude || !validateSelectorNode(node.prelude, {relative: false, compoundOnly: false})) valid = false;
      return;
    }
    if (node.type === 'Declaration') {
      const property = typeof node.property === 'string' ? node.property : '';
      if (property && !property.startsWith('--')) {
        const value = node.value;
        if (!value || value.type !== 'Value' || !value.children || !Array.from(value.children).length) valid = false;
      }
      return;
    }
    if (node.type === 'Condition' && node.kind === 'supports') {
      if (!validateSupportsCondition(node)) valid = false;
      return;
    }
    if (node.type === 'MediaQuery') {
      if (!node.mediaType && !node.condition) {
        valid = false;
        return;
      }
      if (node.mediaType && !isMediaTypeWord(decodeCssIdentifier(node.mediaType), node.mediaType)) {
        valid = false;
        return;
      }
      if (node.condition && !validateMediaCondition(node.condition, Boolean(node.mediaType))) valid = false;
    }
  });
  return valid;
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

  let conditionsValid = true;
  const conditionHeaders = [];
  csstree.walk(ast, node => {
    if (node.type === 'Rule') {
      if (!node.prelude || !validateSelectorNode(node.prelude, {relative: false, compoundOnly: false})) {
        conditionsValid = false;
      }
      return;
    }
    if (node.type === 'Declaration') {
      const property = typeof node.property === 'string' ? node.property : '';
      if (property && !property.startsWith('--')) {
        const value = node.value;
        if (!value || value.type !== 'Value' || !value.children || !Array.from(value.children).length) {
          conditionsValid = false;
        }
      }
      return;
    }
    if (node.type !== 'Atrule') return;
    const name = normalizeCssIdentifier(node.name);
    if (name !== 'supports' && name !== 'media') return;
    if (!node.block || !node.loc || !node.block.loc) {
      conditionsValid = false;
      return;
    }
    const start = node.loc.start.offset;
    const end = node.block.loc.start.offset;
    conditionHeaders.push([start, end]);
    if (name === 'supports') {
      if (!isValidSupportsPrelude(source.slice(start, end))) {
        conditionsValid = false;
      }
      return;
    }
    if (!isValidMediaPrelude(source.slice(start, end))) {
      conditionsValid = false;
    }
  });
  if (!conditionsValid || conditionHeaders.length === 0) return false;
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

function decodeCssIdentifier(value) {
  const text = String(value);
  let output = '';
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '\\') {
      output += text[index];
      continue;
    }
    if (index + 1 >= text.length) break;
    let cursor = index + 1;
    if (/[0-9A-Fa-f]/.test(text[cursor])) {
      let hex = '';
      while (cursor < text.length && hex.length < 6 && /[0-9A-Fa-f]/.test(text[cursor])) {
        hex += text[cursor];
        cursor += 1;
      }
      if (cursor < text.length && /[ \t\r\n\f]/.test(text[cursor])) {
        if (text[cursor] === '\r' && text[cursor + 1] === '\n') cursor += 2;
        else cursor += 1;
      }
      const code = parseInt(hex, 16);
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) output += '\uFFFD';
      else output += String.fromCodePoint(code);
      index = cursor - 1;
      continue;
    }
    if (text[cursor] === '\n' || text[cursor] === '\r' || text[cursor] === '\f') {
      index = cursor;
      continue;
    }
    output += text[cursor];
    index = cursor;
  }
  return output;
}

function normalizeCssIdentifier(value) {
  return decodeCssIdentifier(value).toLowerCase();
}

function collectMediaParenPairs(text) {
  const stack = [];
  const pairs = new Map();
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
    if (ch === '\\') {
      const next = skipMediaEscape(text, index, text.length);
      if (next < 0) return null;
      index = next - 1;
      continue;
    }
    if (ch === '(') {
      stack.push(index);
      continue;
    }
    if (ch !== ')') continue;
    const open = stack.pop();
    if (open === undefined) return null;
    pairs.set(open, index);
  }
  if (quote || comment || stack.length > 0) return null;
  return pairs;
}

function skipMediaSpace(text, index, end) {
  while (index < end) {
    if (/\s/.test(text[index])) {
      index += 1;
      continue;
    }
    if (text[index] === '/' && text[index + 1] === '*') {
      const close = text.indexOf('*/', index + 2);
      if (close === -1 || close + 2 > end) return -1;
      index = close + 2;
      continue;
    }
    break;
  }
  return index;
}

function skipMediaEscape(text, index, end) {
  let cursor = index + 1;
  if (cursor >= end) return -1;
  if (/[0-9A-Fa-f]/.test(text[cursor])) {
    let count = 0;
    while (cursor < end && count < 6 && /[0-9A-Fa-f]/.test(text[cursor])) {
      cursor += 1;
      count += 1;
    }
    if (cursor < end && /[ \t\r\n\f]/.test(text[cursor])) {
      if (text[cursor] === '\r' && text[cursor + 1] === '\n') cursor += 2;
      else cursor += 1;
    }
    return cursor;
  }
  if (text[cursor] === '\n' || text[cursor] === '\r' || text[cursor] === '\f') return -1;
  return cursor + 1;
}

function readMediaWord(text, index, end) {
  const start = index;
  while (index < end) {
    const ch = text[index];
    if (/[A-Za-z0-9_-]/.test(ch) || ch.charCodeAt(0) >= 0x80) {
      index += 1;
      continue;
    }
    if (ch === '\\') {
      const next = skipMediaEscape(text, index, end);
      if (next < 0) break;
      index = next;
      continue;
    }
    break;
  }
  const raw = text.slice(start, index);
  return { raw, word: decodeCssIdentifier(raw), end: index };
}

function isMediaTypeWord(word, raw = word) {
  const lower = String(word || '').toLowerCase();
  if (!lower || lower === 'and' || lower === 'or' || lower === 'not' || lower === 'only') return false;
  const rawText = String(raw || '');
  if (!rawText) return false;
  if (rawText[0] === '-') {
    if (rawText.length === 1) return false;
    if (/[0-9]/.test(rawText[1])) return false;
    return !(rawText[1] === '-' && rawText.length === 2);
  }
  return !/[0-9]/.test(rawText[0]);
}

function isMediaFunctionToken(text, word, end) {
  return Boolean(word && word.raw && word.end < end && text[word.end] === '(');
}

function mediaOperandClose(text, index, end, pairs) {
  if (index < 0 || index >= end) return -1;
  if (text[index] === '(') {
    const close = pairs.get(index);
    if (close === undefined || close >= end) return -1;
    if (!validateMediaGroup(text, index, close, pairs)) return -1;
    return close;
  }
  const word = readMediaWord(text, index, end);
  if (!isMediaFunctionToken(text, word, end)) return -1;
  const close = pairs.get(word.end);
  if (close === undefined || close >= end) return -1;
  if (!isValidMediaFunctionContent(text, word.end, close)) return -1;
  return close;
}

function isValidMediaFunctionContent(text, open, close) {
  let depth = 0;
  let quote = '';
  let comment = false;
  for (let index = open + 1; index < close; index += 1) {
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
    if (ch === '/' && text[index + 1] === '*') {
      comment = true;
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '\\') {
      const next = skipMediaEscape(text, index, close);
      if (next < 0) return false;
      index = next - 1;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return false;
      depth -= 1;
      continue;
    }
    if (depth === 0 && (ch === ';' || ch === '!')) return false;
  }
  if (depth !== 0 || quote || comment) return false;
  let badToken = false;
  try {
    csstree.tokenize(text.slice(open + 1, close), type => {
      if (type === csstree.tokenTypes.BadUrl || type === csstree.tokenTypes.BadString) badToken = true;
    });
  } catch {
    return false;
  }
  return !badToken;
}

function mediaGroupStartsCondition(text, open, close) {
  const probe = skipMediaSpace(text, open + 1, close);
  if (probe < 0 || probe >= close) return false;
  if (text[probe] === '(') return true;
  const word = readMediaWord(text, probe, close);
  if (word.word.toLowerCase() !== 'not' || isMediaFunctionToken(text, word, close)) return false;
  const next = skipMediaSpace(text, word.end, close);
  return next >= 0 && next < close && text[next] === '(';
}

function validateMediaFeatureGroup(text, open, close) {
  const inner = text.slice(open + 1, close);
  if (!inner.trim()) return false;
  if (!isValidMediaFunctionContent(text, open, close)) return false;
  try {
    csstree.parse('@media (' + inner + ') { }', {
      positions: false,
      parseValue: true,
      parseRulePrelude: true,
      onParseError(error) {
        throw error;
      },
    });
    return true;
  } catch {
    return false;
  }
}

function validateMediaGroup(text, open, close, pairs) {
  if (mediaGroupStartsCondition(text, open, close)) {
    return validateMediaConditionRange(text, open + 1, close, pairs, false);
  }
  if (!isValidMediaFunctionContent(text, open, close)) return false;
  if (validateMediaFeatureGroup(text, open, close)) return true;
  return isValidSupportsPrelude('@supports (' + text.slice(open + 1, close) + ')');
}

function validateMediaConditionRange(text, start, end, pairs, disallowOr) {
  let index = skipMediaSpace(text, start, end);
  if (index < 0 || index >= end) return false;
  const firstWord = readMediaWord(text, index, end);
  if (firstWord.word.toLowerCase() === 'not' && !isMediaFunctionToken(text, firstWord, end)) {
    const next = skipMediaSpace(text, firstWord.end, end);
    if (next < 0 || next >= end) return false;
    const close = mediaOperandClose(text, next, end, pairs);
    if (close < 0) return false;
    const after = skipMediaSpace(text, close + 1, end);
    return after === end;
  }
  let operator = '';
  while (index < end) {
    const close = mediaOperandClose(text, index, end, pairs);
    if (close < 0) return false;
    index = skipMediaSpace(text, close + 1, end);
    if (index < 0) return false;
    if (index >= end) return true;
    const op = readMediaWord(text, index, end);
    const name = op.word.toLowerCase();
    if ((name !== 'and' && name !== 'or') || op.end === index) return false;
    if (isMediaFunctionToken(text, op, end)) return false;
    if (disallowOr && name === 'or') return false;
    if (operator && operator !== name) return false;
    operator = name;
    index = skipMediaSpace(text, op.end, end);
    if (index < 0 || index >= end) return false;
  }
  return false;
}

function validateMediaTypeAndCondition(text, start, end, pairs) {
  const index = skipMediaSpace(text, start, end);
  if (index < 0 || index >= end) return false;
  const typeWord = readMediaWord(text, index, end);
  if (!typeWord.raw || isMediaFunctionToken(text, typeWord, end)) return false;
  if (!isMediaTypeWord(typeWord.word, typeWord.raw)) return false;
  const next = skipMediaSpace(text, typeWord.end, end);
  if (next < 0) return false;
  if (next >= end) return true;
  const andWord = readMediaWord(text, next, end);
  if (andWord.word.toLowerCase() !== 'and' || isMediaFunctionToken(text, andWord, end)) return false;
  const rest = skipMediaSpace(text, andWord.end, end);
  if (rest < 0 || rest >= end) return false;
  return validateMediaConditionRange(text, rest, end, pairs, true);
}

function validateMediaQuery(text, start, end, pairs) {
  const index = skipMediaSpace(text, start, end);
  if (index < 0 || index >= end) return false;
  if (text[index] === '(') return validateMediaConditionRange(text, start, end, pairs, false);
  const firstWord = readMediaWord(text, index, end);
  if (!firstWord.word) return false;
  const firstIsFunction = isMediaFunctionToken(text, firstWord, end);
  if (firstIsFunction) return validateMediaConditionRange(text, start, end, pairs, false);
  const lower = firstWord.word.toLowerCase();
  if (lower === 'not') {
    const next = skipMediaSpace(text, firstWord.end, end);
    if (next < 0) return false;
    if (next < end) {
      const nextWord = readMediaWord(text, next, end);
      if (text[next] === '(' || isMediaFunctionToken(text, nextWord, end)) {
        return validateMediaConditionRange(text, start, end, pairs, false);
      }
    }
    return validateMediaTypeAndCondition(text, next, end, pairs);
  }
  if (lower === 'only') {
    const next = skipMediaSpace(text, firstWord.end, end);
    if (next < 0) return false;
    return validateMediaTypeAndCondition(text, next, end, pairs);
  }
  return validateMediaTypeAndCondition(text, start, end, pairs);
}

function validateMediaQueryList(prelude) {
  const pairs = collectMediaParenPairs(prelude);
  if (!pairs) return false;
  let start = 0;
  let queries = 0;
  for (let index = 0; index < prelude.length;) {
    const ch = prelude[index];
    if (ch === '/' && prelude[index + 1] === '*') {
      const close = prelude.indexOf('*/', index + 2);
      if (close === -1) return false;
      index = close + 2;
      continue;
    }
    if (ch === '\\') {
      const next = skipMediaEscape(prelude, index, prelude.length);
      if (next < 0) return false;
      index = next;
      continue;
    }
    if (ch === '(') {
      const close = pairs.get(index);
      if (close === undefined) return false;
      index = close + 1;
      continue;
    }
    if (ch === ',') {
      if (!validateMediaQuery(prelude, start, index, pairs)) return false;
      queries += 1;
      start = index + 1;
    }
    index += 1;
  }
  if (!validateMediaQuery(prelude, start, prelude.length, pairs)) return false;
  return queries >= 0;
}

function parseAtRuleHeader(header) {
  const text = String(header);
  if (text[0] !== '@') return null;
  const word = readMediaWord(text, 1, text.length);
  if (!word.raw) return null;
  return { name: word.word.toLowerCase(), preludeStart: word.end };
}

function isValidSupportsPrelude(header) {
  const text = String(header);
  const parsed = parseAtRuleHeader(text);
  if (!parsed || parsed.name !== 'supports') return false;
  const prelude = text.slice(parsed.preludeStart);
  if (!prelude.trim()) return false;
  let ast;
  try {
    ast = csstree.parse('@supports ' + prelude + ' { }', {
      positions: false,
      parseValue: true,
      parseRulePrelude: true,
      onParseError() {},
    });
  } catch {
    return false;
  }
  let condition = null;
  csstree.walk(ast, node => {
    if (node.type !== 'Atrule' || normalizeCssIdentifier(node.name) !== 'supports') return;
    const children = node.prelude && node.prelude.children ? Array.from(node.prelude.children) : [];
    if (children.length === 1 && children[0].type === 'Condition' && children[0].kind === 'supports') {
      condition = children[0];
    }
  });
  return Boolean(condition && validateSupportsCondition(condition));
}

function isValidMediaPrelude(header) {
  const text = String(header);
  const parsed = parseAtRuleHeader(text);
  if (!parsed || parsed.name !== 'media') return false;
  return validateMediaQueryList(text.slice(parsed.preludeStart));
}

function validateMediaCondition(node, disallowOr = false) {
  if (!node || node.type !== 'Condition' || node.kind !== 'media') return false;
  const children = node.children ? Array.from(node.children) : [];
  if (children.length === 0) return false;
  if (children.length === 2 && isSupportsOperator(children[0], 'not')) {
    return isMediaOperand(children[1]);
  }
  if (!isMediaOperand(children[0])) return false;
  let operator = '';
  for (let index = 1; index < children.length; index += 2) {
    const current = children[index];
    if (!current || current.type !== 'Identifier' || typeof current.name !== 'string') return false;
    const name = normalizeCssIdentifier(current.name);
    if (name !== 'and' && name !== 'or') return false;
    if (disallowOr && name === 'or') return false;
    if (operator && operator !== name) return false;
    operator = name;
    if (index + 1 >= children.length || !isMediaOperand(children[index + 1])) return false;
  }
  return true;
}

function isMediaOperand(node) {
  if (!node) return false;
  if (node.type === 'Feature' && node.kind === 'media') return true;
  if (node.type === 'FeatureRange' && node.kind === 'media') return true;
  if (node.type === 'Condition' && node.kind === 'media') return validateMediaCondition(node, false);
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
    const name = normalizeCssIdentifier(current.name);
    if (name !== 'and' && name !== 'or') return false;
    if (operator && operator !== name) return false;
    operator = name;
  }
  return true;
}

function isSupportsOperator(node, name) {
  return Boolean(node) && node.type === 'Identifier' && typeof node.name === 'string' &&
    normalizeCssIdentifier(node.name) === name;
}

function containsSupportsOperator(children) {
  return children.some(child =>
    child && child.type === 'Identifier' && typeof child.name === 'string' &&
    ['and', 'or', 'not'].includes(normalizeCssIdentifier(child.name))
  );
}

function isValidGeneralToken(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'Raw') {
    const raw = String(node.value || '');
    return isValidMediaFunctionContent('(' + raw + ')', 0, raw.length + 1);
  }
  if (node.type === 'Condition' && node.kind === 'supports') {
    const children = node.children ? Array.from(node.children) : [];
    if (children.length === 0 || !children.every(isValidGeneralToken)) return false;
    return !containsSupportsOperator(children);
  }
  if (node.type === 'GeneralEnclosed' && node.kind === 'supports') {
    return isValidGeneralEnclosed(node);
  }
  if (node.type === 'Parentheses' || node.type === 'Brackets' || node.type === 'Function') {
    const children = node.children ? Array.from(node.children) : [];
    return children.every(isValidGeneralToken);
  }
  return ['Identifier', 'Dimension', 'Percentage', 'Number', 'String', 'Operator', 'Hash', 'Url'].includes(node.type);
}

function isValidGeneralEnclosed(node) {
  if (!node || node.type !== 'GeneralEnclosed' || node.kind !== 'supports') return false;
  const children = node.children ? Array.from(node.children) : [];
  const name = node.function ? normalizeCssIdentifier(node.function) : '';
  if (!name) {
    return children.length > 0 && children.every(isValidGeneralToken) &&
      !containsSupportsOperator(children);
  }
  if (name === 'font-tech' || name === 'font-format') {
    if (children.length === 0 || children.length % 2 === 0) return false;
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index];
      if (index % 2 === 0) {
        if (!child || (child.type !== 'Identifier' && child.type !== 'String')) return false;
      } else if (!child || child.type !== 'Operator' || child.value !== ',') {
        return false;
      }
    }
    return true;
  }
  return children.every(isValidGeneralToken);
}

function stripCssComments(value) {
  const text = String(value || '');
  let output = '';
  let index = 0;
  let pendingTrivia = false;
  while (index < text.length) {
    if (text[index] === '/' && text[index + 1] === '*') {
      const close = text.indexOf('*/', index + 2);
      if (close === -1) return null;
      pendingTrivia = true;
      index = close + 2;
      continue;
    }
    if (/\s/.test(text[index])) {
      pendingTrivia = true;
      index += 1;
      continue;
    }
    if (pendingTrivia) {
      if (output.length > 0) output += ' ';
      pendingTrivia = false;
    }
    if (text[index] === '\\') {
      let cursor = index + 1;
      if (/[0-9A-Fa-f]/.test(text[cursor] || '')) {
        let digits = '';
        while (cursor < text.length && digits.length < 6 && /[0-9A-Fa-f]/.test(text[cursor])) {
          digits += text[cursor];
          cursor += 1;
        }
        if (cursor < text.length && /[ \t\r\n\f]/.test(text[cursor]) && digits.length < 6) {
          if (text[cursor] === '\r' && text[cursor + 1] === '\n') cursor += 2;
          else cursor += 1;
        }
      } else if (cursor < text.length) {
        cursor += 1;
      } else {
        return null;
      }
      output += text.slice(index, cursor);
      index = cursor;
      continue;
    }
    output += text[index];
    index += 1;
  }
  return {value: output};
}

function isValidCssIdentToken(raw) {
  const text = String(raw || '');
  if (!text) return false;
  let tokens = [];
  try {
    csstree.tokenize(text, type => {
      const name = csstree.tokenNames[type];
      if (name && name !== 'whitespace-token') tokens.push(name);
    });
  } catch {
    return false;
  }
  if (tokens.length !== 1 || tokens[0] !== 'ident-token') return false;
  const decoded = decodeCssIdentifier(text);
  return decoded.length > 0 && !/[\s;{}()<>,]/.test(decoded);
}

function isValidPartPseudoRaw(raw) {
  const cleaned = stripCssComments(raw);
  if (!cleaned || !cleaned.value) return false;
  let types = [];
  try {
    csstree.tokenize(cleaned.value, type => types.push(csstree.tokenNames[type]));
  } catch {
    return false;
  }
  const nonSpace = types.filter(type => type && type !== 'whitespace-token');
  return nonSpace.length > 0 && nonSpace.every(type => type === 'ident-token');
}

function isValidNthPseudo(child, allowOfSelector) {
  if (!child || child.type !== 'Nth') return false;
  const nth = child.nth;
  if (!nth) return false;
  if (nth.type === 'Identifier') {
    const name = normalizeCssIdentifier(nth.name);
    if (name !== 'odd' && name !== 'even') return false;
  } else if (nth.type !== 'AnPlusB') {
    return false;
  }
  if (child.selector !== null && child.selector !== undefined) {
    if (!allowOfSelector) return false;
    if (!validateSelectorNode(child.selector, {relative: false, compoundOnly: false})) return false;
  }
  return true;
}

function validatePseudoChildren(node, children) {
  if (children.length === 0) return false;
  if (node.type === 'PseudoElementSelector') {
    const name = normalizeCssIdentifier(node.name || '');
    if (name === 'slotted') {
      if (children.length !== 1) return false;
      return validateSelectorNode(children[0], {relative: false, compoundOnly: true});
    }
    if (name === 'part') {
      if (children.length !== 1 || children[0].type !== 'Raw') return false;
      return isValidPartPseudoRaw(children[0].value);
    }
    const functionalPseudoElements = new Set([
      'highlight', 'view-transition-group', 'view-transition-image-pair',
      'view-transition-old', 'view-transition-new', 'picker', 'scroll-button', 'checkmark',
      'cue', 'cue-region',
    ]);
    if (!functionalPseudoElements.has(name)) return false;
    return children.every(child => child && (
      child.type === 'Identifier' ||
      child.type === 'String' ||
      (child.type === 'Raw' && String(child.value || '').trim().length > 0)
    ));
  } else if (node.type === 'PseudoClassSelector') {
    const name = normalizeCssIdentifier(node.name || '');
    if (name === 'has') {
      if (children.length !== 1) return false;
      return validateSelectorNode(children[0], {relative: true, compoundOnly: false});
    }
    if (name === 'not' || name === 'is' || name === 'where' || name === 'matches' || name === 'any') {
      if (children.length !== 1) return false;
      return validateSelectorNode(children[0], {relative: false, compoundOnly: false});
    }
    if (name === 'nth-child' || name === 'nth-last-child') {
      if (children.length !== 1) return false;
      return isValidNthPseudo(children[0], true);
    }
    if (name === 'nth-of-type' || name === 'nth-last-of-type') {
      if (children.length !== 1) return false;
      return isValidNthPseudo(children[0], false);
    }
    if (name === 'lang' || name === 'dir') {
      let expectIdentifier = true;
      for (const child of children) {
        if (!child) return false;
        if (expectIdentifier) {
          if (child.type !== 'Identifier' && child.type !== 'String') return false;
        } else if (child.type !== 'Operator' || child.value !== ',') {
          return false;
        }
        expectIdentifier = !expectIdentifier;
      }
      return !expectIdentifier;
    }
    if (name === 'state') {
      if (children.length !== 1 || children[0].type !== 'Raw') return false;
      const cleaned = stripCssComments(children[0].value);
      if (!cleaned) return false;
      let types = [];
      try {
        csstree.tokenize(cleaned.value, type => types.push(csstree.tokenNames[type]));
      } catch {
        return false;
      }
      return types.filter(type => type && type !== 'whitespace-token').join(',') === 'ident-token' &&
        isValidCssIdentToken(cleaned.value);
    }
  }
  return children.every(child => {
    if (!child) return false;
    if (child.type === 'Raw') return String(child.value || '').trim().length > 0;
    if (child.type === 'Selector' || child.type === 'SelectorList') {
      return validateSelectorNode(child, {relative: false, compoundOnly: false});
    }
    if (child.type === 'Nth') return isValidNthPseudo(child, true);
    return !['Combinator'].includes(child.type);
  });
}

function validateSelectorNode(node, options) {
  if (!node) return false;
  if (node.type === 'SelectorList') {
    const selectors = node.children ? Array.from(node.children) : [];
    return selectors.length > 0 && selectors.every(child => validateSelectorNode(child, options));
  }
  if (node.type === 'Selector') {
    const children = node.children ? Array.from(node.children) : [];
    if (children.length === 0) return false;
    let previousCombinator = false;
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index];
      if (!child) return false;
      if (child.type === 'Combinator') {
        if (options.compoundOnly) return false;
        let runEnd = index;
        while (runEnd + 1 < children.length && children[runEnd + 1] &&
          children[runEnd + 1].type === 'Combinator') runEnd += 1;
        const run = children.slice(index, runEnd + 1);
        if (run.length === 3 && run.every(item => item.name && item.name.trim() === '>')) {
          if (runEnd === children.length - 1 || previousCombinator) return false;
          if (index === 0 && !options.relative) return false;
          previousCombinator = true;
          index = runEnd;
          continue;
        }
        if (index === children.length - 1 || previousCombinator) return false;
        if (index === 0 && !options.relative) return false;
        previousCombinator = true;
        continue;
      }
      previousCombinator = false;
      if (child.type === 'Raw') return false;
      if (child.type === 'PseudoClassSelector' || child.type === 'PseudoElementSelector') {
        if (child.children !== null && child.children !== undefined) {
          const pseudoChildren = Array.from(child.children);
          if (!validatePseudoChildren(child, pseudoChildren)) return false;
        } else if (child.children === null) {
          // Plain pseudo class such as `:hover` has no argument.
          const original = typeof child.name === 'string' ? child.name : '';
          if (!original) return false;
        }
        continue;
      }
      if (child.type === 'Selector' || child.type === 'SelectorList') {
        if (!validateSelectorNode(child, {relative: false, compoundOnly: false})) return false;
        continue;
      }
    }
    return !previousCombinator;
  }
  return false;
}

function isValidSelectorSupport(value) {
  if (!value || (value.type !== 'Selector' && value.type !== 'SelectorList')) return false;
  return validateSelectorNode(value, {relative: false, compoundOnly: false});
}

function isSupportsOperand(node) {
  if (!node) return false;
  if (node.type === 'SupportsDeclaration') {
    const declaration = node.declaration;
    if (!declaration || !declaration.property || !declaration.value) return false;
    if (String(declaration.property).startsWith('--')) {
      // css-tree represents custom-property values as Raw; an empty value is
      // valid for custom properties (`--foo: ;`).
      return declaration.value.type === 'Raw' || declaration.value.type === 'Value';
    }
    if (declaration.value.type !== 'Value') return false;
    const values = declaration.value.children ? Array.from(declaration.value.children) : [];
    return values.length > 0;
  }
  if (node.type === 'FeatureFunction' && node.kind === 'supports') {
    const feature = normalizeCssIdentifier(node.feature || '');
    if (feature === 'selector') return isValidSelectorSupport(node.value);
    return Boolean(node.value);
  }
  if (node.type === 'GeneralEnclosed' && node.kind === 'supports') {
    return isValidGeneralEnclosed(node);
  }
  if (node.type === 'Condition' && node.kind === 'supports') {
    if (validateSupportsCondition(node)) return true;
    const children = node.children ? Array.from(node.children) : [];
    if (children.length === 0 || !children.every(isValidGeneralToken)) return false;
    return !containsSupportsOperator(children);
  }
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
        const boundary = findDeclarationBoundary(content, cursor + directive[0].length);
        if (boundary) {
          if (!output.endsWith(';')) output += ';';
          if (boundary.terminator === ';') {
            cursor = boundary.index + 1;
            declarationStart = true;
          } else if (boundary.terminator === '}') {
            cursor = boundary.index;
            declarationStart = false;
          } else {
            cursor = content.length;
          }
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

function isEscapedQuote(content, index) {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && content[cursor] === '\\'; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function quickQuoteCloser(content, index) {
  if (!isEscapedQuote(content, index)) return true;
  const rest = content.slice(index + 1);
  if (/^\s*\/?>/.test(rest)) return true;
  if (/^\s*$/.test(rest)) return true;
  return /^\s+[A-Za-z_:][\w:.-]*\s*=/.test(rest);
}

function attributesRemainderValid(text) {
  let cursor = 0;
  while (cursor < text.length) {
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
    if (cursor >= text.length) return true;
    if (text[cursor] === '/') return /^\s*$/.test(text.slice(cursor + 1));
    const name = text.slice(cursor).match(/^[A-Za-z_:][\w:.-]*/);
    if (!name) return false;
    cursor += name[0].length;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
    if (text[cursor] === '=') {
      cursor += 1;
      while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
      const quote = text[cursor];
      if (quote === '"' || quote === "'") {
        cursor += 1;
        let closed = false;
        while (cursor < text.length) {
          if (text[cursor] === quote && quickQuoteCloser(text, cursor)) {
            closed = true;
            cursor += 1;
            break;
          }
          cursor += 1;
        }
        if (!closed) return false;
      } else {
        const start = cursor;
        while (cursor < text.length && !/\s/.test(text[cursor]) && text[cursor] !== '/') {
          if (text[cursor] === '"' || text[cursor] === "'") return false;
          cursor += 1;
        }
        if (cursor === start) return false;
      }
    }
  }
  return true;
}

function findTagEndIndex(text) {
  let cursor = 0;
  let quote = '';
  while (cursor < text.length) {
    const char = text[cursor];
    if (quote) {
      if (char === quote && quickQuoteCloser(text, cursor)) quote = '';
      cursor += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      cursor += 1;
      continue;
    }
    if (char === '>') return cursor;
    cursor += 1;
  }
  return -1;
}

let attributeQuoteBudget = 0;

function isAttributeQuoteCloser(content, index, quote) {
  if (!isEscapedQuote(content, index)) return true;
  if (attributeQuoteBudget <= 0) return quickQuoteCloser(content, index);
  attributeQuoteBudget -= 1;
  const rest = content.slice(index + 1);
  if (/^\s*\/?>/.test(rest)) return true;
  if (/^\s*$/.test(rest)) return true;
  if (!/^\s+[A-Za-z_:][\w:.-]*\s*=/.test(rest)) return false;
  const tagEnd = findTagEndIndex(rest);
  const segment = tagEnd >= 0 ? rest.slice(0, tagEnd) : rest;
  return attributesRemainderValid(segment);
}

function scanWxmlTags(content) {
  const tags = [];
  attributeQuoteBudget = 64;
  for (let index = 0; index < content.length; index += 1) {
    if (content.startsWith('{{', index)) {
      let depth = 1;
      let pos = index + 2;
      let quote = '';
      while (pos < content.length && depth > 0) {
        const char = content[pos];
        if (quote) {
          if (char === '\\') {
            pos += 2;
            continue;
          }
          if (char === quote) quote = '';
          pos += 1;
          continue;
        }
        if (char === '"' || char === "'" || char === '`') {
          quote = char;
          pos += 1;
          continue;
        }
        if (content.startsWith('{{', pos)) {
          depth += 1;
          pos += 2;
        } else if (content.startsWith('}}', pos)) {
          depth -= 1;
          pos += 2;
        } else {
          pos += 1;
        }
      }
      index = pos - 1;
      continue;
    }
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
    if (content[cursor] === undefined) throw new Error(`unterminated tag <${name}>`);
    if (!/[\s/>]/.test(content[cursor])) continue;

    let quote = '';
    let moustacheDepth = 0;
    let end = -1;
    for (let pos = cursor; pos < content.length; pos += 1) {
      const char = content[pos];
      if (quote) {
        if (char === quote && isAttributeQuoteCloser(content, pos)) quote = '';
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
      const tail = content.slice(end + 1);
      const closeMatch = /<\/wxs(?=[\s/>])/i.exec(tail);
      if (closeMatch) index = end + closeMatch.index;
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

function parseWxmlAttributes(text) {
  const attributes = {};
  attributeQuoteBudget = 64;
  let cursor = 0;
  while (cursor < text.length) {
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
    if (cursor >= text.length || text[cursor] === '/') break;
    const nameMatch = text.slice(cursor).match(/^[^\s=/>]+/);
    if (!nameMatch) {
      cursor += 1;
      continue;
    }
    const name = nameMatch[0].toLowerCase();
    cursor += nameMatch[0].length;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
    let value = '';
    if (text[cursor] === '=') {
      cursor += 1;
      while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
      const quote = text[cursor];
      if (quote === '"' || quote === "'") {
        cursor += 1;
        const start = cursor;
        while (cursor < text.length &&
          !(text[cursor] === quote && isAttributeQuoteCloser(text, cursor))) {
          cursor += 1;
        }
        value = text.slice(start, cursor);
        if (cursor < text.length) cursor += 1;
      } else {
        const start = cursor;
        while (cursor < text.length && !/\s/.test(text[cursor]) && text[cursor] !== '/') cursor += 1;
        value = text.slice(start, cursor);
      }
    }
    if (!Object.prototype.hasOwnProperty.call(attributes, name)) attributes[name] = value;
  }
  return attributes;
}

function collectWxmlRefs(content) {
  const refs = [];
  for (const tag of scanWxmlTags(content)) {
    if (tag.closing || !['import', 'include', 'wxs'].includes(tag.name)) continue;
    const attributes = parseWxmlAttributes(tag.attributes);
    if (attributes.src) refs.push({ tag: tag.name, src: attributes.src });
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
