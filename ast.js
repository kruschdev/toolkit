/**
 * AST & Structural Code Symbol Chunker.
 * Extracts functions, classes, methods, routes, and dependency import edges
 * with line ranges and signatures across JavaScript, TypeScript, Python, Go, and Rust.
 * 
 * Zero external native dependencies for cross-node fleet portability.
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * Find matching closing brace for a block starting at startIdx in content.
 */
function findMatchingBrace(content, startIdx, lang = 'c') {
    if (!content || startIdx < 0 || startIdx >= content.length) return -1;
    let braceIdx = startIdx;
    if (content[braceIdx] !== '{') {
        braceIdx = content.indexOf('{', startIdx);
        if (braceIdx === -1) return -1;
    }
    let depth = 0;
    let inString = null;
    let inComment = false;
    const allowHashComment = (lang === 'sh' || lang === 'shell' || lang === 'bash');
    
    for (let i = braceIdx; i < content.length; i++) {
        const char = content[i];
        const next = content[i + 1];

        // Handle string literals
        if (inString) {
            if (char === '\\') {
                i++; // Skip escaped char
            } else if (char === inString) {
                inString = null;
            }
            continue;
        }

        // Handle comments
        if (inComment) {
            if (inComment === '//' && char === '\n') {
                inComment = false;
            } else if (inComment === '#' && char === '\n') {
                inComment = false;
            } else if (inComment === '/*' && char === '*' && next === '/') {
                inComment = false;
                i++;
            }
            continue;
        }

        if (char === '"' || char === "'" || char === '`') {
            inString = char;
            continue;
        }

        if (char === '/' && next === '/') {
            inComment = '//';
            i++;
            continue;
        }
        if (char === '/' && next === '*') {
            inComment = '/*';
            i++;
            continue;
        }
        if (allowHashComment && char === '#') {
            inComment = '#';
            continue;
        }

        if (char === '{') {
            depth++;
        } else if (char === '}') {
            depth--;
            if (depth === 0) {
                return i;
            }
        }
    }
    return -1;
}

let lastIndexedText = null;
let lastIndexedOffsets = null;

/**
 * Calculate 1-indexed line number for a character index in text using cached binary search.
 */
function getLineNumber(text, index) {
    if (!text || index <= 0) return 1;
    if (text !== lastIndexedText) {
        lastIndexedText = text;
        const offsets = [0];
        for (let i = 0; i < text.length; i++) {
            if (text[i] === '\n') offsets.push(i + 1);
        }
        lastIndexedOffsets = offsets;
    }

    const offsets = lastIndexedOffsets;
    let low = 0;
    let high = offsets.length - 1;
    while (low <= high) {
        const mid = (low + high) >> 1;
        if (offsets[mid] <= index) {
            low = mid + 1;
        } else {
            high = mid - 1;
        }
    }
    return high + 1;
}

/**
 * Extract JavaScript and TypeScript symbols and imports.
 */
function parseJavaScriptOrTypeScript(content, filePath) {
    const symbols = [];
    const imports = [];
    const lines = content.split('\n');

    // 1. Extract Imports
    // ES Module imports: import ... from '...' (supports type imports)
    const esImportRegex = /import\s+(?:type\s+)?(?:(?:\*\s+as\s+(\w+)|(\w+)|(?:\{([^}]+)\}))\s+from\s+)?['"]([^'"]+)['"]/g;
    let match;
    while ((match = esImportRegex.exec(content)) !== null) {
        const targetPath = match[4];
        const importedSymbols = [];
        if (match[1]) importedSymbols.push(match[1]); // import * as foo
        if (match[2] && match[2] !== 'type') importedSymbols.push(match[2]); // import defaultFoo
        if (match[3]) {
            match[3].split(',').forEach(s => {
                const cleaned = s.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim();
                if (cleaned) importedSymbols.push(cleaned);
            });
        }
        imports.push({
            sourcePath: filePath,
            targetPath: targetPath,
            module: targetPath,
            relation: 'imports',
            symbols: importedSymbols
        });
    }

    // Dynamic imports: import('...')
    const dynamicImportRegex = /(?:await\s+)?import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((match = dynamicImportRegex.exec(content)) !== null) {
        const targetPath = match[1];
        if (!imports.some(i => i.targetPath === targetPath)) {
            imports.push({
                sourcePath: filePath,
                targetPath,
                module: targetPath,
                relation: 'imports',
                symbols: []
            });
        }
    }

    // CommonJS requires: const ... = require('...')
    const cjsRequireRegex = /(?:const|let|var)\s+(?:(\w+)|\{([^}]+)\})\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((match = cjsRequireRegex.exec(content)) !== null) {
        const targetPath = match[3];
        const importedSymbols = [];
        if (match[1]) importedSymbols.push(match[1]);
        if (match[2]) {
            match[2].split(',').forEach(s => {
                const cleaned = s.trim().split(':')[0].trim();
                if (cleaned) importedSymbols.push(cleaned);
            });
        }
        imports.push({
            sourcePath: filePath,
            targetPath: targetPath,
            module: targetPath,
            relation: 'requires',
            symbols: importedSymbols
        });
    }

    // 2. Extract Functions and Classes
    // Functions: function foo(...), async function foo(...), export function foo(...)
    const functionRegex = /(?:export\s+)?(?:default\s+)?(?:async\s+)?function(?:\s*\*|\s+)?([a-zA-Z0-9_$]+)?\s*\(([^)]*)\)\s*\{/g;
    while ((match = functionRegex.exec(content)) !== null) {
        const name = match[1] || 'anonymous';
        const startIdx = match.index;
        const braceIdx = content.indexOf('{', startIdx);
        const endIdx = findMatchingBrace(content, braceIdx);
        const startLine = getLineNumber(content, startIdx);
        const endLine = endIdx !== -1 ? getLineNumber(content, endIdx) : Math.min(startLine + 20, lines.length);
        const fullSignature = match[0].replace(/\s*\{$/, '').trim();
        const symbolContent = endIdx !== -1 ? content.slice(startIdx, endIdx + 1) : lines.slice(startLine - 1, endLine).join('\n');

        symbols.push({
            name,
            type: 'function',
            symbol_type: 'function',
            startLine,
            line_start: startLine,
            endLine,
            line_end: endLine,
            signature: fullSignature,
            content: symbolContent.slice(0, 3000)
        });
    }

    // Arrow functions / expressions assigned to const/let: const foo = async (...) => { ... }
    const arrowRegex = /(?:export\s+)?(?:const|let|var)\s+([a-zA-Z0-9_$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[a-zA-Z0-9_$]+)\s*=>\s*\{/g;
    while ((match = arrowRegex.exec(content)) !== null) {
        const name = match[1];
        const startIdx = match.index;
        const braceIdx = content.indexOf('{', startIdx);
        const endIdx = findMatchingBrace(content, braceIdx);
        const startLine = getLineNumber(content, startIdx);
        const endLine = endIdx !== -1 ? getLineNumber(content, endIdx) : Math.min(startLine + 20, lines.length);
        const fullSignature = match[0].replace(/\s*\{$/, '').trim();
        const symbolContent = endIdx !== -1 ? content.slice(startIdx, endIdx + 1) : lines.slice(startLine - 1, endLine).join('\n');

        symbols.push({
            name,
            type: 'function',
            symbol_type: 'function',
            startLine,
            line_start: startLine,
            endLine,
            line_end: endLine,
            signature: fullSignature,
            content: symbolContent.slice(0, 3000)
        });
    }

    // Classes: class Foo extends Bar { ... }
    const classRegex = /(?:export\s+)?(?:default\s+)?class\s+([a-zA-Z0-9_$]+)(?:\s+extends\s+[a-zA-Z0-9_$]+)?\s*\{/g;
    while ((match = classRegex.exec(content)) !== null) {
        const className = match[1];
        const startIdx = match.index;
        const braceIdx = content.indexOf('{', startIdx);
        const endIdx = findMatchingBrace(content, braceIdx);
        const startLine = getLineNumber(content, startIdx);
        const endLine = endIdx !== -1 ? getLineNumber(content, endIdx) : Math.min(startLine + 50, lines.length);
        const fullSignature = match[0].replace(/\s*\{$/, '').trim();
        const symbolContent = endIdx !== -1 ? content.slice(startIdx, endIdx + 1) : lines.slice(startLine - 1, endLine).join('\n');

        symbols.push({
            name: className,
            type: 'class',
            symbol_type: 'class',
            startLine,
            line_start: startLine,
            endLine,
            line_end: endLine,
            signature: fullSignature,
            content: symbolContent.slice(0, 4000)
        });

        // Parse Methods inside class
        if (endIdx !== -1) {
            const classBody = content.slice(braceIdx + 1, endIdx);
            const methodRegex = /(?:static\s+)?(?:async\s+)?([a-zA-Z0-9_$]+)\s*\(([^)]*)\)\s*\{/g;
            let mMatch;
            while ((mMatch = methodRegex.exec(classBody)) !== null) {
                const methodName = mMatch[1];
                if (['if', 'for', 'while', 'switch', 'catch'].includes(methodName)) continue;
                const mStartIdx = braceIdx + 1 + mMatch.index;
                const mBraceIdx = content.indexOf('{', mStartIdx);
                const mEndIdx = findMatchingBrace(content, mBraceIdx);
                const mStartLine = getLineNumber(content, mStartIdx);
                const mEndLine = mEndIdx !== -1 ? getLineNumber(content, mEndIdx) : Math.min(mStartLine + 15, lines.length);
                const mSignature = `${className}.${methodName}(${mMatch[2]})`;
                const mContent = mEndIdx !== -1 ? content.slice(mStartIdx, mEndIdx + 1) : lines.slice(mStartLine - 1, mEndLine).join('\n');

                symbols.push({
                    name: `${className}.${methodName}`,
                    methodName,
                    type: 'method',
                    symbol_type: 'method',
                    startLine: mStartLine,
                    line_start: mStartLine,
                    endLine: mEndLine,
                    line_end: mEndLine,
                    signature: mSignature,
                    content: mContent.slice(0, 3000)
                });
            }
        }
    }

    // Express / API routes: app.get('/path', ...), router.post('/path', ...)
    const routeRegex = /(?:app|router|server)\.(get|post|put|delete|patch|options)\s*\(\s*['"`]([^'"`]+)['"`]/g;
    while ((match = routeRegex.exec(content)) !== null) {
        const httpMethod = match[1].toUpperCase();
        const routePath = match[2];
        const startIdx = match.index;
        const startLine = getLineNumber(content, startIdx);
        const endLine = Math.min(startLine + 25, lines.length);
        const signature = `${httpMethod} ${routePath}`;

        symbols.push({
            name: `${httpMethod} ${routePath}`,
            type: 'route',
            symbol_type: 'route',
            startLine,
            line_start: startLine,
            endLine,
            line_end: endLine,
            signature,
            content: lines.slice(startLine - 1, endLine).join('\n').slice(0, 2000)
        });
    }

    // TypeScript interfaces: interface Foo { ... }
    const interfaceRegex = /(?:export\s+)?interface\s+([a-zA-Z0-9_$]+)(?:<[^>]+>)?(?:\s+extends\s+[^{]+)?\s*\{/g;
    while ((match = interfaceRegex.exec(content)) !== null) {
        const name = match[1];
        const startIdx = match.index;
        const braceIdx = content.indexOf('{', startIdx);
        const endIdx = findMatchingBrace(content, braceIdx);
        const startLine = getLineNumber(content, startIdx);
        const endLine = endIdx !== -1 ? getLineNumber(content, endIdx) : Math.min(startLine + 30, lines.length);
        const fullSignature = match[0].replace(/\s*\{$/, '').trim();
        const symbolContent = endIdx !== -1 ? content.slice(startIdx, endIdx + 1) : lines.slice(startLine - 1, endLine).join('\n');

        symbols.push({
            name,
            type: 'type',
            symbol_type: 'type',
            startLine,
            line_start: startLine,
            endLine,
            line_end: endLine,
            signature: fullSignature,
            content: symbolContent.slice(0, 3000)
        });
    }

    // TypeScript type aliases: type Foo = ...
    const typeAliasRegex = /(?:export\s+)?type\s+([a-zA-Z0-9_$]+)(?:<[^>]+>)?\s*=/g;
    while ((match = typeAliasRegex.exec(content)) !== null) {
        const name = match[1];
        const startIdx = match.index;
        const startLine = getLineNumber(content, startIdx);
        const endIdx = content.indexOf(';', startIdx);
        let endLine = startLine;
        if (endIdx !== -1 && endIdx - startIdx < 500) {
            endLine = getLineNumber(content, endIdx);
        } else {
            endLine = Math.min(startLine + 10, lines.length);
        }
        const fullSignature = match[0].trim();
        const symbolContent = lines.slice(startLine - 1, endLine).join('\n');

        symbols.push({
            name,
            type: 'type',
            symbol_type: 'type',
            startLine,
            line_start: startLine,
            endLine,
            line_end: endLine,
            signature: fullSignature,
            content: symbolContent.slice(0, 2000)
        });
    }

    // Enums: enum Foo { ... }, export enum Foo { ... }
    const enumRegex = /(?:export\s+)?(?:const\s+)?enum\s+([a-zA-Z0-9_$]+)\s*\{/g;
    while ((match = enumRegex.exec(content)) !== null) {
        const name = match[1];
        const startIdx = match.index;
        const braceIdx = content.indexOf('{', startIdx);
        const endIdx = findMatchingBrace(content, braceIdx);
        const startLine = getLineNumber(content, startIdx);
        const endLine = endIdx !== -1 ? getLineNumber(content, endIdx) : Math.min(startLine + 20, lines.length);
        const fullSignature = match[0].replace(/\s*\{$/, '').trim();
        const symbolContent = endIdx !== -1 ? content.slice(startIdx, endIdx + 1) : lines.slice(startLine - 1, endLine).join('\n');

        symbols.push({
            name,
            type: 'type',
            symbol_type: 'type',
            startLine,
            line_start: startLine,
            endLine,
            line_end: endLine,
            signature: fullSignature,
            content: symbolContent.slice(0, 2000)
        });
    }

    return { symbols, imports };
}

/**
 * Extract Python symbols and imports.
 */
function parsePython(content, filePath) {
    const symbols = [];
    const imports = [];
    const lines = content.split('\n');

    // 1. Python imports: import foo, from foo import bar (supports multiline parenthesized imports)
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || line.startsWith('#')) continue;

        if (line.startsWith('import ')) {
            const modules = line.slice(7).split(',').map(m => m.trim().split(/\s+as\s+/)[0].trim());
            for (const mod of modules) {
                if (mod) {
                    imports.push({
                        sourcePath: filePath,
                        targetPath: mod,
                        module: mod,
                        relation: 'imports',
                        symbols: [mod]
                    });
                }
            }
        } else if (line.startsWith('from ')) {
            let fullImportLine = line;
            if (fullImportLine.includes('(') && !fullImportLine.includes(')')) {
                while (i + 1 < lines.length) {
                    i++;
                    const nextLine = lines[i].trim();
                    fullImportLine += ' ' + nextLine;
                    if (nextLine.includes(')')) break;
                }
            } else if (fullImportLine.endsWith('\\')) {
                while (i + 1 < lines.length) {
                    i++;
                    fullImportLine = fullImportLine.slice(0, -1).trim() + ' ' + lines[i].trim();
                    if (!lines[i].trim().endsWith('\\')) break;
                }
            }

            const fromMatch = fullImportLine.match(/^from\s+([a-zA-Z0-9_.]+)\s+import\s*(?:\(([\s\S]*?)\)|(.+))$/);
            if (fromMatch) {
                const targetPath = fromMatch[1];
                const rawSymbols = fromMatch[2] !== undefined ? fromMatch[2] : fromMatch[3];
                const cleanedSymbols = rawSymbols
                    .split('\n')
                    .map(l => l.replace(/#.*$/, ''))
                    .join(' ');
                const imported = cleanedSymbols
                    .split(',')
                    .map(s => s.trim().split(/\s+as\s+/)[0].trim())
                    .filter(s => s && s !== '(' && s !== ')');
                if (imported.length > 0) {
                    imports.push({
                        sourcePath: filePath,
                        targetPath,
                        module: targetPath,
                        relation: 'imports',
                        symbols: imported
                    });
                }
            }
        }
    }

    // 2. Python functions, classes, methods, and route decorators (FastAPI/Flask)
    let currentClass = null;
    let currentClassIndent = -1;
    let pendingDecorators = [];

    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        const trimmed = rawLine.trim();
        const indent = rawLine.search(/\S/);

        // Blank lines or comments don't reset pending decorators
        if (!trimmed || trimmed.startsWith('#')) continue;

        // Reset class context if indentation decreases
        if (currentClass && indent !== -1 && indent <= currentClassIndent) {
            currentClass = null;
            currentClassIndent = -1;
        }

        // Check for Route Decorators: @app.get(...), @router.post(...), @bp.route(...)
        const routeDecMatch = trimmed.match(/^@(?:[a-zA-Z0-9_]+)\.(get|post|put|delete|patch|options|route)\s*\(\s*['"]([^'"]+)['"](.*)?/i);
        if (routeDecMatch) {
            const decMethod = routeDecMatch[1].toLowerCase();
            const routePath = routeDecMatch[2];
            const extraArgs = routeDecMatch[3] || '';
            let httpMethods = [decMethod.toUpperCase()];

            if (decMethod === 'route') {
                const methodArgMatch = extraArgs.match(/methods\s*=\s*\[([^\]]+)\]/i);
                if (methodArgMatch) {
                    httpMethods = methodArgMatch[1]
                        .split(',')
                        .map(m => m.replace(/['"\s]/g, '').toUpperCase())
                        .filter(Boolean);
                } else {
                    httpMethods = ['GET'];
                }
            }

            pendingDecorators.push({
                httpMethods,
                routePath,
                startLine: i + 1,
                rawDecorator: trimmed
            });
            continue;
        }

        // Non-route decorators (e.g. @classmethod, @staticmethod, @limiter)
        if (trimmed.startsWith('@')) {
            continue;
        }

        // Class definition (single or multiline signature)
        const classStartMatch = trimmed.match(/^class\s+([a-zA-Z0-9_]+)/);
        if (classStartMatch && (trimmed.startsWith('class ') || trimmed.includes(':'))) {
            let sigLineEnd = i;
            let fullSignature = trimmed;
            if (!trimmed.endsWith(':')) {
                for (let k = i + 1; k < lines.length; k++) {
                    fullSignature += ' ' + lines[k].trim();
                    if (lines[k].trim().endsWith(':')) {
                        sigLineEnd = k;
                        break;
                    }
                }
            }
            pendingDecorators = [];
            const className = classStartMatch[1];
            currentClass = className;
            currentClassIndent = indent;
            const startLine = i + 1;

            let endLine = sigLineEnd + 1;
            for (let j = sigLineEnd + 1; j < lines.length; j++) {
                const nextRaw = lines[j];
                const nextIndent = nextRaw.search(/\S/);
                if (nextIndent !== -1 && nextIndent <= indent) {
                    break;
                }
                endLine = j + 1;
            }

            symbols.push({
                name: className,
                type: 'class',
                symbol_type: 'class',
                startLine,
                line_start: startLine,
                endLine,
                line_end: endLine,
                signature: fullSignature,
                content: lines.slice(startLine - 1, endLine).join('\n').slice(0, 4000)
            });
            i = sigLineEnd;
            continue;
        }

        // Function or method definition (single or multiline signature)
        const defStartMatch = trimmed.match(/^(?:async\s+)?def\s+([a-zA-Z0-9_]+)\s*\(/);
        if (defStartMatch) {
            const funcName = defStartMatch[1];
            let sigLineEnd = i;
            let fullSignature = trimmed;
            if (!trimmed.endsWith(':')) {
                for (let k = i + 1; k < lines.length; k++) {
                    fullSignature += ' ' + lines[k].trim();
                    if (lines[k].trim().endsWith(':')) {
                        sigLineEnd = k;
                        break;
                    }
                }
            }

            const isMethod = currentClass !== null && indent > currentClassIndent;
            const fullName = isMethod ? `${currentClass}.${funcName}` : funcName;
            const type = isMethod ? 'method' : 'function';
            const startLine = i + 1;

            let endLine = sigLineEnd + 1;
            for (let j = sigLineEnd + 1; j < lines.length; j++) {
                const nextRaw = lines[j];
                const nextIndent = nextRaw.search(/\S/);
                if (nextIndent !== -1 && nextIndent <= indent) {
                    break;
                }
                endLine = j + 1;
            }

            // If there were pending route decorators, create route symbols
            if (pendingDecorators.length > 0) {
                for (const dec of pendingDecorators) {
                    for (const httpMethod of dec.httpMethods) {
                        symbols.push({
                            name: `${httpMethod} ${dec.routePath}`,
                            type: 'route',
                            symbol_type: 'route',
                            startLine: dec.startLine,
                            line_start: dec.startLine,
                            endLine,
                            line_end: endLine,
                            signature: `${dec.rawDecorator} def ${funcName}`,
                            content: lines.slice(dec.startLine - 1, endLine).join('\n').slice(0, 3000)
                        });
                    }
                }
                pendingDecorators = [];
            }

            symbols.push({
                name: fullName,
                type,
                symbol_type: type,
                startLine,
                line_start: startLine,
                endLine,
                line_end: endLine,
                signature: fullSignature,
                content: lines.slice(startLine - 1, endLine).join('\n').slice(0, 3000)
            });

            i = sigLineEnd;
            continue;
        }

        // If not a decorator, class, or def, clear pending decorators
        pendingDecorators = [];
    }

    return { symbols, imports };
}

/**
 * Extract Go symbols and imports.
 */
function parseGo(content, filePath) {
    const symbols = [];
    const imports = [];
    const lines = content.split('\n');

    // 1. Go imports
    // Single: import "fmt" or import p "path"
    const singleImportRegex = /(?:^|\n)[ \t]*import\s+(?:([a-zA-Z0-9_]+)\s+)?["']([^"']+)["']/g;
    let match;
    while ((match = singleImportRegex.exec(content)) !== null) {
        const targetPath = match[2];
        const alias = match[1] || targetPath.split('/').pop();
        imports.push({
            sourcePath: filePath,
            targetPath,
            module: targetPath,
            relation: 'imports',
            symbols: [alias]
        });
    }

    // Multiline: import ( ... )
    const multiImportRegex = /(?:^|\n)[ \t]*import\s*\(([\s\S]*?)\)/g;
    while ((match = multiImportRegex.exec(content)) !== null) {
        const block = match[1];
        const lineRegex = /(?:([a-zA-Z0-9_.]+)\s+)?["']([^"']+)["']/g;
        let lMatch;
        while ((lMatch = lineRegex.exec(block)) !== null) {
            const targetPath = lMatch[2];
            const alias = (lMatch[1] && lMatch[1] !== '_') ? lMatch[1] : targetPath.split('/').pop();
            imports.push({
                sourcePath: filePath,
                targetPath,
                module: targetPath,
                relation: 'imports',
                symbols: [alias]
            });
        }
    }

    // 2. Go Functions and Methods: func Foo(...) or func (r *Receiver) Foo(...)
    const funcRegex = /(?:^|\n)[ \t]*func\s+(?:\(([^)]+)\)\s+)?([a-zA-Z0-9_]+)\s*\([^;{}]*?\)[^{;]*\{/g;
    while ((match = funcRegex.exec(content)) !== null) {
        const receiver = match[1];
        const funcName = match[2];
        const startIdx = match.index + (match[0].startsWith('\n') ? 1 : 0);
        const braceIdx = content.indexOf('{', startIdx);
        const endIdx = findMatchingBrace(content, braceIdx, 'c');
        const startLine = getLineNumber(content, startIdx);
        const endLine = endIdx !== -1 ? getLineNumber(content, endIdx) : Math.min(startLine + 30, lines.length);

        let name = funcName;
        let type = 'function';
        if (receiver) {
            type = 'method';
            const recvTypeMatch = receiver.trim().match(/(?:\*\s*)?([a-zA-Z0-9_]+)$/);
            if (recvTypeMatch) {
                name = `${recvTypeMatch[1]}.${funcName}`;
            }
        }

        const fullSignature = match[0].replace(/\{$/, '').trim();
        const symbolContent = endIdx !== -1 ? content.slice(startIdx, endIdx + 1) : lines.slice(startLine - 1, endLine).join('\n');

        symbols.push({
            name,
            type,
            symbol_type: type,
            startLine,
            line_start: startLine,
            endLine,
            line_end: endLine,
            signature: fullSignature,
            content: symbolContent.slice(0, 3000)
        });
    }

    // 3. Go Structs and Interfaces (Types)
    const typeRegex = /(?:^|\n)[ \t]*type\s+([a-zA-Z0-9_]+)\s+(?:struct|interface)\s*\{/g;
    while ((match = typeRegex.exec(content)) !== null) {
        const typeName = match[1];
        const startIdx = match.index + (match[0].startsWith('\n') ? 1 : 0);
        const braceIdx = content.indexOf('{', startIdx);
        const endIdx = findMatchingBrace(content, braceIdx, 'c');
        const startLine = getLineNumber(content, startIdx);
        const endLine = endIdx !== -1 ? getLineNumber(content, endIdx) : Math.min(startLine + 25, lines.length);
        const fullSignature = match[0].replace(/\{$/, '').trim();
        const symbolContent = endIdx !== -1 ? content.slice(startIdx, endIdx + 1) : lines.slice(startLine - 1, endLine).join('\n');

        symbols.push({
            name: typeName,
            type: 'type',
            symbol_type: 'type',
            startLine,
            line_start: startLine,
            endLine,
            line_end: endLine,
            signature: fullSignature,
            content: symbolContent.slice(0, 3000)
        });
    }

    return { symbols, imports };
}

/**
 * Extract Rust symbols and imports.
 */
function parseRust(content, filePath) {
    const symbols = [];
    const imports = [];
    const lines = content.split('\n');

    // 1. Rust imports: use foo::bar; or use foo::{bar, baz};
    const useRegex = /(?:^|\n)[ \t]*(?:pub\s+)?use\s+([^;]+);/g;
    let match;
    while ((match = useRegex.exec(content)) !== null) {
        const rawImport = match[1].trim();
        let targetPath = rawImport;
        const importedSymbols = [];
        const braceMatch = rawImport.match(/^(.+?)::\{([^}]+)\}$/);
        if (braceMatch) {
            targetPath = braceMatch[1];
            braceMatch[2].split(',').forEach(s => {
                const cleaned = s.trim();
                if (cleaned) importedSymbols.push(cleaned);
            });
        } else {
            const parts = rawImport.split('::');
            importedSymbols.push(parts[parts.length - 1]);
        }
        imports.push({
            sourcePath: filePath,
            targetPath,
            module: targetPath,
            relation: 'imports',
            symbols: importedSymbols
        });
    }

    // 2. Rust Functions: fn foo(...) { ... }
    const fnRegex = /(?:^|\n)[ \t]*(?:pub(?:\([^)]+\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern(?:\s+"[^"]+")?\s+)?fn\s+([a-zA-Z0-9_]+)\s*(?:<[^>]+>)?\s*\([^;{}]*?\)[^{;]*\{/g;
    while ((match = fnRegex.exec(content)) !== null) {
        const funcName = match[1];
        const startIdx = match.index + (match[0].startsWith('\n') ? 1 : 0);
        const braceIdx = content.indexOf('{', startIdx);
        const endIdx = findMatchingBrace(content, braceIdx, 'c');
        const startLine = getLineNumber(content, startIdx);
        const endLine = endIdx !== -1 ? getLineNumber(content, endIdx) : Math.min(startLine + 30, lines.length);
        const fullSignature = match[0].replace(/\{$/, '').trim();
        const symbolContent = endIdx !== -1 ? content.slice(startIdx, endIdx + 1) : lines.slice(startLine - 1, endLine).join('\n');

        symbols.push({
            name: funcName,
            type: 'function',
            symbol_type: 'function',
            startLine,
            line_start: startLine,
            endLine,
            line_end: endLine,
            signature: fullSignature,
            content: symbolContent.slice(0, 3000)
        });
    }

    // 3. Rust Structs, Enums, Traits (Types)
    const typeRegex = /(?:^|\n)[ \t]*(?:pub(?:\([^)]+\))?\s+)?(struct|enum|trait)\s+([a-zA-Z0-9_]+)(?:<[^>]+>)?(?:\s+where[^{]+)?\s*\{/g;
    while ((match = typeRegex.exec(content)) !== null) {
        const typeName = match[2];
        const startIdx = match.index + (match[0].startsWith('\n') ? 1 : 0);
        const braceIdx = content.indexOf('{', startIdx);
        const endIdx = findMatchingBrace(content, braceIdx, 'c');
        const startLine = getLineNumber(content, startIdx);
        const endLine = endIdx !== -1 ? getLineNumber(content, endIdx) : Math.min(startLine + 30, lines.length);
        const fullSignature = match[0].replace(/\{$/, '').trim();
        const symbolContent = endIdx !== -1 ? content.slice(startIdx, endIdx + 1) : lines.slice(startLine - 1, endLine).join('\n');

        symbols.push({
            name: typeName,
            type: 'type',
            symbol_type: 'type',
            startLine,
            line_start: startLine,
            endLine,
            line_end: endLine,
            signature: fullSignature,
            content: symbolContent.slice(0, 3000)
        });
    }

    return { symbols, imports };
}

/**
 * Extract Shell symbols (functions).
 */
function parseShell(content, filePath) {
    const symbols = [];
    const imports = [];
    const lines = content.split('\n');

    // Shell functions: function foo { or foo() { or function foo() {
    const fnRegex = /(?:^|\n)[ \t]*(?:function\s+)?([a-zA-Z0-9_-]+)\s*(?:\(\s*\))?\s*\{/g;
    let match;
    while ((match = fnRegex.exec(content)) !== null) {
        const funcName = match[1];
        if (['if', 'then', 'else', 'elif', 'fi', 'case', 'esac', 'for', 'while', 'until', 'do', 'done'].includes(funcName)) continue;
        const startIdx = match.index + (match[0].startsWith('\n') ? 1 : 0);
        const braceIdx = content.indexOf('{', startIdx);
        const endIdx = findMatchingBrace(content, braceIdx, 'sh');
        const startLine = getLineNumber(content, startIdx);
        const endLine = endIdx !== -1 ? getLineNumber(content, endIdx) : Math.min(startLine + 20, lines.length);
        const fullSignature = match[0].replace(/\{$/, '').trim();
        const symbolContent = endIdx !== -1 ? content.slice(startIdx, endIdx + 1) : lines.slice(startLine - 1, endLine).join('\n');

        symbols.push({
            name: funcName,
            type: 'function',
            symbol_type: 'function',
            startLine,
            line_start: startLine,
            endLine,
            line_end: endLine,
            signature: fullSignature,
            content: symbolContent.slice(0, 2000)
        });
    }

    return { symbols, imports };
}

/**
 * Fallback scanner for generic files.
 */
function parseGeneric(content, filePath, ext) {
    const symbols = [];
    const imports = [];
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        // Generic C-like function pattern
        const match = trimmed.match(/^(?:[a-zA-Z0-9_.*]+\s+)+([a-zA-Z0-9_]+)\s*\([^)]*\)\s*\{/);
        if (match) {
            symbols.push({
                name: match[1],
                type: 'function',
                symbol_type: 'function',
                startLine: i + 1,
                line_start: i + 1,
                endLine: Math.min(i + 30, lines.length),
                line_end: Math.min(i + 30, lines.length),
                signature: trimmed,
                content: lines.slice(i, Math.min(i + 30, lines.length)).join('\n')
            });
        }
    }

    return { symbols, imports };
}

/**
 * Main parser entry point.
 * @param {string} content - Raw source code.
 * @param {string} filePath - File path or relative filename.
 * @returns {{ symbols: Array, imports: Array }}
 */
export function extractSymbolsAndImports(content, filePath) {
    if (!content || typeof content !== 'string' || content.length < 10) {
        return { symbols: [], imports: [] };
    }

    // Protection against binary payloads or null-byte corrupted strings
    if (content.slice(0, 1024).includes('\0')) {
        return { symbols: [], imports: [] };
    }

    // Protection against massive files / minified bundles causing event loop starvation
    const MAX_PARSE_SIZE = 1_500_000; // 1.5MB
    const safeContent = content.length > MAX_PARSE_SIZE ? content.slice(0, MAX_PARSE_SIZE) : content;

    const ext = path.extname(filePath || '').toLowerCase();

    try {
        if (['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'].includes(ext)) {
            return parseJavaScriptOrTypeScript(safeContent, filePath);
        }
        if (['.py'].includes(ext)) {
            return parsePython(safeContent, filePath);
        }
        if (['.go'].includes(ext)) {
            return parseGo(safeContent, filePath);
        }
        if (['.rs'].includes(ext)) {
            return parseRust(safeContent, filePath);
        }
        if (['.sh', '.bash'].includes(ext)) {
            return parseShell(safeContent, filePath);
        }

        return parseGeneric(safeContent, filePath, ext);
    } catch (err) {
        console.warn(`[ast-chunker] Failed parsing symbols for ${filePath}: ${err.message}`);
        return { symbols: [], imports: [] };
    }
}

// ---------------------------------------------------------------------------
// Shrink-Only Import-Layer & Runtime Cycle Ratchet
// Harvested from permitzip/mutinybim (Apache-2.0) `import-layers.test.ts`
// ---------------------------------------------------------------------------

const REGEX_PREFIX_KEYWORDS = new Set([
    'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete',
    'await', 'yield', 'else', 'do', 'new', 'instanceof',
]);

/**
 * Scan JS/TS or Python source into a 1:1 offset-aligned masked buffer where:
 * - Comments are replaced with spaces (preserving newlines).
 * - String literal interiors (including Python triple-quoted docstrings and JS
 *   template static chunks) are blanked to spaces (preserving outer quotes & newlines),
 *   while JS template `${...}` expressions remain unmasked code.
 * - JS regex literal bodies `/.../` are blanked so embedded quotes or `//`/`/*`
 *   cannot corrupt lexer state.
 *
 * @param {string} source
 * @param {{ language?: 'js' | 'ts' | 'python' }} [options]
 * @returns {string}
 */
function maskSourcePreserveOffsets(source, { language = 'ts' } = {}) {
    const n = source.length;
    const out = new Array(n);

    if (language === 'python') {
        let i = 0;
        while (i < n) {
            const ch = source[i];
            if (ch === '#') {
                while (i < n && source[i] !== '\n') {
                    out[i] = ' ';
                    i += 1;
                }
                continue;
            }
            if (ch === '"' || ch === "'") {
                // Detect Python f-string prefix (`f`, `F`, `rf`, `fr`, etc.) for PEP 701 multiline `{...}` expressions
                let prefIdx = i - 1;
                while (prefIdx >= 0 && /[a-zA-Z]/.test(source[prefIdx])) prefIdx -= 1;
                const prefixStr = prefIdx < 0 || !/[\w$]/.test(source[prefIdx])
                    ? source.slice(prefIdx + 1, i).toLowerCase()
                    : '';
                const isFString = /^[rbu]*f[rbu]*$/.test(prefixStr);
                const triple = source[i + 1] === ch && source[i + 2] === ch;
                if (triple) {
                    out[i] = ch;
                    out[i + 1] = ch;
                    out[i + 2] = ch;
                    i += 3;
                    while (i < n) {
                        if (source[i] === '\\' && i + 1 < n) {
                            out[i] = ' ';
                            out[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
                            i += 2;
                            continue;
                        }
                        if (source[i] === ch && source[i + 1] === ch && source[i + 2] === ch) {
                            out[i] = ch;
                            out[i + 1] = ch;
                            out[i + 2] = ch;
                            i += 3;
                            break;
                        }
                        out[i] = source[i] === '\n' ? '\n' : ' ';
                        i += 1;
                    }
                    continue;
                }
                out[i] = ch;
                i += 1;
                let exprBraceDepth = 0;
                while (i < n) {
                    if (source[i] === '\\' && i + 1 < n) {
                        out[i] = ' ';
                        out[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
                        i += 2;
                        continue;
                    }
                    if (isFString) {
                        if (source[i] === '{' && source[i + 1] === '{') {
                            out[i] = ' ';
                            out[i + 1] = ' ';
                            i += 2;
                            continue;
                        }
                        if (source[i] === '}' && source[i + 1] === '}' && exprBraceDepth === 0) {
                            out[i] = ' ';
                            out[i + 1] = ' ';
                            i += 2;
                            continue;
                        }
                        if (source[i] === '{') {
                            exprBraceDepth += 1;
                            out[i] = ' ';
                            i += 1;
                            continue;
                        }
                        if (source[i] === '}' && exprBraceDepth > 0) {
                            exprBraceDepth -= 1;
                            out[i] = ' ';
                            i += 1;
                            continue;
                        }
                    }
                    if (source[i] === ch && exprBraceDepth === 0) {
                        out[i] = ch;
                        i += 1;
                        break;
                    }
                    if (source[i] === '\n') {
                        out[i] = '\n';
                        i += 1;
                        if (exprBraceDepth === 0) break;
                        continue;
                    }
                    out[i] = ' ';
                    i += 1;
                }
                continue;
            }
            out[i] = ch;
            i += 1;
        }
        return out.join('');
    }

    // JS/TS lexer with comments, strings, regex literals, and nested template `${...}` tracking
    let i = 0;
    let prevToken = 'expr'; // 'expr' => `/` begins regex; 'value' => `/` is division
    const templateBraceDepths = [];

    while (i < n) {
        const ch = source[i];
        const next = source[i + 1];

        // Line comment
        if (ch === '/' && next === '/') {
            out[i] = ' ';
            out[i + 1] = ' ';
            i += 2;
            while (i < n && source[i] !== '\n') {
                out[i] = ' ';
                i += 1;
            }
            continue;
        }

        // Block comment
        if (ch === '/' && next === '*') {
            out[i] = ' ';
            out[i + 1] = ' ';
            i += 2;
            while (i < n) {
                if (source[i] === '*' && source[i + 1] === '/') {
                    out[i] = ' ';
                    out[i + 1] = ' ';
                    i += 2;
                    break;
                }
                out[i] = source[i] === '\n' ? '\n' : ' ';
                i += 1;
            }
            continue;
        }

        // Single or double-quoted string (resets on unescaped newline)
        if (ch === '"' || ch === "'") {
            out[i] = ch;
            i += 1;
            while (i < n) {
                if (source[i] === '\\' && i + 1 < n) {
                    out[i] = ' ';
                    out[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
                    i += 2;
                    continue;
                }
                if (source[i] === ch) {
                    out[i] = ch;
                    i += 1;
                    break;
                }
                if (source[i] === '\n') {
                    out[i] = '\n';
                    i += 1;
                    break;
                }
                out[i] = ' ';
                i += 1;
            }
            prevToken = 'value';
            continue;
        }

        // Template literal start
        if (ch === '`') {
            out[i] = '`';
            i += 1;
            while (i < n) {
                if (source[i] === '\\' && i + 1 < n) {
                    out[i] = ' ';
                    out[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
                    i += 2;
                    continue;
                }
                if (source[i] === '`') {
                    out[i] = '`';
                    i += 1;
                    prevToken = 'value';
                    break;
                }
                if (source[i] === '$' && source[i + 1] === '{') {
                    out[i] = '$';
                    out[i + 1] = '{';
                    i += 2;
                    templateBraceDepths.push(0);
                    prevToken = 'expr';
                    break;
                }
                out[i] = source[i] === '\n' ? '\n' : ' ';
                i += 1;
            }
            continue;
        }

        // Closing brace of a template `${...}` expression resumes template chunk
        if (ch === '}' && templateBraceDepths.length > 0) {
            const top = templateBraceDepths[templateBraceDepths.length - 1];
            if (top === 0) {
                templateBraceDepths.pop();
                out[i] = '}';
                i += 1;
                while (i < n) {
                    if (source[i] === '\\' && i + 1 < n) {
                        out[i] = ' ';
                        out[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
                        i += 2;
                        continue;
                    }
                    if (source[i] === '`') {
                        out[i] = '`';
                        i += 1;
                        prevToken = 'value';
                        break;
                    }
                    if (source[i] === '$' && source[i + 1] === '{') {
                        out[i] = '$';
                        out[i + 1] = '{';
                        i += 2;
                        templateBraceDepths.push(0);
                        prevToken = 'expr';
                        break;
                    }
                    out[i] = source[i] === '\n' ? '\n' : ' ';
                    i += 1;
                }
                continue;
            }
            templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
            out[i] = '}';
            i += 1;
            prevToken = 'expr';
            continue;
        }

        if (ch === '{' && templateBraceDepths.length > 0) {
            templateBraceDepths[templateBraceDepths.length - 1] += 1;
            out[i] = '{';
            i += 1;
            prevToken = 'expr';
            continue;
        }

        // Regex literal when in expression position
        if (ch === '/' && prevToken === 'expr') {
            out[i] = '/';
            i += 1;
            let inCharClass = false;
            while (i < n) {
                const rc = source[i];
                if (rc === '\\' && i + 1 < n) {
                    out[i] = ' ';
                    out[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
                    i += 2;
                    continue;
                }
                if (rc === '\n') {
                    out[i] = '\n';
                    i += 1;
                    break;
                }
                if (rc === '[') {
                    inCharClass = true;
                    out[i] = ' ';
                    i += 1;
                    continue;
                }
                if (rc === ']' && inCharClass) {
                    inCharClass = false;
                    out[i] = ' ';
                    i += 1;
                    continue;
                }
                if (rc === '/' && !inCharClass) {
                    out[i] = '/';
                    i += 1;
                    while (i < n && /[a-z]/i.test(source[i])) {
                        out[i] = source[i];
                        i += 1;
                    }
                    break;
                }
                out[i] = ' ';
                i += 1;
            }
            prevToken = 'value';
            continue;
        }

        // Identifier / keyword
        if (/[A-Za-z_$]/.test(ch)) {
            const start = i;
            while (i < n && /[\w$]/.test(source[i])) {
                out[i] = source[i];
                i += 1;
            }
            const word = source.slice(start, i);
            prevToken = REGEX_PREFIX_KEYWORDS.has(word) ? 'expr' : 'value';
            continue;
        }

        // Number
        if (/[0-9]/.test(ch)) {
            while (i < n && /[0-9a-fA-FxXoObBn._]/.test(source[i])) {
                out[i] = source[i];
                i += 1;
            }
            prevToken = 'value';
            continue;
        }

        // Whitespace keeps previous token state
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            out[i] = ch;
            i += 1;
            continue;
        }

        // Punctuators
        out[i] = ch;
        i += 1;
        prevToken = ch === ')' || ch === ']' ? 'value' : 'expr';
    }

    return out.join('');
}

function buildNewlineOffsets(source) {
    const offsets = [0];
    for (let i = 0; i < source.length; i++) {
        if (source.charCodeAt(i) === 10) offsets.push(i + 1);
    }
    return offsets;
}

function offsetToLineBinary(newlineOffsets, offset) {
    if (offset <= 0 || newlineOffsets.length <= 1) return 1;
    let lo = 0;
    let hi = newlineOffsets.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (newlineOffsets[mid] <= offset) lo = mid + 1;
        else hi = mid - 1;
    }
    return Math.max(1, lo);
}

function isTypeOnlyImportClause(clause) {
    const trimmed = String(clause ?? '').replace(/\s+/g, ' ').trim();
    if (!trimmed) return false;
    if (/^type(?:\s+\*|\s+\{|\s+[A-Za-z_$])/.test(trimmed)) return true;
    const braces = trimmed.match(/^\{([\s\S]*)\}$/);
    if (!braces) return false;
    const inner = braces[1].trim();
    if (!inner) return false;
    const names = inner
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    return names.length > 0 && names.every((item) => /^type\s+(?!as\b)/.test(item));
}

/**
 * Extract runtime import/re-export specifiers from JS/TS (or Python) source code,
 * accurately skipping comments, string/docstring/regex bodies, and TypeScript
 * type-only imports (`import type`, `export type`, `import { type X }`,
 * `import type X = require(...)`) while retaining mixed imports, `export * from`,
 * and side-effect imports.
 *
 * @param {string} source
 * @param {{ language?: 'js' | 'ts' | 'python', includeRequire?: boolean }} [options={}]
 * @returns {Array<{ specifier: string, kind: 'import' | 'export' | 'side-effect' | 'require', isRelative: boolean, line: number }>}
 */
export function extractRuntimeImports(source, options = {}) {
    if (typeof source !== 'string' || source.length === 0) return [];
    const language = options?.language || 'ts';
    const newlineOffsets = buildNewlineOffsets(source);

    if (language === 'python') {
        const masked = maskSourcePreserveOffsets(source, { language: 'python' });
        const out = [];
        const seen = new Set();
        const addPy = (spec, kind, idx) => {
            const key = `${spec}:${kind}`;
            if (!spec || seen.has(key)) return;
            seen.add(key);
            out.push({
                specifier: spec,
                kind,
                isRelative: spec.startsWith('.'),
                line: offsetToLineBinary(newlineOffsets, idx),
            });
        };

        // Bare-dot relative imports: `from . import foo, bar as b` or parenthesized `from .. import (\n a,\n b\n)`
        const bareDotRe = /(?:^|;)[ \t]*from[ \t]+(\.+)[ \t]+import[ \t]+(?:\(([\s\S]*?)\)|([^\n;]+))/gm;
        for (const m of masked.matchAll(bareDotRe)) {
            const dots = m[1];
            const namesBody = (m[2] ?? m[3] ?? '').replace(/\\\n/g, ' ');
            let addedAny = false;
            for (const part of namesBody.split(',')) {
                const sym = part.trim().split(/\s+as\s+/)[0].trim();
                if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(sym)) {
                    addPy(`${dots}${sym}`, 'import', m.index ?? 0);
                    addedAny = true;
                }
            }
            if (!addedAny) addPy(dots, 'import', m.index ?? 0);
        }

        // Standard `from pkg.mod import ...` or `from .sub import ...`
        for (const m of masked.matchAll(/(?:^|;)[ \t]*from[ \t]+(\.+[A-Za-z_][A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)[ \t]+import\b/gm)) {
            addPy(m[1], 'import', m.index ?? 0);
        }

        // `import a as alias_a, b as c`
        for (const m of masked.matchAll(/(?:^|;)[ \t]*import[ \t]+([A-Za-z_][A-Za-z0-9_.]*(?:[ \t]+as[ \t]+[A-Za-z_][A-Za-z0-9_]*)?(?:[ \t]*,[ \t]*[A-Za-z_][A-Za-z0-9_.]*(?:[ \t]+as[ \t]+[A-Za-z_][A-Za-z0-9_]*)?)*)/gm)) {
            for (const part of m[1].split(',')) {
                const mod = part.trim().split(/\s+as\s+/)[0].trim();
                if (mod) addPy(mod, 'import', m.index ?? 0);
            }
        }
        return out.sort((a, b) => a.line - b.line || (a.specifier < b.specifier ? -1 : a.specifier > b.specifier ? 1 : 0));
    }

    const masked = maskSourcePreserveOffsets(source, { language: 'ts' });
    const out = [];
    const seen = new Set();
    const add = (specifier, kind, idx) => {
        if (!specifier || seen.has(specifier)) return;
        seen.add(specifier);
        out.push({
            specifier,
            kind,
            isRelative: specifier.startsWith('.'),
            line: offsetToLineBinary(newlineOffsets, idx),
        });
    };

    const readSpecFromRaw = (quoteStartOffset, quoteLen) => {
        if (quoteLen < 2) return '';
        return source.slice(quoteStartOffset + 1, quoteStartOffset + quoteLen - 1);
    };

    // Bounded ESM import/export clauses (no cross-statement ASI capture, no O(K^2) ReDoS;
    // supports punctuation-delimited compact forms like `import{x}from "./x.js"` and `export*from "./x.js"`)
    const clausePattern =
        '(?:type\\s+)?(?:\\*(?:\\s*as\\s+[A-Za-z_$][\\w$]*)?|[A-Za-z_$][\\w$]*(?:\\s*,\\s*(?:\\{[^};]{0,4000}\\}|\\*\\s*as\\s+[A-Za-z_$][\\w$]*))?|\\{[^};]{0,4000}\\})';
    const importExportRe = new RegExp(
        `(?:^|[;\\n}])\\s*(import|export)(?:\\s+|\\s*(?=\\{|\\*))(${clausePattern})\\s*from\\s*(["'][^"'\\n]*["'])`,
        'g'
    );
    for (const m of masked.matchAll(importExportRe)) {
        const stmt = m[1];
        const clause = m[2] ?? '';
        const quoted = m[3] ?? '';
        if (!isTypeOnlyImportClause(clause)) {
            const lead = m[0].length - m[0].replace(/^[\s;}]+/, '').length;
            const quoteOffset = (m.index ?? 0) + m[0].lastIndexOf(quoted);
            const spec = readSpecFromRaw(quoteOffset, quoted.length);
            add(spec, stmt === 'export' ? 'export' : 'import', (m.index ?? 0) + lead);
        }
    }

    const sideEffectRe = /(?:^|[;\n}])\s*import\s*(["'][^"'\n]*["'])/g;
    for (const m of masked.matchAll(sideEffectRe)) {
        const quoted = m[1] ?? '';
        const lead = m[0].length - m[0].replace(/^[\s;}]+/, '').length;
        const quoteOffset = (m.index ?? 0) + m[0].lastIndexOf(quoted);
        const spec = readSpecFromRaw(quoteOffset, quoted.length);
        add(spec, 'side-effect', (m.index ?? 0) + lead);
    }

    if (options?.includeRequire !== false) {
        // Blank out `import type X = require(...)` / `export type X = require(...)` before scanning require()
        const maskedForReq = masked.replace(
            /\b(?:import|export)\s+type\s+[A-Za-z_$][\w$]*\s*=\s*require\s*\(\s*["'][^"'\n]*["']\s*\)/g,
            (seg) => seg.replace(/[^\n]/g, ' ')
        );
        const requireRe = /(?<![.\w$])require\s*\(\s*(["'][^"'\n]*["'])\s*\)/g;
        for (const m of maskedForReq.matchAll(requireRe)) {
            const quoted = m[1] ?? '';
            const quoteOffset = (m.index ?? 0) + m[0].lastIndexOf(quoted);
            const spec = readSpecFromRaw(quoteOffset, quoted.length);
            add(spec, 'require', m.index ?? 0);
        }
    }

    return out.sort((a, b) => a.line - b.line || (a.specifier < b.specifier ? -1 : a.specifier > b.specifier ? 1 : 0));
}

const EXTERNAL_EDGES_SYMBOL = Symbol('krusch.ast.externalEdges');

function normalizeGraphMap(graph) {
    const map = new Map();
    if (!graph) return map;
    const entries = graph instanceof Map ? [...graph.entries()] : Object.entries(graph);
    for (const [rawFrom, rawTargets] of entries) {
        const from = String(rawFrom);
        const targets = [];
        const seen = new Set();
        if (rawTargets && typeof rawTargets[Symbol.iterator] === 'function') {
            for (const t of rawTargets) {
                const target = String(t);
                if (!seen.has(target)) {
                    seen.add(target);
                    targets.push(target);
                }
            }
        }
        targets.sort();
        map.set(from, targets);
    }
    return map;
}

/**
 * Find all runtime import cycles as deterministic strongly connected components (SCCs)
 * using iterative Tarjan's algorithm (safe for graphs of arbitrary depth).
 *
 * @param {Map<string, Iterable<string>> | Record<string, string[]>} graph
 * @param {{ includeSelfLoops?: boolean, externalEdges?: ReadonlySet<string> | string[] }} [options={}]
 * @returns {string[][]} Sorted list of sorted cycle groups
 */
export function findRuntimeCycleGroups(graph, options = {}) {
    const includeSelfLoops = options?.includeSelfLoops !== false;
    const rawExternal =
        options?.externalEdges ??
        (graph && typeof graph === 'object' ? graph[EXTERNAL_EDGES_SYMBOL] : null);
    const externalSet =
        rawExternal instanceof Set
            ? rawExternal
            : Array.isArray(rawExternal)
              ? new Set(rawExternal)
              : null;
    const adj = normalizeGraphMap(graph);
    const nodes = [...adj.keys()].sort();

    let nextIndex = 0;
    const indexMap = new Map();
    const lowlink = new Map();
    const onStack = new Set();
    const tarjanStack = [];
    const groups = [];

    for (const startNode of nodes) {
        if (indexMap.has(startNode)) continue;

        const callStack = [{ node: startNode, neighbors: adj.get(startNode) || [], edgeIdx: 0 }];
        indexMap.set(startNode, nextIndex);
        lowlink.set(startNode, nextIndex);
        nextIndex += 1;
        tarjanStack.push(startNode);
        onStack.add(startNode);

        while (callStack.length > 0) {
            const frame = callStack[callStack.length - 1];
            if (frame.edgeIdx < frame.neighbors.length) {
                const next = frame.neighbors[frame.edgeIdx];
                frame.edgeIdx += 1;
                if (!adj.has(next)) continue;
                if (externalSet && externalSet.has(`${frame.node} -> ${next}`)) continue;

                if (!indexMap.has(next)) {
                    indexMap.set(next, nextIndex);
                    lowlink.set(next, nextIndex);
                    nextIndex += 1;
                    tarjanStack.push(next);
                    onStack.add(next);
                    callStack.push({ node: next, neighbors: adj.get(next) || [], edgeIdx: 0 });
                } else if (onStack.has(next)) {
                    lowlink.set(frame.node, Math.min(lowlink.get(frame.node), indexMap.get(next)));
                }
            } else {
                callStack.pop();
                if (callStack.length > 0) {
                    const parent = callStack[callStack.length - 1];
                    lowlink.set(parent.node, Math.min(lowlink.get(parent.node), lowlink.get(frame.node)));
                }

                if (lowlink.get(frame.node) === indexMap.get(frame.node)) {
                    const component = [];
                    while (tarjanStack.length > 0) {
                        const member = tarjanStack.pop();
                        onStack.delete(member);
                        component.push(member);
                        if (member === frame.node) break;
                    }
                    component.sort();
                    if (component.length > 1) {
                        groups.push(component);
                    } else if (
                        includeSelfLoops &&
                        (adj.get(frame.node) || []).includes(frame.node) &&
                        !(externalSet && externalSet.has(`${frame.node} -> ${frame.node}`))
                    ) {
                        groups.push(component);
                    }
                }
            }
        }
    }

    groups.sort((a, b) => a[0].localeCompare(b[0]) || a.length - b.length);
    return groups;
}

function compileNodeMatcher(matcher) {
    if (typeof matcher === 'function') return matcher;
    if (matcher instanceof RegExp) {
        const stateless = new RegExp(matcher.source, matcher.flags.replace(/[gy]/g, ''));
        return (node) => stateless.test(node);
    }
    if (typeof matcher === 'string') return (node) => node.startsWith(matcher);
    if (Array.isArray(matcher)) {
        const sub = matcher.map(compileNodeMatcher);
        return (node, isRel) => sub.some((fn) => fn(node, isRel));
    }
    return () => false;
}

/**
 * Evaluate architectural layer rules against a module dependency graph.
 *
 * @param {Map<string, Iterable<string>> | Record<string, string[]>} graph
 * @param {Array<{ id: string, why?: string, from: any, to: any, requireRelative?: boolean, forbidRelative?: boolean, allowSelfEdge?: boolean }>} rules
 * @param {{ relativeEdges?: ReadonlySet<string> | string[] }} [options={}]
 * @returns {Record<string, string[]>}
 */
export function evaluateLayerRules(graph, rules = [], options = {}) {
    const adj = normalizeGraphMap(graph);
    const relSet =
        options?.relativeEdges instanceof Set
            ? options.relativeEdges
            : new Set(Array.isArray(options?.relativeEdges) ? options.relativeEdges : []);
    const out = Object.create(null);

    for (const rule of rules) {
        if (!rule || typeof rule.id !== 'string' || !rule.id.trim()) continue;
        const fromMatch = compileNodeMatcher(rule.from);
        const toMatch = compileNodeMatcher(rule.to);
        const found = [];

        for (const [from, targets] of adj.entries()) {
            if (!fromMatch(from, false)) continue;
            for (const to of targets) {
                if (to === from && rule.allowSelfEdge !== true) continue;
                const edgeKey = `${from} -> ${to}`;
                const isRelative = relSet.has(edgeKey);
                if (rule.requireRelative === true && !isRelative) continue;
                if (rule.forbidRelative === true && isRelative) continue;
                if (toMatch(to, isRelative)) {
                    found.push(edgeKey);
                }
            }
        }

        found.sort();
        out[rule.id] = found;
    }

    return { ...out };
}

/**
 * Evaluate a shrink-only import-layer and runtime-cycle ratchet against a baseline.
 *
 * - Any new or grown runtime import cycle fails.
 * - Any layer violation edge absent from the baseline fails.
 * - Any baseline cycle group or violation edge that has disappeared, shrunk, or split
 *   is reported in `stale` so debt only ratchets down.
 * - When `strictStale: true`, stale baseline debt also causes `ok: false`.
 *
 * @param {object} [input={}]
 * @returns {{ ok: boolean, cycleGroups: string[][], layerViolations: Record<string, string[]>, failures: string[], stale: string[] }}
 */
export function evaluateImportRatchet({
    graph,
    relativeEdges = new Set(),
    externalEdges = undefined,
    rules = [],
    baseline = { runtimeCycleGroups: [], layerViolations: {} },
    includeSelfLoops = true,
    strictStale = false,
} = {}) {
    const effectiveExternal =
        externalEdges ??
        (graph && typeof graph === 'object' ? graph[EXTERNAL_EDGES_SYMBOL] : undefined);
    const cycleGroups = findRuntimeCycleGroups(graph, {
        includeSelfLoops,
        externalEdges: effectiveExternal,
    });
    const layerViolations = evaluateLayerRules(graph, rules, { relativeEdges });

    const baselineCycles = Array.isArray(baseline?.runtimeCycleGroups)
        ? baseline.runtimeCycleGroups.map((g) => (Array.isArray(g) ? [...new Set(g.map(String))].sort() : []))
        : [];
    const baselineOrder = baselineCycles
        .map((b, idx) => ({ idx, b, set: new Set(b) }))
        .sort((x, y) => x.b.length - y.b.length || x.idx - y.idx);
    const baselineLayers =
        baseline?.layerViolations && typeof baseline.layerViolations === 'object'
            ? baseline.layerViolations
            : {};

    const failures = [];
    const stale = [];
    const matchedGroupsByBaseline = new Map();

    for (const group of cycleGroups) {
        const hit = baselineOrder.find((entry) => group.every((f) => entry.set.has(f)));
        if (!hit) {
            failures.push(`New or grown runtime import cycle (${group.length} files): ${group.join(', ')}`);
        } else {
            const arr = matchedGroupsByBaseline.get(hit.idx) || [];
            arr.push(group);
            matchedGroupsByBaseline.set(hit.idx, arr);
        }
    }

    baselineCycles.forEach((b, i) => {
        const matched = matchedGroupsByBaseline.get(i);
        if (!matched || matched.length === 0) {
            stale.push(
                `Baseline cycle group ${i} (${b.length} files) is gone: remove it from baseline (${b.join(', ')})`
            );
        } else if (matched.length > 1) {
            stale.push(
                `Baseline cycle group ${i} split into ${matched.length} smaller cycles (${matched.map((g) => `[${g.join(', ')}]`).join('; ')}): update baseline`
            );
        } else if (matched[0].length < b.length) {
            stale.push(
                `Baseline cycle group ${i} shrank from ${b.length} to ${matched[0].length} files: tighten baseline`
            );
        }
    });

    for (const rule of rules) {
        if (!rule || typeof rule.id !== 'string' || !rule.id.trim()) continue;
        const rawAllowed = Object.hasOwn(baselineLayers, rule.id) && Array.isArray(baselineLayers[rule.id])
            ? baselineLayers[rule.id]
            : [];
        const allowed = new Set(rawAllowed);
        const now = new Set(layerViolations[rule.id] ?? []);
        const whySuffix = rule.why ? ` (${rule.why})` : '';
        for (const edge of [...now].sort()) {
            if (!allowed.has(edge)) {
                failures.push(`${rule.id}${whySuffix}: ${edge}`);
            }
        }
        for (const edge of [...allowed].sort()) {
            if (!now.has(edge)) {
                stale.push(`${rule.id}: "${edge}" no longer occurs: remove it from baseline`);
            }
        }
    }

    const ok = failures.length === 0 && (!strictStale || stale.length === 0);
    return {
        ok,
        cycleGroups,
        layerViolations,
        failures,
        stale,
    };
}

/**
 * Scan one or more source directories and build a normalized runtime import graph
 * ready for `findRuntimeCycleGroups`, `evaluateLayerRules`, and `evaluateImportRatchet`.
 * Enforces `realpath` root containment and symlink-loop protection.
 *
 * @param {object} [options={}]
 * @returns {{ graph: Map<string, string[]>, relativeEdges: Set<string>, files: string[] }}
 */
export function scanDirectoryImportGraph({
    rootDir,
    dirs = ['.'],
    extensions = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'],
    ignoreDirs = ['node_modules', '__tests__', '__pycache__', 'dist', 'build', '.git', '.next'],
    includeTests = false,
    resolvePackage = null,
} = {}) {
    if (typeof rootDir !== 'string' || !rootDir.trim()) {
        throw new Error('[scanDirectoryImportGraph] "rootDir" must be a non-empty path.');
    }
    const absRoot = path.resolve(rootDir);
    if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) {
        throw new Error(`[scanDirectoryImportGraph] Root directory does not exist or is not a directory: "${rootDir}".`);
    }
    const realRoot = fs.realpathSync(absRoot);
    const isWithinRoot = (realTarget) =>
        realTarget === realRoot || realTarget.startsWith(`${realRoot}${path.sep}`);

    const extSet = new Set(extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`)));
    const ignoreSet = new Set(ignoreDirs);
    const files = [];
    const seenRealFiles = new Set();
    const visitedRealDirs = new Set();

    function walk(dir) {
        if (!fs.existsSync(dir)) return;
        let realDir;
        try {
            realDir = fs.realpathSync(dir);
        } catch {
            return;
        }
        if (!isWithinRoot(realDir) || visitedRealDirs.has(realDir)) return;
        visitedRealDirs.add(realDir);

        for (const entry of fs.readdirSync(realDir, { withFileTypes: true })) {
            if (ignoreSet.has(entry.name)) continue;
            const full = path.join(realDir, entry.name);
            let realEntry;
            try {
                realEntry = fs.realpathSync(full);
            } catch {
                continue;
            }
            if (!isWithinRoot(realEntry)) continue;
            let st;
            try {
                st = fs.statSync(realEntry);
            } catch {
                continue;
            }
            if (st.isDirectory()) {
                walk(realEntry);
            } else if (st.isFile()) {
                const lower = entry.name.toLowerCase();
                if (lower.endsWith('.d.ts')) continue;
                if (!includeTests && (/\.(test|spec)\.[a-z]+$/i.test(lower) || /^test[_-]/i.test(lower))) continue;
                if (extSet.has(path.extname(lower)) && !seenRealFiles.has(realEntry)) {
                    seenRealFiles.add(realEntry);
                    files.push(realEntry);
                }
            }
        }
    }

    if (!Array.isArray(dirs) || dirs.length === 0) {
        throw new Error('[scanDirectoryImportGraph] "dirs" must be a non-empty array of directory paths.');
    }
    for (const dir of dirs) {
        const candidateDir = path.resolve(realRoot, dir);
        if (!fs.existsSync(candidateDir)) {
            throw new Error(`[scanDirectoryImportGraph] Requested scan directory does not exist: "${dir}".`);
        }
        let realCand;
        try {
            realCand = fs.realpathSync(candidateDir);
        } catch (err) {
            throw new Error(`[scanDirectoryImportGraph] Failed to resolve scan directory "${dir}": ${err.message}`);
        }
        if (!isWithinRoot(realCand)) {
            throw new Error(`[scanDirectoryImportGraph] Directory "${dir}" escapes rootDir.`);
        }
        if (!fs.statSync(realCand).isDirectory()) {
            throw new Error(`[scanDirectoryImportGraph] Requested scan path is not a directory: "${dir}".`);
        }
        walk(realCand);
    }
    files.sort();

    const isContainedFile = (candidate) => {
        try {
            if (!fs.existsSync(candidate)) return null;
            const realCand = fs.realpathSync(candidate);
            if (!isWithinRoot(realCand)) return null;
            return fs.statSync(realCand).isFile() ? realCand : null;
        } catch {
            return null;
        }
    };

    const tryResolvePath = (base) => {
        const direct = isContainedFile(base);
        if (direct) return direct;
        const bare = base.replace(/\.(?:js|mjs|cjs|jsx|ts|tsx|py)$/i, '');
        for (const ext of extSet) {
            const hit = isContainedFile(`${bare}${ext}`);
            if (hit) return hit;
        }
        for (const ext of extSet) {
            const idxName = ext === '.py' ? '__init__.py' : `index${ext}`;
            const hit = isContainedFile(path.join(base, idxName));
            if (hit) return hit;
        }
        return null;
    };

    const toRel = (absPath) => path.relative(realRoot, absPath).split(path.sep).join('/');
    const graph = new Map();
    const relativeEdges = new Set();
    const externalEdges = new Set();

    for (const file of files) {
        const fromRel = toRel(file);
        const lang = file.toLowerCase().endsWith('.py') ? 'python' : 'ts';
        const source = fs.readFileSync(file, 'utf8');
        const imports = extractRuntimeImports(source, { language: lang });
        const targets = new Set();
        const resolvedTargets = new Set();
        const externalTargets = new Set();

        for (const imp of imports) {
            let resolved = null;
            if (imp.isRelative) {
                if (lang === 'python') {
                    const dots = imp.specifier.length - imp.specifier.replace(/^\.+/, '').length;
                    const modTail = imp.specifier.slice(dots).replace(/\./g, path.sep);
                    let anchor = path.dirname(file);
                    for (let d = 0; d < Math.max(0, dots - 1); d++) {
                        anchor = path.dirname(anchor);
                    }
                    const cand = modTail ? path.join(anchor, modTail) : anchor;
                    resolved = tryResolvePath(cand);
                } else {
                    resolved = tryResolvePath(path.resolve(path.dirname(file), imp.specifier));
                }
            } else if (typeof resolvePackage === 'function') {
                const pkgTarget = resolvePackage(imp.specifier, file, realRoot);
                if (typeof pkgTarget === 'string' && pkgTarget) {
                    resolved = tryResolvePath(path.isAbsolute(pkgTarget) ? pkgTarget : path.resolve(realRoot, pkgTarget));
                }
            }
            if (resolved) {
                const toRelPath = toRel(resolved);
                resolvedTargets.add(toRelPath);
                targets.add(toRelPath);
                if (imp.isRelative) {
                    relativeEdges.add(`${fromRel} -> ${toRelPath}`);
                }
            } else if (!imp.isRelative && imp.specifier) {
                // Preserve external/bare specifiers (e.g. `node:fs`) for layer rule evaluation;
                // track external-only edges separately so cycle detection never confuses
                // a bare package (e.g. `'decimal.js'`) with a local file (`decimal.js`).
                externalTargets.add(imp.specifier);
                targets.add(imp.specifier);
            }
        }

        for (const extSpec of externalTargets) {
            if (!resolvedTargets.has(extSpec)) {
                externalEdges.add(`${fromRel} -> ${extSpec}`);
            }
        }

        graph.set(fromRel, [...targets].sort());
    }

    if (externalEdges.size > 0) {
        Object.defineProperty(graph, EXTERNAL_EDGES_SYMBOL, {
            value: externalEdges,
            enumerable: false,
            configurable: true,
        });
    }

    return {
        graph,
        relativeEdges,
        externalEdges,
        files: files.map(toRel),
    };
}
