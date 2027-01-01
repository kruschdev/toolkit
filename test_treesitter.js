import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    TREE_SITTER_GRAMMAR_BY_EXTENSION,
    SUPPORTED_TREESITTER_EXTENSIONS,
    initTreeSitterRuntime,
    isTreeSitterReady,
    resolveTreeSitterLanguage,
    analyzeFileWithTreeSitter,
    extractTreeSitterSymbolsAndImports,
    auditPolicyBindingsWithTreeSitter,
} from './treesitter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('INV-LEGO-TS-01: @krusch/toolkit/treesitter maps all 14 enterprise extensions across 11 WASM grammars and fails gracefully when uninitialized', () => {
    assert.equal(SUPPORTED_TREESITTER_EXTENSIONS.length, 14);
    assert.equal(resolveTreeSitterLanguage('src/billing/fee-engine.ts'), 'typescript');
    assert.equal(resolveTreeSitterLanguage('app/views/Checkout.tsx'), 'tsx');
    assert.equal(resolveTreeSitterLanguage('services/BillingService.cs'), 'c_sharp');
    assert.equal(resolveTreeSitterLanguage('app/models/invoice.rb'), 'ruby');
    assert.equal(resolveTreeSitterLanguage('src/main/kotlin/Ledger.kt'), 'kotlin');
    assert.equal(resolveTreeSitterLanguage('README.md'), null);
    assert.equal(Object.keys(TREE_SITTER_GRAMMAR_BY_EXTENSION).length, 14);

    // Unsupported extension always returns okEnvelope({ supported: false }) even before init
    const mdRes = analyzeFileWithTreeSitter('# Heading\n', 'docs/ADR-001.md');
    assert.equal(mdRes.ok, true);
    assert.equal(mdRes.data.supported, false);
});

test('INV-LEGO-TS-02: @krusch/toolkit/treesitter loads WASM grammars and parses JS/TS, Python, Go, Rust, Java, C#, PHP, Ruby, and Kotlin CSTs', async () => {
    assert.ok(
        fs.existsSync(path.join(__dirname, 'node_modules', 'web-tree-sitter')),
        'web-tree-sitter must be installed locally inside lib/node_modules'
    );

    const initRes = await initTreeSitterRuntime({ searchRoots: [__dirname] });
    assert.equal(initRes.ok, true);
    assert.equal(isTreeSitterReady(), true);
    assert.equal(initRes.data.grammars.length, 11);

    // 1. TypeScript
    const tsRes = analyzeFileWithTreeSitter(
        "import { roundFee } from './math.js';\nexport interface FeeQuote { cents: number; }\nexport const computePartnerFee = (gross: number): FeeQuote => ({ cents: roundFee(gross) });\n",
        'src/fee-engine.ts'
    );
    assert.equal(tsRes.ok, true);
    assert.equal(tsRes.data.language, 'typescript');
    assert.deepEqual(
        tsRes.data.symbols.map((s) => `${s.symbol_type}:${s.symbol_name}`),
        ['interface:FeeQuote', 'function:computePartnerFee']
    );
    assert.equal(tsRes.data.imports[0].specifier, './math.js');
    assert.ok(tsRes.data.calls.includes('roundFee'));

    // 2. C#
    const csRes = analyzeFileWithTreeSitter(
        'using System.Linq;\nnamespace Billing.Ledger;\npublic record SettlementBatch(int TotalCents) {\n  public int Reconcile() => VerifyBatch(TotalCents);\n}\n',
        'SettlementBatch.cs'
    );
    assert.equal(csRes.ok, true);
    assert.deepEqual(csRes.data.namespaces, ['Billing.Ledger']);
    assert.ok(csRes.data.symbols.some((s) => s.symbol_name === 'SettlementBatch' && s.symbol_type === 'record'));
    assert.ok(csRes.data.symbols.some((s) => s.symbol_name === 'Reconcile'));
    assert.ok(csRes.data.calls.includes('VerifyBatch'));

    // 3. PHP + Ruby + Kotlin + Rust chunker adapter
    const phpChunk = extractTreeSitterSymbolsAndImports(
        "<?php\nnamespace App\\Billing;\nrequire_once 'ledger.php';\nclass InvoiceCalculator {\n  public function totalCents($items) { return sumItems($items); }\n}\n",
        'src/InvoiceCalculator.php'
    );
    assert.ok(phpChunk);
    assert.ok(phpChunk.symbols.some((s) => s.name === 'InvoiceCalculator' && s.type === 'class'));
    assert.ok(phpChunk.symbols.some((s) => s.name === 'totalCents' && s.type === 'method'));
    assert.equal(phpChunk.imports[0].targetPath, 'ledger.php');
    assert.equal(phpChunk.imports[0].relation, 'requires');

    const rbChunk = extractTreeSitterSymbolsAndImports(
        "require_relative 'tax_policy'\nmodule Billing\n  class Reconciler\n    def audit_batch(batch)\n      TaxPolicy.verify(batch)\n    end\n  end\nend\n",
        'lib/reconciler.rb'
    );
    assert.ok(rbChunk);
    assert.ok(rbChunk.symbols.some((s) => s.name === 'Reconciler' && s.type === 'class'));
    assert.ok(rbChunk.symbols.some((s) => s.name === 'audit_batch' && s.type === 'function'));
    assert.equal(rbChunk.imports[0].targetPath, 'tax_policy');

    const ktChunk = extractTreeSitterSymbolsAndImports(
        'package dev.krusch.ledger\nimport dev.krusch.core.Money\nclass LedgerGuard {\n  fun verifyZeroCent(delta: Int): Boolean = Money.check(delta)\n}\n',
        'src/main/kotlin/LedgerGuard.kt'
    );
    assert.ok(ktChunk);
    assert.ok(ktChunk.symbols.some((s) => s.name === 'LedgerGuard' && s.type === 'class'));
    assert.ok(ktChunk.symbols.some((s) => s.name === 'verifyZeroCent' && s.type === 'function'));
    assert.equal(ktChunk.imports[0].targetPath, 'dev.krusch.core.Money');
});

test('INV-LEGO-TS-03: auditPolicyBindingsWithTreeSitter enforces generalized binding rules and test-skip guards with comment/string immunity', async () => {
    const initRes = await initTreeSitterRuntime({ searchRoots: [__dirname] });
    assert.equal(initRes.ok, true);

    const rules = [
        { id: 'RULE-STRICT', keys: ['strictMode'], mode: 'must_be_truthy' },
        { id: 'RULE-ZERO', keys: ['maxDriftCents'], mode: 'must_be_zero' },
        { id: 'RULE-LOCKED', keys: ['POLICY_LOCK'], mode: 'forbid_mutation' },
    ];

    // 1. Clean code with comments/strings mentioning forbidden patterns must pass
    const cleanSrc = `
        // strictMode = false; maxDriftCents = 5; test.skip('commented out');
        const note = "strictMode = false; it.only('in string'); POLICY_LOCK = 1;";
        const strictMode = true;
        const maxDriftCents = 0;
        if (maxDriftCents === 0) { /* ok */ }
    `;
    const cleanRes = auditPolicyBindingsWithTreeSitter(cleanSrc, 'src/clean.ts', { rules });
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.data.passed, true);
    assert.equal(cleanRes.data.violations.length, 0);
    assert.equal(cleanRes.data.testSkips.length, 0);

    // 2. Obfuscated TypeScript violations (parentheses, as-casts, angle-bracket casts, quoted/computed keys, threshold widening)
    const violationSrc = `
        const strictMode = (false as any);
        const cfg = { ['maxDriftCents']: (2 as number) };
        let POLICY_LOCK = 'changed';
        if (maxDriftCents >= 1) {}
    `;
    const violationRes = auditPolicyBindingsWithTreeSitter(violationSrc, 'src/policy-check.ts', {
        rules,
        detectTestSkips: false,
    });
    assert.equal(violationRes.ok, true);
    assert.equal(violationRes.data.passed, false);
    const ruleIds = new Set(violationRes.data.violations.map((v) => v.ruleId));
    assert.ok(ruleIds.has('RULE-STRICT'));
    assert.ok(ruleIds.has('RULE-ZERO'));
    assert.ok(ruleIds.has('RULE-LOCKED'));

    // 3. Test runner modifiers (.skip, .only, chained describe.skip / skip.each, { skip: true } option)
    const testSkipSrc = `
        test.skip('skipped case', () => {});
        it.only('focused case', () => {});
        test.describe.skip('skipped suite', () => {});
        test('option skipped', { skip: true }, () => {});
        test('normal test', { skip: false }, () => {});
    `;
    const skipRes = auditPolicyBindingsWithTreeSitter(testSkipSrc, 'tests/sample.test.js');
    assert.equal(skipRes.ok, true);
    assert.equal(skipRes.data.passed, false);
    assert.equal(skipRes.data.testSkips.length, 4);
    assert.deepEqual(
        skipRes.data.testSkips.map((s) => s.kind),
        ['skip', 'only', 'skip', 'skip']
    );

    // 4. detectTestSkips: false disables test-skip violations
    const optOutRes = auditPolicyBindingsWithTreeSitter(testSkipSrc, 'tests/sample.test.js', {
        detectTestSkips: false,
    });
    assert.equal(optOutRes.ok, true);
    assert.equal(optOutRes.data.passed, true);
    assert.equal(optOutRes.data.testSkips.length, 0);

    // 5. Non-JS/TS extension returns supported: false cleanly
    const pyRes = auditPolicyBindingsWithTreeSitter('strictMode = False\n', 'app.py', { rules });
    assert.equal(pyRes.ok, true);
    assert.equal(pyRes.data.supported, false);
    assert.equal(pyRes.data.passed, true);
});

test('INV-LEGO-TS-04: Tree-sitter CST handles deep nesting iteratively, angle-bracket casts, BigInt/arithmetic constants, chained skips, and Python from-imports', async () => {
    const initRes = await initTreeSitterRuntime({ searchRoots: [__dirname] });
    assert.equal(initRes.ok, true);

    const rules = [
        { id: 'RULE-STRICT', keys: ['strictMode'], mode: 'must_be_truthy' },
        { id: 'RULE-ZERO', keys: ['maxDriftCents'], mode: 'must_be_zero' },
        { id: 'RULE-LOCKED', keys: ['POLICY_LOCK'], mode: 'forbid_mutation' },
    ];

    // 1. Deeply nested expressions do not overflow the call stack
    const deepZero = `const maxDriftCents = ${'0+'.repeat(5000)}0;`;
    const deepZeroRes = auditPolicyBindingsWithTreeSitter(deepZero, 'src/deep-zero.ts', { rules });
    assert.equal(deepZeroRes.ok, true);
    assert.equal(deepZeroRes.data.passed, true);

    const deepParens = `const maxDriftCents = ${'('.repeat(4000)}1${')'.repeat(4000)};`;
    const deepParensRes = auditPolicyBindingsWithTreeSitter(deepParens, 'src/deep-parens.ts', { rules });
    assert.equal(deepParensRes.ok, true);
    assert.equal(deepParensRes.data.passed, false);

    // 2. False-positive immunity: BigInt truthy, zero-evaluating arithmetic, dynamic subscript variable
    const cleanEdgeSrc = `
        const strictMode = 1n;
        const okNeg = !0n;
        const maxDriftCents = 1 - 1;
        const zeroMul = 0 * 100;
        const zeroBig = 0x0n;
        cfg[strictMode] = false;
        test[skip]('dynamic key', () => {});
    `;
    const cleanEdgeRes = auditPolicyBindingsWithTreeSitter(cleanEdgeSrc, 'src/clean-edges.ts', {
        rules: [
            ...rules,
            { id: 'RULE-OKNEG', keys: ['okNeg'], mode: 'must_be_truthy' },
            { id: 'RULE-ZEROMUL', keys: ['zeroMul', 'zeroBig'], mode: 'must_be_zero' },
        ],
    });
    assert.equal(cleanEdgeRes.ok, true);
    assert.equal(cleanEdgeRes.data.passed, true);
    assert.equal(cleanEdgeRes.data.testSkips.length, 0);

    // 3. Angle-bracket TS cast, inline comment, quoted/subscript keys, class fields, default params, update_expression, template substitution, falsy forms
    const edgeViolations = `
        const a = <boolean>false;
        const b = (/* note */ false);
        const c = void 0;
        const d = !!false;
        const e = NaN;
        const f = \`\`;
        const g = Boolean(/* note */ false);
        const h = <number>5;
        const obj = { "strictMode": false, "maxDriftCents": 5 };
        cfg[("strictMode" as const)] = false;
        class C { strictMode = false; }
        function fn({ strictMode = false } = {}) {}
        maxDriftCents++;
        const s = \`\${POLICY_LOCK = 1}\`;
    `;
    const edgeRules = [
        { id: 'R-FALSY', keys: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'strictMode'], mode: 'must_be_truthy' },
        { id: 'R-ZERO', keys: ['h', 'maxDriftCents'], mode: 'must_be_zero' },
        { id: 'R-LOCK', keys: ['POLICY_LOCK'], mode: 'forbid_mutation' },
    ];
    const edgeRes = auditPolicyBindingsWithTreeSitter(edgeViolations, 'src/edge-cases.ts', {
        rules: edgeRules,
        detectTestSkips: false,
    });
    assert.equal(edgeRes.ok, true);
    assert.equal(edgeRes.data.passed, false);
    const hitKeys = new Set(edgeRes.data.violations.map((v) => v.key));
    for (const expectedKey of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'strictMode', 'maxDriftCents', 'POLICY_LOCK']) {
        assert.ok(hitKeys.has(expectedKey), `Expected violation on key: ${expectedKey}`);
    }

    // 4. Chained skips (.skip.each, .skip.concurrent), template/Boolean/!!1 skip options, and same-line dedup
    const chainedSkips = `
        test.skip.each([[1]])('row', () => {});
        test.skip.concurrent('parallel', () => {});
        test('tpl', { "skip": \`later\` }, () => {});
        test('bool', { skip: Boolean(true) }, () => {});
        test('x', { skip: !!1 }, () => {}); test('y', { skip: true }, () => {});
    `;
    const chainedRes = auditPolicyBindingsWithTreeSitter(chainedSkips, 'tests/chained.test.js');
    assert.equal(chainedRes.ok, true);
    assert.equal(chainedRes.data.testSkips.length, 6);

    // 5. Python import_from_statement does not include module_name in importedNames
    const pyFrom = analyzeFileWithTreeSitter('from pkg.models import User\n', 'pkg/api.py');
    assert.equal(pyFrom.ok, true);
    assert.equal(pyFrom.data.imports[0].specifier, 'pkg.models');
    assert.deepEqual(pyFrom.data.imports[0].importedNames, ['User']);

    // 6. JS dynamic import with leading inline comment still extracts specifier
    const jsDyn = analyzeFileWithTreeSitter('const m = import(/* chunk */ "./b");\n', 'src/a.js');
    assert.equal(jsDyn.ok, true);
    assert.equal(jsDyn.data.imports[0].specifier, './b');
});

test('INV-LEGO-TS-05: CST handles string escapes, TS import=require, PHP comments, Python dotted spacing, JS class fields, params, logical ops, destructuring, and option last-write', async () => {
    const initRes = await initTreeSitterRuntime({ searchRoots: [__dirname] });
    assert.equal(initRes.ok, true);

    // 1. Decoded string escape in Number("\x30") passes must_be_zero
    const escZero = auditPolicyBindingsWithTreeSitter('const n = Number("\\x30");', 'src/esc.ts', {
        rules: [{ id: 'R-ZERO', keys: ['n'], mode: 'must_be_zero' }],
    });
    assert.equal(escZero.data.passed, true);

    // 2. TypeScript import foo = require("./b"), PHP require with inline comment, Python spaced dotted import
    const tsReq = analyzeFileWithTreeSitter('import foo = require("./b");\n', 'src/a.ts');
    assert.equal(tsReq.data.imports[0].specifier, './b');

    const phpCommentReq = analyzeFileWithTreeSitter('<?php require /* "x.php" */ "b.php";', 'src/a.php');
    assert.deepEqual(
        phpCommentReq.data.imports.map((i) => i.specifier),
        ['b.php']
    );

    const pySpaced = analyzeFileWithTreeSitter('from pkg . models import User\n', 'app.py');
    assert.equal(pySpaced.data.imports[0].specifier, 'pkg.models');
    assert.deepEqual(pySpaced.data.imports[0].importedNames, ['User']);

    // 3. JS class field, object_assignment_pattern, TS default parameter, destructuring & delete mutations
    const flagRule = [{ id: 'R-FLAG', keys: ['flag'], mode: 'must_be_truthy' }];
    assert.equal(
        auditPolicyBindingsWithTreeSitter('class C { flag = false; }', 'src/c.js', { rules: flagRule })
            .data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('function f({ flag = false } = {}) {}', 'src/f.js', {
            rules: flagRule,
        }).data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('function f(flag: boolean = false) {}', 'src/f.ts', {
            rules: flagRule,
        }).data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('const flag = 0 && compute();', 'src/l.ts', {
            rules: flagRule,
        }).data.passed,
        false
    );

    const lockRule = [{ id: 'R-LOCK', keys: ['lock'], mode: 'forbid_mutation' }];
    assert.equal(
        auditPolicyBindingsWithTreeSitter('({ lock: cfg.lock } = obj);', 'src/d.ts', { rules: lockRule })
            .data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('delete cfg.lock;', 'src/del.ts', { rules: lockRule }).data
            .passed,
        false
    );

    // 4. Augmented zero semantics (n *= 5 passes, n **= 0 fails) and comparison operand rules
    const zeroRule = [{ id: 'R-ZERO', keys: ['n'], mode: 'must_be_zero' }];
    assert.equal(
        auditPolicyBindingsWithTreeSitter('let n = 0; n *= 5; if ("n" > 1) {}', 'src/z.ts', {
            rules: zeroRule,
        }).data.passed,
        true
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('let n = 0; n **= 0;', 'src/z2.ts', { rules: zeroRule }).data
            .passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('if (1 < n) {}', 'src/cmp.ts', { rules: zeroRule }).data
            .passed,
        false
    );

    // 5. Computed constant skip key, logical OR skip option, and last-write option semantics
    assert.equal(
        auditPolicyBindingsWithTreeSitter('test["sk" + "ip"]("x", () => {});', 't/a.test.js').data
            .testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('test("x", { skip: true || false }, () => {});', 't/b.test.js')
            .data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('test("x", { skip: true, skip: false }, () => {});', 't/c.test.js')
            .data.testSkips.length,
        0
    );

    // 6. R03 edge cases: Python line continuation, PHP string/concat/grouped use, logical assignment short-circuit, constant comparisons, destructuring leaves, for-of, unicode escapes, BigInt shift DoS & negative shifts, test.extend({}).skip, spread options
    const pyCont = analyzeFileWithTreeSitter('from pkg.\\\nsub import x\n', 'app.py');
    assert.equal(pyCont.data.imports[0].specifier, 'pkg.sub');

    const phpLit = analyzeFileWithTreeSitter("<?php require 'lib\\util.php'; require __DIR__ . '/lib/' . 'b.php'; use App\\{Foo, Bar as B};", 'idx.php');
    const phpSpecs = phpLit.data.imports.map((i) => i.specifier);
    assert.ok(phpSpecs.includes('lib\\util.php'));
    assert.ok(phpSpecs.includes('/lib/b.php'));
    assert.ok(phpSpecs.includes('App\\Foo'));
    assert.ok(phpSpecs.includes('App\\Bar'));

    assert.equal(
        auditPolicyBindingsWithTreeSitter('let n = 0; n ??= 5;', 'src/la.ts', { rules: zeroRule }).data
            .passed,
        true
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('let flag = true; flag ||= false;', 'src/la2.ts', {
            rules: flagRule,
        }).data.passed,
        true
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('const flag = 2 > 3;', 'src/cmp2.ts', { rules: flagRule })
            .data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('test("x", { skip: 2 === 2 }, () => {});', 't/eq.test.js')
            .data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('const { lock } = config;', 'src/des.ts', { rules: lockRule })
            .data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('({ lock: alias = 0 } = {});', 'src/des2.ts', {
            rules: lockRule,
        }).data.passed,
        true
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('for (cfg.lock of [1]) {}', 'src/forof.ts', {
            rules: lockRule,
        }).data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('const fl\\u0061g = false;', 'src/uni.ts', {
            rules: flagRule,
        }).data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('test.s\\u006bip("x", () => {});', 't/uni.test.js').data
            .testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('const flag = 1n << -1n;', 'src/sh.ts', { rules: flagRule })
            .data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('const n = 1n >> -800000000n;', 'src/dos.ts', {
            rules: zeroRule,
        }).data.passed,
        true
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('test.extend({}).skip("row", () => {});', 't/ext.test.js')
            .data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'test("x", { skip: true, ...{ skip: false } }, () => {});',
            't/sp1.test.js'
        ).data.testSkips.length,
        0
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('test("x", { ...{ only: true } }, () => {});', 't/sp2.test.js')
            .data.testSkips.length,
        1
    );

    // 7. R04 edge cases: iterative deep PHP concat, flag %= 0, Rust commented use tree, Ruby receiver & interpolated require
    const deepPhp = `<?php require ${"'' . ".repeat(5000)}'boot.php';`;
    const deepPhpRes = analyzeFileWithTreeSitter(deepPhp, 'deep.php');
    assert.equal(deepPhpRes.ok, true);
    assert.deepEqual(
        deepPhpRes.data.imports.map((i) => i.specifier),
        ['boot.php']
    );

    assert.equal(
        auditPolicyBindingsWithTreeSitter('let flag = 1; flag %= 0;', 'src/modzero.ts', {
            rules: flagRule,
        }).data.passed,
        false
    );

    const rustCommentUse = analyzeFileWithTreeSitter(
        'use crate::{\n  // Shared types\n  model::User,\n  db::open\n};\n',
        'src/lib.rs'
    );
    assert.equal(rustCommentUse.data.imports[0].specifier.includes('//'), false);

    const rbInterp = analyzeFileWithTreeSitter(
        'require_relative "config#{env}"\nparams.require("invoice")\n',
        'app/ctrl.rb'
    );
    assert.equal(rbInterp.data.imports.length, 0);

    // 8. R05 edge cases: PHP `require_once ... or die(...)`, PHP interpolated encapsed string, C# commented using
    const phpOrDie = analyzeFileWithTreeSitter(
        '<?php require_once "a.php" or die("missing"); require "$dir/dyn.php"; ?>',
        'idx.php'
    );
    assert.deepEqual(
        phpOrDie.data.imports.map((i) => i.specifier),
        ['a.php']
    );

    const csCommentUsing = analyzeFileWithTreeSitter(
        'using /* comment */ Billing.Sub;\nnamespace App;\nclass A {}\n',
        'A.cs'
    );
    assert.deepEqual(
        csCommentUsing.data.imports.map((i) => i.specifier),
        ['Billing.Sub']
    );

    // 9. R07 edge cases: constant & non-empty template skip reasons, PHP interpolated concat, Rust enclosingModPath
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'test("x", { skip: `pending ${1}` }, () => {});',
            't/tpl1.test.js'
        ).data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'test("x", { skip: `pending ${reason}` }, () => {});',
            't/tpl2.test.js'
        ).data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'test("x", { skip: `${""}` }, () => {});',
            't/tpl3.test.js'
        ).data.testSkips.length,
        0
    );

    const phpInterpConcat = analyzeFileWithTreeSitter(
        '<?php require "sub/$dir/" . "b.php"; ?>',
        'a.php'
    );
    assert.deepEqual(phpInterpConcat.data.imports, []);

    const rsMod = analyzeFileWithTreeSitter('mod tests { use super::*; }\n', 'src/lib.rs');
    assert.equal(rsMod.data.imports[0].enclosingModPath, 'tests');

    // 10. R08 edge cases: guaranteed non-empty interpolated template skip, line-continuation escape, PHP dynamic mid-var concat
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'test("x", { skip: `${1}${reason}` }, () => {});',
            't/tpl4.test.js'
        ).data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'test("x", { skip: `\\\n${reason}` }, () => {});',
            't/tpl5.test.js'
        ).data.testSkips.length,
        0
    );
    const phpMidVar = analyzeFileWithTreeSitter('<?php require "x/" . $d . "/b.php"; ?>', 'a.php');
    assert.deepEqual(phpMidVar.data.imports, []);

    // 11. R09 edge cases: nested guaranteed non-empty template skip, Unicode line continuation, C# commented namespace
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'test("x", { skip: `${`x${reason}`}` }, () => {});',
            't/tpl6.test.js'
        ).data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'test("x", { skip: `\\\u2028` }, () => {});',
            't/tpl7.test.js'
        ).data.testSkips.length,
        0
    );
    const csNsComment = analyzeFileWithTreeSitter(
        'namespace A./*x*/B { public class D {} }\n',
        'D.cs'
    );
    assert.deepEqual(csNsComment.data.namespaces, ['A.B']);

    // 12. R10 edge cases: !! / Boolean() over guaranteed non-empty template, U+2028/U+2029 JS comment terminators, non-nested C# block comments
    assert.equal(
        auditPolicyBindingsWithTreeSitter('test("x", { skip: !!`x${v}` }, () => {});', 't/tpl8.test.js')
            .data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'test("x", { skip: Boolean(`x${v}`) }, () => {});',
            't/tpl9.test.js'
        ).data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('// x\u2028test.skip("x", () => {});', 't/u2028.test.js')
            .data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('// x\u2029test.skip("x", () => {});', 't/u2029.test.js')
            .data.testSkips.length,
        1
    );
    const csNonNested = analyzeFileWithTreeSitter(
        'using /* /* */ A.B;\nnamespace A./* /* */B { public class D {} }\n',
        'D.cs'
    );
    assert.deepEqual(csNonNested.data.namespaces, ['A.B']);
    assert.deepEqual(
        csNonNested.data.imports.map((i) => i.specifier),
        ['A.B']
    );

    // 13. R11 edge cases: JSX apostrophes & closing tags before //\u2028, standalone \r comments, U+2028 symbol content, logical/ternary/sequence/array/Boolean`` skips, shorthand last-write, array destructuring, same-line class methods, (require), nested C# namespaces, global::, Java commented imports, PHP __dir__, Ruby hex-escaped require
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            "const V = <b>don't</b>; // c\u2028test.skip(\"x\", () => {});",
            't/jsx1.test.tsx'
        ).data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            "const el = <div>a</div>; // don't\u2028test.skip(\"x\", () => {});",
            't/jsx2.test.tsx'
        ).data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('// c\rtest.skip("x", () => {});', 't/cr.test.js').data
            .testSkips.length,
        1
    );
    const u2028Syms = extractTreeSitterSymbolsAndImports(
        '// c\u2028function alpha() { return 1; }\n',
        'a.js'
    );
    assert.equal(u2028Syms.symbols[0].startLine, 2);
    assert.ok(u2028Syms.symbols[0].content.includes('function alpha'));

    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'test("x", { skip: `x${v}` || false }, () => {});',
            't/or_tpl.test.js'
        ).data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('const flag = `x${v}` && false;', 't/and_tpl.js', {
            rules: [{ id: 'R1', keys: ['flag'], mode: 'must_be_truthy' }],
        }).data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('test("x", { skip: Boolean`` }, () => {});', 't/btpl.test.js')
            .data.testSkips.length,
        1
    );
    for (const skipExpr of ['true ? true : false', '(false, true)', '!![]']) {
        assert.equal(
            auditPolicyBindingsWithTreeSitter(
                `test("x", { skip: ${skipExpr} }, () => {});`,
                't/expr.test.js'
            ).data.testSkips.length,
            1,
            `Expected skip for: ${skipExpr}`
        );
    }
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'const skip = false;\ntest("x", { skip: true, skip }, () => {});',
            't/shorthand.test.js'
        ).data.testSkips.length,
        0
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('const [flag] = [false];', 't/destr.js', {
            rules: [{ id: 'R1', keys: ['flag'], mode: 'must_be_truthy' }],
        }).data.passed,
        false
    );
    const sameLineMethods = analyzeFileWithTreeSitter('class A{f(){}} class B{f(){}}', 'a.js');
    assert.equal(
        sameLineMethods.data.symbols.filter((s) => s.symbol_name === 'f').length,
        2
    );
    const parenReq = analyzeFileWithTreeSitter('(require)("./b");', 'a.js');
    assert.deepEqual(
        parenReq.data.imports.map((i) => i.specifier),
        ['./b']
    );
    const nestedCs = analyzeFileWithTreeSitter(
        'using global::A.B;\nnamespace A { namespace B { public class D {} } }\n',
        'D.cs'
    );
    assert.ok(nestedCs.data.namespaces.includes('A.B'));
    assert.deepEqual(
        nestedCs.data.imports.map((i) => i.specifier),
        ['A.B']
    );
    const javaCommented = analyzeFileWithTreeSitter('import a./*x*/B;\nclass A { B b; }\n', 'A.java');
    assert.deepEqual(
        javaCommented.data.imports.map((i) => i.specifier),
        ['a.B']
    );
    const phpLowerDir = analyzeFileWithTreeSitter('<?php require __dir__ . "/b.php"; ?>', 'a.php');
    assert.deepEqual(
        phpLowerDir.data.imports.map((i) => i.specifier),
        ['/b.php']
    );
    const rubyHex = analyzeFileWithTreeSitter('require_relative "foo\\x62ar"\n', 'a.rb');
    assert.deepEqual(
        rubyHex.data.imports.map((i) => i.specifier),
        ['foobar']
    );

    // 14. R12 edge cases: JSX self-closing /> & leading apostrophe 'Tis, ternary/sequence guaranteed truthy, array holes & defaults & destructuring assignments, Ruby single-quoted literal escapes
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'const x = <A x={1} />; // "note\u2028test.skip("x", () => {});',
            't/jsx3.test.tsx'
        ).data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            "const V = <b>'Tis</b>; // c\u2028test.skip(\"x\", () => {});",
            't/jsx4.test.tsx'
        ).data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'test("x", { skip: !!(true ? [] : false) }, () => {});',
            't/tern_arr.test.js'
        ).data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'test("y", { skip: Boolean((0, [])) }, () => {});',
            't/seq_arr.test.js'
        ).data.testSkips.length,
        1
    );
    const r12FlagRule = [{ id: 'R-FLAG', keys: ['flag'], mode: 'must_be_truthy' }];
    assert.equal(
        auditPolicyBindingsWithTreeSitter('const [, flag] = [true, false];', 't/hole1.js', {
            rules: r12FlagRule,
        }).data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('const [, flag] = [false, true];', 't/hole2.js', {
            rules: r12FlagRule,
        }).data.passed,
        true
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('const [a, flag] = [, false];', 't/hole3.js', {
            rules: r12FlagRule,
        }).data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('const [flag = true] = [undefined];', 't/def1.js', {
            rules: r12FlagRule,
        }).data.passed,
        true
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('const { x: flag = true } = { x: false };', 't/def2.js', {
            rules: r12FlagRule,
        }).data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('let flag;\n[flag] = [false];', 't/asgn1.js', {
            rules: r12FlagRule,
        }).data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('let flag;\n({ x: flag } = { x: false });', 't/asgn2.js', {
            rules: r12FlagRule,
        }).data.passed,
        false
    );
    const rubySingleQuote = analyzeFileWithTreeSitter("require_relative 'foo\\x62ar'\n", 'a.rb');
    assert.deepEqual(
        rubySingleQuote.data.imports.map((i) => i.specifier),
        ['foo\\x62ar']
    );

    // 14. R13 edge cases: TSX regex starting with />, arrow returning '</', member/subscript destructuring, numeric object keys
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'const r=/>[^"]+/; // c\u2028test.skip("a", () => {});',
            't/tsx_regex_gt.tsx'
        ).data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            "const f=()=>'</'; // c\u2028test.skip('a', () => {});",
            't/tsx_arrow_str.tsx'
        ).data.testSkips.length,
        1
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter('const cfg = {};\n[cfg.flag] = [false];', 't/mem_arr.js', {
            rules: r12FlagRule,
        }).data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'const cfg = {};\n({ x: cfg.flag } = { x: false });',
            't/mem_obj.js',
            { rules: r12FlagRule }
        ).data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'const cfg = {};\n[cfg.flag = true] = [false];',
            't/mem_arr_def.js',
            { rules: r12FlagRule }
        ).data.passed,
        false
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'const cfg = {};\n({ x: cfg.flag = false } = { x: true });',
            't/mem_obj_def.js',
            { rules: r12FlagRule }
        ).data.passed,
        true
    );
    assert.equal(
        auditPolicyBindingsWithTreeSitter(
            'const { 0: flag = true } = { 0: false };',
            't/num_key.js',
            { rules: r12FlagRule }
        ).data.passed,
        false
    );
});
