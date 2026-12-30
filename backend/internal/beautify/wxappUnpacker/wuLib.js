const fs = require("fs");
const path = require("path");

class CntEvent {
    constructor() {
        this.cnt = 0;
        this.emptyEvent = [];
        this.encount = this.encount.bind(this);
        this.decount = this.decount.bind(this);
        this.add = this.add.bind(this);
    }

    encount(delta = 1) {
        this.cnt += delta;
    }

    decount() {
        if (this.cnt > 0) --this.cnt;
        if (this.cnt == 0) {
            // Detach the current batch before callbacks run. A callback may queue
            // fresh I/O and register another waiter; consuming that waiter in the
            // old batch would report completion before the new writes finish.
            const ready = this.emptyEvent;
            this.emptyEvent = [];
            for (let info of ready) info[0](...info[1]);
        }
    }

    add(cb, ...attach) {
        this.emptyEvent.push([cb, attach]);
    }

    check(cb, ...attach) {
        if (this.cnt == 0) cb(...attach);
        else this.add(cb, ...attach);
    }
}

class LimitedRunner {
    constructor(limit) {
        this.limit = limit;
        this.cnt = 0;
        this.funcs = [];
    }

    run(func) {
        if (this.cnt < this.limit) {
            this.cnt++;
            setTimeout(func, 0);
        } else {
            this.funcs.push(func);
        }
    }

    done() {
        if (this.cnt > 0) this.cnt--;
        if (this.funcs.length > 0) {
            this.cnt++;
            setTimeout(this.funcs.shift(), 0);
        }
    }

    runWithCb(func, ...args) {
        let cb = args.pop(), self = this;

        function agent(...args) {
            self.done();
            return cb.apply(this, args);
        }

        args.push(agent);
        this.run(() => func(...args));
    }
}

let ioEvent = new CntEvent;
const configuredIOLimit = Number.parseInt(process.env.WXAPKG_IO_CONCURRENCY || '16', 10);
let ioLimit = new LimitedRunner(Number.isSafeInteger(configuredIOLimit)
    ? Math.max(1, Math.min(configuredIOLimit, 64))
    : 16);

function mkdirs(dir, cb) {
    ioLimit.runWithCb(fs.mkdir.bind(fs), dir, {recursive: true, mode: 0o700}, err => {
        if (err) throw Error("Create directory error: " + err);
        ioLimit.runWithCb(fs.chmod.bind(fs), dir, 0o700, chmodErr => {
            if (chmodErr) throw Error("Secure directory error: " + chmodErr);
            cb();
        });
    });
}

function save(name, content) {
    ioEvent.encount();
    mkdirs(path.dirname(name), () => ioLimit.runWithCb(fs.writeFile.bind(fs), name, content, {mode: 0o600}, err => {
        if (err) throw Error("Save file error: " + err);
        ioLimit.runWithCb(fs.chmod.bind(fs), name, 0o600, chmodErr => {
            if (chmodErr) throw Error("Secure file error: " + chmodErr);
            ioEvent.decount();
        });
    }));
}

function get(name, cb, opt = {encoding: 'utf8'}) {
    ioEvent.encount();
    ioLimit.runWithCb(fs.readFile.bind(fs), name, opt, (err, data) => {
        if (err) throw Error("Read file error: " + err);
        else cb(data);
        ioEvent.decount();
    });
}

function del(name) {
    ioEvent.encount();
    ioLimit.runWithCb(fs.unlink.bind(fs), name, ioEvent.decount);
}

function changeExt(name, ext = "") {
    return name.slice(0, name.lastIndexOf(".")) + ext;
}

function scanDirByExt(dir, ext, cb) {
    let result = [], scanEvent = new CntEvent;

    function helper(dir) {
        scanEvent.encount();
        ioLimit.runWithCb(fs.readdir.bind(fs), dir, (err, files) => {
            if (err) throw Error("Scan dir error: " + err);
            for (let file of files) {
                scanEvent.encount();
                let name = path.resolve(dir, file);
                ioLimit.runWithCb(fs.lstat.bind(fs), name, (err, stats) => {
                    if (err) throw Error("Scan dir error: " + err);
                    if (stats.isSymbolicLink()) {
                        scanEvent.decount();
                        return;
                    }
                    if (stats.isDirectory()) helper(name);
                    else if (stats.isFile() && name.endsWith(ext)) result.push(name);
                    scanEvent.decount();
                });
            }
            scanEvent.decount();
        });
    }

    scanEvent.add(cb, result);
    helper(dir, ext, scanEvent);
}

function toDir(to, from) {//get relative path without posix/win32 problem
    if (from[0] == ".") from = from.slice(1);
    if (to[0] == ".") to = to.slice(1);
    from = from.replace(/\\/g, '/');
    to = to.replace(/\\/g, '/');
    let a = Math.min(to.length, from.length);
    for (let i = 1, m = Math.min(to.length, from.length); i <= m; i++) if (!to.startsWith(from.slice(0, i))) {
        a = i - 1;
        break;
    }
    let pub = from.slice(0, a);
    let len = pub.lastIndexOf("/") + 1;
    let k = from.slice(len);
    let ret = "";
    for (let i = 0; i < k.length; i++) if (k[i] == '/') ret += '../';
    return ret + to.slice(len);
}

function commonDir(pathA, pathB) {
    if (pathA[0] == ".") pathA = pathA.slice(1);
    if (pathB[0] == ".") pathB = pathB.slice(1);
    pathA = pathA.replace(/\\/g, '/');
    pathB = pathB.replace(/\\/g, '/');
    let a = Math.min(pathA.length, pathB.length);
    for (let i = 1, m = Math.min(pathA.length, pathB.length); i <= m; i++) if (!pathA.startsWith(pathB.slice(0, i))) {
        a = i - 1;
        break;
    }
    let pub = pathB.slice(0, a);
    let len = pub.lastIndexOf("/") + 1;
    return pathA.slice(0, len);
}

function commandExecute(cb, helper) {
    console.time("Total use");

    function endTime() {
        ioEvent.check(() => console.timeEnd("Total use"));
    }

    let orders = [];
    for (let order of process.argv) if (order.startsWith("-")) orders.push(order.slice(1));
    let iter = process.argv[Symbol.iterator](), nxt = iter.next(), called = false, faster = orders.includes("f"),
        fastCnt;
    if (faster) {
        fastCnt = new CntEvent;
        fastCnt.add(endTime);
    }

    function doNext() {
        let nxt = iter.next();
        while (!nxt.done && nxt.value.startsWith("-")) nxt = iter.next();
        if (nxt.done) {
            if (!called) console.log("Command Line Helper:\n\n" + helper);
            else if (!faster) endTime();
        } else {
            called = true;
            if (faster) fastCnt.encount(), cb(nxt.value, fastCnt.decount, orders), doNext();
            else cb(nxt.value, doNext, orders);
        }
    }

    while (!nxt.done && !nxt.value.endsWith(".js")) nxt = iter.next();
    doNext();
}

function addIO(cb, ...attach) {
    ioEvent.check(cb, ...attach);
}

function parseScriptAttributes(source) {
    const attrs = Object.create(null);
    let index = 0;
    while (index < source.length) {
        while (index < source.length && /\s/.test(source[index])) index += 1;
        if (index >= source.length) break;
        if (source[index] === '/') {
            index += 1;
            continue;
        }
        const nameStart = index;
        while (index < source.length && !/[\s=/>]/.test(source[index])) index += 1;
        const name = source.slice(nameStart, index).toLowerCase();
        if (!name) {
            index += 1;
            continue;
        }
        while (index < source.length && /\s/.test(source[index])) index += 1;
        let value = '';
        if (source[index] === '=') {
            index += 1;
            while (index < source.length && /\s/.test(source[index])) index += 1;
            if (source[index] === '"' || source[index] === "'") {
                const quote = source[index];
                index += 1;
                const valueStart = index;
                while (index < source.length && source[index] !== quote) index += 1;
                value = source.slice(valueStart, index);
                if (index < source.length) index += 1;
            } else {
                const valueStart = index;
                while (index < source.length && !/[\s>]/.test(source[index])) index += 1;
                value = source.slice(valueStart, index);
            }
        }
        if (!(name in attrs)) attrs[name] = value;
    }
    return attrs;
}

function isJavaScriptScriptType(type, language) {
    const normalizedType = typeof type === 'string' ? type.trim().toLowerCase() : '';
    if (normalizedType) {
        if (normalizedType === 'module') return true;
        return /^(?:(?:application|text)\/(?:x-)?(?:java|ecma)script|text\/(?:jscript|livescript))(?:[0-9.]*)?(?:\s*;.*)?$/.test(normalizedType);
    }
    const normalizedLanguage = typeof language === 'string' ? language.trim().toLowerCase() : '';
    if (normalizedLanguage) {
        return /^(?:javascript(?:[0-9.]*)?|ecmascript|jscript|livescript)$/.test(normalizedLanguage);
    }
    return true;
}

// Legacy page-frame.html files are HTML documents that embed the renderer
// compiler output in inline <script> blocks. Return non-empty JavaScript
// script bodies so callers parse code instead of markup, JSON, or templates.
// The scanner is linear and respects quoted attribute values containing `>`.
function extractInlineScripts(code) {
    const scripts = [];
    const tagAt = (index, length, expected) => code.slice(index, index + length).toLowerCase() === expected;
    const rawTextTags = ['style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext'];
    const findTagEnd = open => {
        let cursor = open + 1;
        if (code[cursor] === '/') cursor += 1;
        while (cursor < code.length && !/[\s/>]/.test(code[cursor])) cursor += 1;
        while (cursor < code.length) {
            while (cursor < code.length && /\s/.test(code[cursor])) cursor += 1;
            if (cursor >= code.length) return -1;
            const ch = code[cursor];
            if (ch === '>') return cursor;
            if (ch === '/') {
                cursor += 1;
                continue;
            }
            while (cursor < code.length && !/[\s=/>]/.test(code[cursor])) cursor += 1;
            while (cursor < code.length && /\s/.test(code[cursor])) cursor += 1;
            if (code[cursor] !== '=') continue;
            cursor += 1;
            while (cursor < code.length && /\s/.test(code[cursor])) cursor += 1;
            if (cursor >= code.length) return -1;
            const quote = code[cursor];
            if (quote === '"' || quote === "'") {
                cursor += 1;
                while (cursor < code.length && code[cursor] !== quote) cursor += 1;
                if (cursor >= code.length) return -1;
                cursor += 1;
            } else {
                while (cursor < code.length && !/[\s>]/.test(code[cursor])) cursor += 1;
            }
        }
        return -1;
    };
    const findRawTextEnd = (start, name) => {
        let probe = code.indexOf('<', start);
        while (probe !== -1) {
            if (tagAt(probe + 1, name.length + 1, '/' + name)) {
                const boundary = code[probe + 2 + name.length];
                if (!boundary || /[\s/>]/.test(boundary)) {
                    const end = findTagEnd(probe);
                    if (end >= 0) return end + 1;
                    // No `>` exists after this candidate, so no later candidate
                    // can close either; avoid rescanning the remainder.
                    return -1;
                }
            }
            probe = code.indexOf('<', probe + 1);
        }
        return -1;
    };
    const findTemplateEnd = start => {
        let depth = 1;
        let probe = start;
        while (probe < code.length) {
            const open = code.indexOf('<', probe);
            if (open === -1) return -1;
            if (code.startsWith('<!--', open)) {
                const after = open + 4;
                if (code.startsWith('>', after)) {
                    probe = after + 1;
                    continue;
                }
                if (code.startsWith('->', after)) {
                    probe = after + 2;
                    continue;
                }
                const close = code.indexOf('-->', after);
                if (close === -1) return -1;
                probe = close + 3;
                continue;
            }
            if (tagAt(open + 1, 9, '/template')) {
                const boundary = code[open + 10];
                if (!boundary || /[\s/>]/.test(boundary)) {
                    const end = findTagEnd(open);
                    if (end === -1) return -1;
                    depth -= 1;
                    if (depth === 0) return end + 1;
                    probe = end + 1;
                    continue;
                }
            }
            if (tagAt(open + 1, 8, 'template')) {
                const boundary = code[open + 9];
                if (!boundary || /[\s/>]/.test(boundary)) {
                    const end = findTagEnd(open);
                    if (end === -1) return -1;
                    depth += 1;
                    probe = end + 1;
                    continue;
                }
            }
            const next = code[open + 1];
            if (next && /[A-Za-z]/.test(next)) {
                let nameEnd = open + 1;
                while (nameEnd < code.length && /[A-Za-z0-9-]/.test(code[nameEnd])) nameEnd += 1;
                const name = code.slice(open + 1, nameEnd).toLowerCase();
                const end = findTagEnd(open);
                if (end === -1) return -1;
                if (rawTextTags.includes(name) || name === 'script') {
                    if (name === 'plaintext') return -1;
                    const rawEnd = findRawTextEnd(end + 1, name);
                    if (rawEnd === -1) return -1;
                    probe = rawEnd;
                    continue;
                }
                probe = end + 1;
                continue;
            }
            if (next === '!' || next === '?' || next === '/') {
                const end = findTagEnd(open);
                if (end === -1) return -1;
                probe = end + 1;
                continue;
            }
            probe = open + 1;
        }
        return -1;
    };
    let position = 0;
    while (position < code.length) {
        const open = code.indexOf('<', position);
        if (open === -1) break;
        if (code.startsWith('<!--', open)) {
            const after = open + 4;
            if (code.startsWith('>', after) || code.startsWith('->', after)) {
                position = (code.startsWith('->', after) ? after + 2 : after + 1);
                continue;
            }
            const close = code.indexOf('-->', after);
            if (close === -1) break;
            position = close + 3;
            continue;
        }
        const next = code[open + 1];
        if (next === '!' || next === '?' || next === '/') {
            const end = findTagEnd(open);
            if (end === -1) break;
            position = end + 1;
            continue;
        }
        if (tagAt(open + 1, 6, 'script')) {
            const boundary = code[open + 7];
            if (boundary && !/[\s/>]/.test(boundary)) {
                position = open + 1;
                continue;
            }
            const cursor = findTagEnd(open);
            if (cursor === -1) break;
            const attributes = parseScriptAttributes(code.slice(open + 7, cursor));
            const inlineExecutable = attributes.src === undefined &&
                isJavaScriptScriptType(attributes.type, attributes.language);
            const contentStart = cursor + 1;
            let closeStart = -1;
            let closeEnd = -1;
            let probe = code.indexOf('<', contentStart);
            while (probe !== -1) {
                if (tagAt(probe, 8, '</script')) {
                    let end = probe + 8;
                    const closeBoundary = code[end];
                    if (!closeBoundary || /[\s/>]/.test(closeBoundary)) {
                        const end = findTagEnd(probe);
                        if (end !== -1) {
                            closeStart = probe;
                            closeEnd = end;
                            break;
                        }
                        // No `>` exists anywhere after this candidate, so no later
                        // closing tag can complete either. Stop instead of
                        // rescanning the remaining input for every `<` candidate.
                        break;
                    }
                }
                probe = code.indexOf('<', probe + 1);
            }
            if (closeStart === -1) break;
            const body = code.slice(contentStart, closeStart);
            if (body.trim() && inlineExecutable) scripts.push(body);
            position = closeEnd + 1;
            continue;
        }
        if (next && /[A-Za-z]/.test(next)) {
            let nameEnd = open + 1;
            while (nameEnd < code.length && /[A-Za-z0-9-]/.test(code[nameEnd])) nameEnd += 1;
            const tagName = code.slice(open + 1, nameEnd).toLowerCase();
            const end = findTagEnd(open);
            if (end === -1) break;
            if (tagName === 'template') {
                const templateEnd = findTemplateEnd(end + 1);
                if (templateEnd === -1) break;
                position = templateEnd;
            } else if (tagName === 'plaintext') {
                break;
            } else if (rawTextTags.includes(tagName)) {
                const rawEnd = findRawTextEnd(end + 1, tagName);
                if (rawEnd === -1) break;
                position = rawEnd;
            } else {
                position = end + 1;
            }
            continue;
        }
        position = open + 1;
    }
    return scripts;
}

module.exports = {
    mkdirs: mkdirs, get: get, save: save, toDir: toDir, del: del, addIO: addIO,
    changeExt: changeExt, CntEvent: CntEvent, scanDirByExt: scanDirByExt, commonDir: commonDir,
    extractInlineScripts: extractInlineScripts,
    commandExecute: commandExecute
};
