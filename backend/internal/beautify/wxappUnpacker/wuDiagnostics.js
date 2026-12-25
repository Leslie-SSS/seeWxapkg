const fs = require('fs');
const path = require('path');

const diagnostics = [];
const diagnosticKeys = new Set();
const scopeKey = Symbol('seewxDiagnosticScope');
let activeScope = null;

function partial(code, message, file, metadata) {
    const key = `${code}\0${file || ''}`;
    if (diagnosticKeys.has(key)) return;
    diagnosticKeys.add(key);
    const item = {
        code,
        level: 'warning',
        message,
        status: 'partial'
    };
    if (file) item.file = file;
    if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
        item.metadata = metadata;
    }
    diagnostics.push(item);
    if (activeScope) activeScope.items.push(item);
    console.error('SEEWX_RECOVERY_DIAGNOSTIC ' + JSON.stringify(item));
}

function beginScope() {
    const scope = {items: [], previous: activeScope};
    activeScope = scope;
    return scope;
}

function endScope(scope) {
    if (activeScope === scope) activeScope = scope ? scope.previous : null;
}

function attachScope(result, scope) {
    if (!result || typeof result !== 'object' || !scope) return result;
    Object.defineProperty(result, scopeKey, {value: scope, enumerable: false, configurable: true});
    return result;
}

function scopeOf(result) {
    return result && typeof result === 'object' ? result[scopeKey] : undefined;
}

function rollbackScope(scope) {
    if (!scope || !Array.isArray(scope.items) || scope.items.length === 0) return;
    const remove = new Set(scope.items);
    scope.items = [];
    for (let index = diagnostics.length - 1; index >= 0; index -= 1) {
        const item = diagnostics[index];
        if (!remove.has(item)) continue;
        diagnostics.splice(index, 1);
        diagnosticKeys.delete(`${item.code}\0${item.file || ''}`);
    }
}

function snapshot() {
    return {
        diagnostics: [...diagnostics],
        status: diagnostics.length > 0 ? 'partial' : 'completed'
    };
}

function writeReport(outputDir) {
    const report = snapshot();
    const destination = path.resolve(outputDir, '.seewx-recovery-status');
    fs.writeFileSync(destination, JSON.stringify(report, null, 2), {encoding: 'utf8', mode: 0o600});
    return destination;
}

module.exports = {
    partial,
    beginScope,
    endScope,
    attachScope,
    scopeOf,
    rollbackScope,
    snapshot,
    writeReport
};
