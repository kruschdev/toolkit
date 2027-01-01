import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    normalizeGitHubRepoInput,
    auditPolyglotSource,
    auditPolyglotRepository,
    extractPolyglotDependencyEdges,
} from './polyglot-audit.js';

test('INV-LEGO-PA-01: normalizeGitHubRepoInput normalizes SSH/HTTPS/blob URLs and blocks traversal or reserved GitHub routes', () => {
    const blob = normalizeGitHubRepoInput(
        'https://github.com/expressjs/cors/blob/master/lib/index.js'
    );
    assert.equal(blob.isRemoteCandidate, true);
    assert.equal(blob.repoSlug, 'expressjs/cors');
    assert.equal(blob.cleanHttpsUrl, 'https://github.com/expressjs/cors.git');
    assert.equal(blob.hintedFile, 'lib/index.js');
    assert.equal(blob.invalidGitHubPath, false);

    const scp = normalizeGitHubRepoInput('git@github.com:taniarascia/pdo.git');
    assert.equal(scp.repoSlug, 'taniarascia/pdo');
    assert.equal(scp.invalidGitHubPath, false);

    const reserved = normalizeGitHubRepoInput('https://github.com/settings/tokens');
    assert.equal(reserved.invalidGitHubPath, true);
    assert.equal(reserved.repoSlug, null);

    const traversal = normalizeGitHubRepoInput('https://github.com/owner/repo/../../etc/passwd');
    assert.equal(traversal.invalidGitHubPath, true);
});

test('INV-LEGO-PA-02: auditPolyglotSource & auditPolyglotRepository catch PHP, Java, C#, Go, and JS hazards while blocking sensitive OS paths', () => {
    const phpFindings = auditPolyglotSource(
        `<?php
        session_start();
        $db = new PDO('mysql:host=127.0.0.1;dbname=pos', 'root', '');
        $id = $_GET['id'];
        $total = round($price * 1.0825, 2);
        $rows = $db->query("SELECT * FROM invoices WHERE user_id = $id");
        `,
        'public/checkout.php'
    );
    const phpRules = new Set(phpFindings.map((f) => f.ruleId));
    assert.ok(phpRules.has('php-legacy-session-or-weak-crypto'));
    assert.ok(phpRules.has('php-per-request-pdo-or-sql-leak'));
    assert.ok(phpRules.has('php-unvalidated-superglobal-input'));
    assert.ok(phpRules.has('php-float-currency-math'));
    assert.ok(phpRules.has('php-raw-sql-interpolation'));

    const javaFindings = auditPolyglotSource(
        `public class BillingDao {
           double totalBalance = 19.99;
           public void run(String tenant) throws Exception {
             var md = MessageDigest.getInstance("SHA-1");
             String sql = "SELECT * FROM settlements WHERE tenant = '" + tenant + "'";
           }
         }`,
        'src/main/java/BillingDao.java'
    );
    const javaRules = new Set(javaFindings.map((f) => f.ruleId));
    assert.ok(javaRules.has('polyglot-float-currency-math'));
    assert.ok(javaRules.has('polyglot-weak-crypto-digest'));
    assert.ok(javaRules.has('polyglot-raw-sql-concat'));
    assert.ok(javaRules.has('polyglot-unbounded-select-all'));

    // Sensitive local path blocked fail-closed
    const blockedEtc = auditPolyglotRepository('/etc');
    assert.equal(blockedEtc.ok, false);
    assert.equal(blockedEtc.error.code, 'PATH_BLOCKED');

    // Combined JS + Go brownfield scan
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'polyglot-repo-scan-'));
    try {
        fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
        fs.writeFileSync(
            path.join(tmpRepo, 'src', 'clean.js'),
            "import { okEnvelope } from '@krusch/toolkit/http';\nexport const ping = () => okEnvelope('ping', 'ok', {});\n",
            'utf8'
        );
        fs.writeFileSync(
            path.join(tmpRepo, 'src', 'worker.go'),
            'package worker\nimport "net/http"\nfunc Fetch(u string) { http.Get(u) }\n',
            'utf8'
        );
        const scan = auditPolyglotRepository(tmpRepo);
        assert.equal(scan.ok, true);
        assert.equal(scan.data.scannedFiles, 2);
        assert.equal(scan.data.sealedTouchpoints, 1);
        assert.equal(scan.data.slopFindingCount, 1);
        assert.equal(scan.data.findings[0].ruleId, 'polyglot-unguarded-outbound-http');
        assert.ok(scan.data.recommendedBrickIds.includes('security'));
    } finally {
        fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
});

test('INV-LEGO-PA-03: normalizeGitHubRepoInput blocks leading-dash option injection and auditPolyglotSource bounds ReDoS inputs', () => {
    const dashOwner = normalizeGitHubRepoInput('-evil/repo');
    assert.equal(dashOwner.invalidGitHubPath, true);
    assert.equal(dashOwner.cleanHttpsUrl, null);

    const dashRepo = normalizeGitHubRepoInput('owner/--upload-pack');
    assert.equal(dashRepo.invalidGitHubPath, true);
    assert.equal(dashRepo.cleanHttpsUrl, null);

    const dashRef = normalizeGitHubRepoInput('https://github.com/owner/repo/blob/--ref/src/index.js');
    assert.equal(dashRef.invalidGitHubPath, true);

    const dashFile = normalizeGitHubRepoInput('https://github.com/owner/repo/blob/main/-flag.js');
    assert.equal(dashFile.invalidGitHubPath, true);

    // Bounded 600KB PHP payload finishes fast (<100ms)
    const bigPhp = `<?php\n$x = "${'a'.repeat(600_000)}";\n`;
    const t0 = performance.now();
    const findings = auditPolyglotSource(bigPhp, 'big.php');
    assert.ok(performance.now() - t0 < 250);
    assert.equal(Array.isArray(findings), true);
});

test('INV-LEGO-PA-04: extractPolyglotDependencyEdges resolves static imports across JS/TS, Python, Go, Rust, Java/Kotlin, C#, Ruby, and PHP', () => {
    const edges = extractPolyglotDependencyEdges({
        // JS/TS relative + @/ alias
        'src/app.ts': "import { calc } from '@/lib/math';\nimport './helper';\n",
        'src/lib/math.ts': 'export const calc = () => 1;\n',
        'src/helper.ts': 'export const ok = true;\n',
        // Python relative + dotted
        'pkg/api.py': 'from .models import User\nimport pkg.util\n',
        'pkg/models.py': 'class User: pass\n',
        'pkg/util.py': 'def run(): pass\n',
        // Go
        'cmd/main.go': 'package main\nimport "example.com/app/internal/ledger"\nfunc main() { ledger.Run() }\n',
        'internal/ledger/ledger.go': 'package ledger\nfunc Run() {}\n',
        // Rust mod + nested use crate::{...}
        'src/lib.rs': 'mod math;\nuse crate::ledger::{reconcile, settle};\n',
        'src/math.rs': 'pub fn add() {}\n',
        'src/ledger/mod.rs': 'pub mod reconcile;\npub mod settle;\n',
        'src/ledger/reconcile.rs': 'pub fn ok() {}\n',
        'src/ledger/settle.rs': 'pub fn ok() {}\n',
        // Java + Kotlin
        'com/acme/App.java': 'package com.acme;\nimport com.acme.Ledger;\npublic class App { Ledger l; }\n',
        'com/acme/Ledger.kt': 'package com.acme\nclass Ledger {}\n',
        // C#
        'Services/Api.cs': 'using Billing.Core;\nnamespace Billing.Api { class Api {} }\n',
        'Core/Money.cs': 'namespace Billing.Core { class Money {} }\n',
        // Ruby
        'lib/runner.rb': "require_relative 'policy'\n",
        'lib/policy.rb': 'module Policy; end\n',
        // PHP
        'public/index.php': "<?php require_once __DIR__ . '/../src/db.php';\n",
        'src/db.php': '<?php function db() {}\n',
    });

    const pairs = new Set(edges.map((e) => `${e.from}->${e.to}`));
    assert.ok(pairs.has('src/app.ts->src/lib/math.ts'));
    assert.ok(pairs.has('src/app.ts->src/helper.ts'));
    assert.ok(pairs.has('pkg/api.py->pkg/models.py'));
    assert.ok(pairs.has('pkg/api.py->pkg/util.py'));
    assert.ok(pairs.has('cmd/main.go->internal/ledger/ledger.go'));
    assert.ok(pairs.has('src/lib.rs->src/math.rs'));
    assert.ok(pairs.has('src/lib.rs->src/ledger/reconcile.rs'));
    assert.ok(pairs.has('src/lib.rs->src/ledger/settle.rs'));
    assert.ok(pairs.has('com/acme/App.java->com/acme/Ledger.kt'));
    assert.ok(pairs.has('Services/Api.cs->Core/Money.cs'));
    assert.ok(pairs.has('lib/runner.rb->lib/policy.rb'));
    assert.ok(pairs.has('public/index.php->src/db.php'));
});

test('INV-LEGO-PA-04b: pre-Tree-sitter fallback extractors handle compact syntax and mask literals across JS/TS, Python, Go, Rust, and PHP', () => {
    const edges = extractPolyglotDependencyEdges({
        // JS/TS token-adjacent import, template require, and string/function phantom immunity
        'src/a.ts':
            'import{b}from"./b.js";\nconst c = require(`./c`);\nconst s = "import \'./ghost\';";\nexport const fn = () => { const from = "./ghost"; return from; };\n',
        'src/b.ts': 'export const b = 1;\n',
        'src/c.ts': 'export const c = 2;\n',
        'src/ghost.ts': 'export const g = 0;\n',
        // Python compact parens, semicolons, and docstring phantom immunity
        'py/main.py': '"""\nimport ghost\n"""\nfrom pkg import(x)\nimport b; import c\n',
        'py/pkg/x.py': 'v = 1\n',
        'py/b.py': 'v = 2\n',
        'py/c.py': 'v = 3\n',
        'py/ghost.py': 'v = 0\n',
        // Go raw string phantom immunity
        'go/main.go': 'package main\nconst doc = `import "example.com/app/ghost"`\n',
        'go/ghost/ghost.go': 'package ghost\n',
        // Rust raw string and nested block-comment phantom immunity
        'rs/lib.rs': 'const S: &str = r#"mod ghost;"#;\n/* outer /* inner */ mod ghost; */\n',
        'rs/ghost.rs': 'pub fn g() {}\n',
        // PHP HTML apostrophe outside <?php ... ?> does not swallow subsequent href
        'web/index.php': "<?php echo 1; ?><p>Don't miss</p><a href=\"next.php\">Next</a>",
        'web/next.php': '<?php echo 2;',
    });

    const pairs = new Set(edges.map((e) => `${e.from}->${e.to}`));
    assert.ok(pairs.has('src/a.ts->src/b.ts'));
    assert.ok(pairs.has('src/a.ts->src/c.ts'));
    assert.equal(pairs.has('src/a.ts->src/ghost.ts'), false);
    assert.ok(pairs.has('py/main.py->py/pkg/x.py'));
    assert.ok(pairs.has('py/main.py->py/b.py'));
    assert.ok(pairs.has('py/main.py->py/c.py'));
    assert.equal(pairs.has('py/main.py->py/ghost.py'), false);
    assert.equal(pairs.has('go/main.go->go/ghost/ghost.go'), false);
    assert.equal(pairs.has('rs/lib.rs->rs/ghost.rs'), false);
    assert.ok(pairs.has('web/index.php->web/next.php'));

    // R03 fallback parity: JS regex/template/escaped/import-attrs, Python spaced dot & mixed imports, PHP/Ruby/Kotlin/C# literal masking, Rust nested mod & super::lib.rs
    const r03FallbackEdges = extractPolyglotDependencyEdges([
        {
            filePath: 'js/a.js',
            content:
                'const re = /[\'"]/g;\nrequire("./b");\nconst t = `${require("./c")}`;\nimport "./\\x64.js";\nimport("./e.js", { with: { type: "json" } });\n',
        },
        { filePath: 'js/b.js', content: '' },
        { filePath: 'js/c.js', content: '' },
        { filePath: 'js/d.js', content: '' },
        { filePath: 'js/e.js', content: '' },
        { filePath: 'js/index.js', content: 'require("./");\n' },
        { filePath: 'js/index.jsx', content: '' },
        { filePath: 'py2/pkg/api.py', content: 'from . import x, util\nfrom . sub import y\n' },
        { filePath: 'py2/pkg/__init__.py', content: 'x = 1\n' },
        { filePath: 'py2/pkg/util.py', content: 'u = 1\n' },
        { filePath: 'py2/pkg/sub.py', content: 'y = 1\n' },
        { filePath: 'php2/a.php', content: '<?php $msg = "require \'b.php\';"; ?>' },
        { filePath: 'php2/html_only.php', content: '<!-- <a href="b.php">old</a> -->' },
        { filePath: 'php2/b.php', content: '<?php echo 1;' },
        { filePath: 'rb2/a.rb', content: 'puts "require_relative \'b\'"\n=begin\nrequire_relative "b"\n=end\n' },
        { filePath: 'rb2/b.rb', content: 'module B; end\n' },
        { filePath: 'kt2/A.kt', content: 'package com.acme\nval doc = """\nimport com.acme.Ghost\n"""\n' },
        { filePath: 'kt2/Ghost.kt', content: 'package com.acme\nclass Ghost {}\n' },
        { filePath: 'cs2/A.cs', content: 'namespace App;\nclass A { string s = "Ghost"; }\n' },
        { filePath: 'cs2/Ghost.cs', content: 'namespace App;\nclass Ghost {}\n' },
        { filePath: 'rs2/src/lib.rs', content: 'pub struct Thing;\nmod outer { mod inner; }\n' },
        { filePath: 'rs2/src/outer/inner.rs', content: 'pub fn ok() {}\n' },
        { filePath: 'rs2/src/foo.rs', content: 'use super::Thing;\n' },
        {
            filePath: 'go2/bad.go',
            content: 'package main\nimport "example.com/app/ok"\n',
            tsData: { supported: true, imports: [null] },
        },
        { filePath: 'app/ok/ok.go', content: 'package ok\n' },
    ]);
    const r03Pairs = new Set(r03FallbackEdges.map((e) => `${e.from}->${e.to}`));
    assert.ok(r03Pairs.has('js/a.js->js/b.js'));
    assert.ok(r03Pairs.has('js/a.js->js/c.js'));
    assert.ok(r03Pairs.has('js/a.js->js/d.js'));
    assert.ok(r03Pairs.has('js/a.js->js/e.js'));
    assert.equal(r03Pairs.has('js/index.js->js/index.jsx'), false);
    assert.ok(r03Pairs.has('py2/pkg/api.py->py2/pkg/__init__.py'));
    assert.ok(r03Pairs.has('py2/pkg/api.py->py2/pkg/util.py'));
    assert.ok(r03Pairs.has('py2/pkg/api.py->py2/pkg/sub.py'));
    assert.equal(r03Pairs.has('php2/a.php->php2/b.php'), false);
    assert.equal(r03Pairs.has('php2/html_only.php->php2/b.php'), false);
    assert.equal(r03Pairs.has('rb2/a.rb->rb2/b.rb'), false);
    assert.equal(r03Pairs.has('kt2/A.kt->kt2/Ghost.kt'), false);
    assert.equal(r03Pairs.has('cs2/A.cs->cs2/Ghost.cs'), false);
    assert.ok(r03Pairs.has('rs2/src/lib.rs->rs2/src/outer/inner.rs'));
    assert.ok(r03Pairs.has('rs2/src/foo.rs->rs2/src/lib.rs'));
    assert.ok(r03Pairs.has('go2/bad.go->app/ok/ok.go'));

    // R04 fallback parity: TSX apostrophe, template substitution comment, keyword-preceded regex, Ruby heredoc & params.require, PHP include boundaries & $require/$obj->include, compact Java/C# headers
    const r04FallbackEdges = extractPolyglotDependencyEdges({
        'tsx/App.tsx':
            "const title = <h1>What's new?</h1>;\nconst load = () => import('./detail');\nconst s = `${ /* require('./old') */ require('./now') }`;\nfunction r() { return /[/*]/; }\nimport './after_re.js';\n",
        'tsx/detail.ts': '',
        'tsx/old.ts': '',
        'tsx/now.ts': '',
        'tsx/after_re.ts': '',
        'rb4/ctrl.rb':
            'doc = <<~RUBY\n  require_relative "old"\nRUBY\nparams.require("invoice")\nrequire_relative "real"\n',
        'rb4/old.rb': '',
        'rb4/invoice.rb': '',
        'rb4/real.rb': '',
        'php4/app.php':
            "<?php $require = 'fake.php'; $obj->include('fake.php'); (require 'boot.php')->run('prod'); ?>",
        'php4/boot.php': '<?php echo 1;',
        'php4/fake.php': '<?php echo 2;',
        'java4/A.java': 'package a; import b.B; public class A { B b; }',
        'java4/b/B.java': 'package b; public class B {}',
        'cs4/A.cs': 'using System; using Billing; class A { Invoice i; }',
        'cs4/Billing/Invoice.cs': 'namespace Billing { public class Invoice {} }',
    });
    const r04Pairs = new Set(r04FallbackEdges.map((e) => `${e.from}->${e.to}`));
    assert.ok(r04Pairs.has('tsx/App.tsx->tsx/detail.ts'));
    assert.ok(r04Pairs.has('tsx/App.tsx->tsx/now.ts'));
    assert.equal(r04Pairs.has('tsx/App.tsx->tsx/old.ts'), false);
    assert.ok(r04Pairs.has('tsx/App.tsx->tsx/after_re.ts'));
    assert.ok(r04Pairs.has('rb4/ctrl.rb->rb4/real.rb'));
    assert.equal(r04Pairs.has('rb4/ctrl.rb->rb4/old.rb'), false);
    assert.equal(r04Pairs.has('rb4/ctrl.rb->rb4/invoice.rb'), false);
    assert.ok(r04Pairs.has('php4/app.php->php4/boot.php'));
    assert.equal(r04Pairs.has('php4/app.php->php4/fake.php'), false);
    assert.ok(r04Pairs.has('java4/A.java->java4/b/B.java'));
    assert.ok(r04Pairs.has('cs4/A.cs->cs4/Billing/Invoice.cs'));

    // R05 fallback parity: spread require, JSX attrs & nested apostrophes, template string brace, PHP dirname(__FILE__) & or die, Rust #[cfg(test)] mod tests { use super::*; }, C# namespace { using ... }, Python single-line suite, Ruby 1<<flag
    const r05FallbackEdges = extractPolyglotDependencyEdges({
        'js5/a.js':
            'const cfg = { ...require("./defaults") };\nconst t = `${foo("}") + require("./tpl")}`;\n',
        'js5/defaults.js': '',
        'js5/tpl.js': '',
        'jsx5/Page.tsx':
            'export const P = () => <Provider value={require("./cfg")}><div><p>Don\'t miss {count}</p></div></Provider>;\nexport const load = () => import("./lazy");\n',
        'jsx5/cfg.js': '',
        'jsx5/lazy.ts': '',
        'php5/idx.php':
            '<?php require dirname(__FILE__) . "/boot.php"; require_once "ordie.php" or die("missing"); ?>',
        'php5/boot.php': '<?php echo 1;',
        'php5/ordie.php': '<?php echo 2;',
        'php5/interp.php': '<?php require "$dir/boot.php";',
        'rs5/src/lib.rs': 'pub mod foo;\n#[cfg(test)] mod tests { use super::*; }\n',
        'rs5/src/main.rs': 'fn main() {}\n',
        'rs5/src/foo.rs': '#[cfg(test)] mod tests { use super::*; }\n',
        'jsx5/Frag.tsx':
            "export const F = (ok: boolean) => <>Don't{/* require('./ghost') */}{ok ? <span>Can't</span> : require('./dep')}<Child x={require('./frag')} /></>;\n",
        'jsx5/ghost.ts': 'export const g = 1;\n',
        'jsx5/dep.ts': 'export const d = 1;\n',
        'jsx5/frag.ts': 'export const f = 1;\n',
        'cs5/A.cs': 'namespace App { using Billing; class A { Invoice i; } }',
        'cs5/Billing/Invoice.cs': 'namespace Billing { public class Invoice {} }',
        'py5/main.py': 'if TYPE_CHECKING: from .model import Order\n',
        'py5/model.py': 'class Order: pass\n',
        'rb5/app.rb': 'mask = 1<<flag\nrequire_relative "rel"\n',
        'rb5/rel.rb': '',
        // R07 pre-WASM fallback regressions
        'r07/def.tsx': "type X = import('./b').X; export default <>require('./ghost')</>\n",
        'r07/b.ts': 'export type X = string;\n',
        'r07/ghost.ts': 'export const g = 1;\n',
        'r07/re_jsx.tsx': "export const C = () => <>{/[}]/.test(s) && require('./dep')}</>;\n",
        'r07/re_tpl.js': 'const a = `${/[}]/.test(s) && require("./dep")}`;\nconst b = `${/\'/.test(s)}`;\nimport "./after";\n',
        'r07/dep.js': 'module.exports = 1;\n',
        'r07/after.js': 'export const ok = 1;\n',
        'r07/php_interp.php': '<?php require "sub/$dir/" . "b.php"; ?>',
        'r07/php_paren.php': '<?php require (dirname(__FILE__)) . "/b.php"; require_once (__DIR__) . "/c.php"; ?>',
        'r07/b.php': '<?php echo 1;',
        'r07/c.php': '<?php echo 2;',
        'r07/cs_disp/A.cs': 'namespace App { class A { void F() { using var x = new Helper(); } } }',
        'r07/cs_disp/Helper.cs': 'namespace App { class Helper : System.IDisposable { public void Dispose() {} } }',
        'r07/cs_cmt/A.cs': 'namespace N { using A./*c*/B; class C { D d; } }',
        'r07/cs_cmt/D.cs': 'namespace A.B { public class D {} }',
        'r07/py_compact/a.py': 'if ok: from .import b\n',
        'r07/py_compact/b.py': 'x = 1\n',
        'r07/rb_shift/a.rb': 'flag = 1\nm = 1 <<flag\nrequire_relative "b"\nflag\n',
        'r07/rb_shift/b.rb': '',
        'r07/rb_hdr/a.rb': 'doc = <<~TXT # require_relative "ghost"\nhello\nTXT\n',
        'r07/rb_hdr/ghost.rb': 'module Ghost; end\n',
        'r07/rs_main/src/main.rs': 'mod foo; struct T; fn main() {}\n',
        'r07/rs_main/src/lib.rs': '\n',
        'r07/rs_main/src/foo.rs': '#[cfg(test)] mod tests { use super::super::T; }\n',
        // R08 fallback regressions
        'r08/php_var/a.php': '<?php require "x/" . $d . "/b.php"; ?>',
        'r08/php_var/b.php': '<?php echo 1;',
        'r08/php_var/x/b.php': '<?php echo 2;',
        'r08/rs_nested/src/lib.rs': '\n',
        'r08/rs_nested/src/main.rs': 'mod a { mod b; } struct T; fn main() {}\n',
        'r08/rs_nested/src/a/b.rs': 'use super::super::T;\n',
        'r08/cs_ns/C.cs': 'using A.B; class C { D d; }',
        'r08/cs_ns/D.cs': 'namespace A . B { public class D {} }',
        'r08/py_dot/a.py': 'from.import b\n',
        'r08/py_dot/b.py': 'x = 1\n',
        'r08/tpl_bt/a.js': 'const x = `${foo("`")}`; // require("./ghost")\n',
        'r08/tpl_bt/ghost.js': 'module.exports = 1;\n',
        // R09 fallback regressions
        'r09/php_fn/a.php': '<?php require "x/" . getDir() . "/b.php"; require "x/" . getenv("DIR") . "/b.php"; require FOO_DIR . "/b.php"; ?>',
        'r09/php_fn/x/b.php': '<?php echo 1;',
        'r09/php_fn/x/DIR/b.php': '<?php echo 2;',
        'r09/php_fn/b.php': '<?php echo 3;',
        'r09/rs_exact/src/lib.rs': 'mod a { mod c; }\n',
        'r09/rs_exact/src/main.rs': 'mod a { mod b; } struct T; fn main() {}\n',
        'r09/rs_exact/src/a/b.rs': 'use super::super::T;\n',
        'r09/rs_exact/src/a/c.rs': '\n',
        'r09/rs_inline/src/main.rs': 'mod a { mod b; struct T; } fn main() {}\n',
        'r09/rs_inline/src/a/b.rs': 'use super::T;\n',
        'r09/js_cont/a.js': 'require("./b\\\nc");\n',
        'r09/js_cont/bc.js': 'module.exports = 1;\n',
        // R10 fallback regressions
        'r10/js_u2028/a.js': '// x\u2028require("./b");\n',
        'r10/js_u2028/b.js': 'module.exports = 1;\n',
        'r10/php_hd/a.php': "<?php $s = <<<'X'\nrequire 'ghost.php';\nX;\n$t = <<<'Y'\nDon't forget\nY;\nrequire 'real.php';\n",
        'r10/php_hd/ghost.php': '<?php echo 1;',
        'r10/php_hd/real.php': '<?php echo 2;',
        'r10/php_file/a.php': "<?php require __FILE__ . '/b.php'; require APP() . '/b.php'; ?>",
        'r10/php_file/b.php': '<?php echo 1;',
        'r10/rs_nonroot/src/lib.rs': 'mod a;\n',
        'r10/rs_nonroot/src/a.rs': 'mod b { struct T; mod c; }\n',
        'r10/rs_nonroot/src/a/b/c.rs': 'use super::T;\n',
        'r10/rs_sib/src/lib.rs': 'mod a;\n',
        'r10/rs_sib/src/a.rs': '\n',
        'r10/rs_sib/src/main.rs': 'mod a { struct T; mod b; } fn main() {}\n',
        'r10/rs_sib/src/a/b.rs': 'use super::T;\n',
        // R11 fallback regressions
        'r11/js_ws/a.js': 'require\u2028("./b");\n(require)("./c");\nrequire(("./d"));\n',
        'r11/js_ws/b.js': 'module.exports = 1;\n',
        'r11/js_ws/c.js': 'module.exports = 2;\n',
        'r11/js_ws/d.js': 'module.exports = 3;\n',
        'r11/php_num/a.php': '<?php require 1 . "b.php"; require __dir__ . "/c.php"; ?>',
        'r11/php_num/1b.php': '<?php echo 1;',
        'r11/php_num/b.php': '<?php echo 2;',
        'r11/php_num/c.php': '<?php echo 3;',
        'r11/rb_cat/a.rb': 'require_relative "foo" + "bar"\nrequire_relative "baz\\x31"\n',
        'r11/rb_cat/foo.rb': '',
        'r11/rb_cat/foobar.rb': '',
        'r11/rb_cat/baz1.rb': '',
        'r11/cs_nest/C.cs': 'using global::A.B; class C { D d; }',
        'r11/cs_nest/D.cs': 'namespace A { namespace B { public class D {} } }',
        'r11/jv_cmt/A.java': 'import a./*x*/B; class A { B b; }',
        'r11/jv_cmt/B.java': 'package a; public class B {}',
        // R12 fallback regressions
        'r12/cs_glob/A.cs': 'using global::Other.Ghost;\nnamespace App { class A {} }\n',
        'r12/cs_glob/Ghost.cs': 'namespace App { class Ghost {} }\n',
        'r12/jv_pkg/A.java': 'package a.b; import a.b.B; class A { B b; }',
        'r12/jv_pkg/B.java': 'package a./*x*/b; public class B {}',
        'r12/jv_imp/A.java': 'package p; import other./*x*/Ghost; class A {}',
        'r12/jv_imp/Ghost.java': 'package p; public class Ghost {}',
    });
    const r05Pairs = new Set(r05FallbackEdges.map((e) => `${e.from}->${e.to}`));
    assert.ok(r05Pairs.has('js5/a.js->js5/defaults.js'));
    assert.ok(r05Pairs.has('js5/a.js->js5/tpl.js'));
    assert.ok(r05Pairs.has('jsx5/Page.tsx->jsx5/cfg.js'));
    assert.ok(r05Pairs.has('jsx5/Page.tsx->jsx5/lazy.ts'));
    assert.ok(r05Pairs.has('jsx5/Frag.tsx->jsx5/dep.ts'));
    assert.ok(r05Pairs.has('jsx5/Frag.tsx->jsx5/frag.ts'));
    assert.equal(r05Pairs.has('jsx5/Frag.tsx->jsx5/ghost.ts'), false);
    assert.ok(r05Pairs.has('php5/idx.php->php5/boot.php'));
    assert.ok(r05Pairs.has('php5/idx.php->php5/ordie.php'));
    assert.equal(r05Pairs.has('php5/interp.php->php5/boot.php'), false);
    assert.ok(r05Pairs.has('rs5/src/lib.rs->rs5/src/foo.rs'));
    assert.equal(r05Pairs.has('rs5/src/lib.rs->rs5/src/main.rs'), false);
    assert.equal(r05Pairs.has('rs5/src/foo.rs->rs5/src/lib.rs'), false);
    assert.ok(r05Pairs.has('cs5/A.cs->cs5/Billing/Invoice.cs'));
    assert.ok(r05Pairs.has('py5/main.py->py5/model.py'));
    assert.ok(r05Pairs.has('rb5/app.rb->rb5/rel.rb'));
    // R07 fallback assertions
    assert.ok(r05Pairs.has('r07/def.tsx->r07/b.ts'));
    assert.equal(r05Pairs.has('r07/def.tsx->r07/ghost.ts'), false);
    assert.ok(r05Pairs.has('r07/re_jsx.tsx->r07/dep.js'));
    assert.ok(r05Pairs.has('r07/re_tpl.js->r07/dep.js'));
    assert.ok(r05Pairs.has('r07/re_tpl.js->r07/after.js'));
    assert.equal(r05Pairs.has('r07/php_interp.php->r07/b.php'), false);
    assert.ok(r05Pairs.has('r07/php_paren.php->r07/b.php'));
    assert.ok(r05Pairs.has('r07/php_paren.php->r07/c.php'));
    assert.ok(r05Pairs.has('r07/cs_disp/A.cs->r07/cs_disp/Helper.cs'));
    assert.ok(r05Pairs.has('r07/cs_cmt/A.cs->r07/cs_cmt/D.cs'));
    assert.ok(r05Pairs.has('r07/py_compact/a.py->r07/py_compact/b.py'));
    assert.ok(r05Pairs.has('r07/rb_shift/a.rb->r07/rb_shift/b.rb'));
    assert.equal(r05Pairs.has('r07/rb_hdr/a.rb->r07/rb_hdr/ghost.rb'), false);
    assert.ok(r05Pairs.has('r07/rs_main/src/foo.rs->r07/rs_main/src/main.rs'));
    assert.equal(r05Pairs.has('r07/rs_main/src/foo.rs->r07/rs_main/src/lib.rs'), false);
    // R08 fallback assertions
    assert.equal(r05Pairs.has('r08/php_var/a.php->r08/php_var/b.php'), false);
    assert.equal(r05Pairs.has('r08/php_var/a.php->r08/php_var/x/b.php'), false);
    assert.ok(r05Pairs.has('r08/rs_nested/src/a/b.rs->r08/rs_nested/src/main.rs'));
    assert.equal(r05Pairs.has('r08/rs_nested/src/a/b.rs->r08/rs_nested/src/lib.rs'), false);
    assert.ok(r05Pairs.has('r08/cs_ns/C.cs->r08/cs_ns/D.cs'));
    assert.ok(r05Pairs.has('r08/py_dot/a.py->r08/py_dot/b.py'));
    assert.equal(r05Pairs.has('r08/tpl_bt/a.js->r08/tpl_bt/ghost.js'), false);
    // R09 fallback assertions
    assert.equal(r05Pairs.has('r09/php_fn/a.php->r09/php_fn/x/b.php'), false);
    assert.equal(r05Pairs.has('r09/php_fn/a.php->r09/php_fn/x/DIR/b.php'), false);
    assert.equal(r05Pairs.has('r09/php_fn/a.php->r09/php_fn/b.php'), false);
    assert.ok(r05Pairs.has('r09/rs_exact/src/a/b.rs->r09/rs_exact/src/main.rs'));
    assert.equal(r05Pairs.has('r09/rs_exact/src/a/b.rs->r09/rs_exact/src/lib.rs'), false);
    assert.ok(r05Pairs.has('r09/rs_inline/src/a/b.rs->r09/rs_inline/src/main.rs'));
    assert.ok(r05Pairs.has('r09/js_cont/a.js->r09/js_cont/bc.js'));
    // R10 fallback assertions
    assert.ok(r05Pairs.has('r10/js_u2028/a.js->r10/js_u2028/b.js'));
    assert.equal(r05Pairs.has('r10/php_hd/a.php->r10/php_hd/ghost.php'), false);
    assert.ok(r05Pairs.has('r10/php_hd/a.php->r10/php_hd/real.php'));
    assert.equal(r05Pairs.has('r10/php_file/a.php->r10/php_file/b.php'), false);
    assert.ok(r05Pairs.has('r10/rs_nonroot/src/a/b/c.rs->r10/rs_nonroot/src/a.rs'));
    assert.ok(r05Pairs.has('r10/rs_sib/src/a/b.rs->r10/rs_sib/src/main.rs'));
    assert.equal(r05Pairs.has('r10/rs_sib/src/a/b.rs->r10/rs_sib/src/a.rs'), false);
    // R11 fallback assertions
    assert.ok(r05Pairs.has('r11/js_ws/a.js->r11/js_ws/b.js'));
    assert.ok(r05Pairs.has('r11/js_ws/a.js->r11/js_ws/c.js'));
    assert.ok(r05Pairs.has('r11/js_ws/a.js->r11/js_ws/d.js'));
    assert.ok(r05Pairs.has('r11/php_num/a.php->r11/php_num/1b.php'));
    assert.equal(r05Pairs.has('r11/php_num/a.php->r11/php_num/b.php'), false);
    assert.ok(r05Pairs.has('r11/php_num/a.php->r11/php_num/c.php'));
    assert.ok(r05Pairs.has('r11/rb_cat/a.rb->r11/rb_cat/foobar.rb'));
    assert.equal(r05Pairs.has('r11/rb_cat/a.rb->r11/rb_cat/foo.rb'), false);
    assert.ok(r05Pairs.has('r11/rb_cat/a.rb->r11/rb_cat/baz1.rb'));
    assert.ok(r05Pairs.has('r11/cs_nest/C.cs->r11/cs_nest/D.cs'));
    assert.ok(r05Pairs.has('r11/jv_cmt/A.java->r11/jv_cmt/B.java'));
    // R12 fallback assertions
    assert.equal(r05Pairs.has('r12/cs_glob/A.cs->r12/cs_glob/Ghost.cs'), false);
    assert.ok(r05Pairs.has('r12/jv_pkg/A.java->r12/jv_pkg/B.java'));
    assert.equal(r05Pairs.has('r12/jv_imp/A.java->r12/jv_imp/Ghost.java'), false);
});

test('INV-LEGO-PA-05: URL normalization, attribute/raw-string comment stripping, directory index imports, and Tree-sitter PHP/Python parity', async () => {
    // 1. Mixed-encoding traversal, encoded slashes, tree dash segments, and valid .github / part..file names
    for (const badUrl of [
        'https://github.com/owner/repo/%2e./other',
        'https://github.com/owner/repo/.%2e/other',
        'git@github.com:owner/repo/%2e./other.git',
        'https://github.com/owner/repo/blob/main/sub/%2e./secret.js',
        'https://github.com/owner/repo/blob/main/dir%2f-flag.js',
        'https://github.com/owner/repo/blob/main/%2F-foo.js',
        'https://github.com/owner/repo/tree/main/-flag',
    ]) {
        const res = normalizeGitHubRepoInput(badUrl);
        assert.equal(res.invalidGitHubPath, true, `Expected rejection for ${badUrl}`);
        assert.equal(res.repoSlug, null);
    }

    const dotGithub = normalizeGitHubRepoInput('https://github.com/acme/.github');
    assert.equal(dotGithub.invalidGitHubPath, false);
    assert.equal(dotGithub.repoSlug, 'acme/.github');

    const dotsInFilename = normalizeGitHubRepoInput('https://github.com/acme/repo/blob/main/part%2e%2efile.js');
    assert.equal(dotsInFilename.invalidGitHubPath, false);
    assert.equal(dotsInFilename.hintedFile, 'part..file.js');

    // 2. Rust #[attr] / r#"..."#, PHP 8 #[Route], Go backticks, and C# @"..." strings preserve lines accurately
    const rustRawSql = auditPolyglotSource('fn query() { let q = r#"SELECT * FROM invoices"#; }', 'src/lib.rs');
    assert.ok(rustRawSql.some((f) => f.ruleId === 'polyglot-unbounded-select-all'));

    const rustAttrHttp = auditPolyglotSource(
        '#[allow(dead_code)] fn f() { let _ = reqwest::get("https://example.com"); }',
        'src/lib.rs'
    );
    assert.ok(rustAttrHttp.some((f) => f.ruleId === 'polyglot-unguarded-outbound-http'));

    const php8Attr = auditPolyglotSource(
        "<?php #[Route('/pay')] function pay() { $db = new PDO('sqlite::memory:'); }",
        'src/pay.php'
    );
    assert.ok(php8Attr.some((f) => f.ruleId === 'php-per-request-pdo-or-sql-leak'));

    const goCommented = auditPolyglotSource(
        'package main\nconst p = `C:\\`\n// http.Get("https://example.com")\n',
        'main.go'
    );
    assert.equal(goCommented.length, 0);

    const csCommented = auditPolyglotSource(
        'class S { string p = @"C:\\";\n// var c = new HttpClient();\n}',
        'S.cs'
    );
    assert.equal(csCommented.length, 0);

    // 3. Rust lifetime comment guard & JS/TS directory-index (./, ../, ./b/) resolution
    const rsLifetimeEdges = extractPolyglotDependencyEdges({
        'src/lib.rs': "fn f(x: &'static str) {} // mod ghost;\n",
        'src/ghost.rs': 'pub fn nope() {}\n',
    });
    assert.equal(rsLifetimeEdges.length, 0);

    const dirIndexEdges = extractPolyglotDependencyEdges({
        'src/sub/a.ts': "import x from './';\nimport y from '../';\nimport z from './child/';\n",
        'src/sub/index.ts': 'export const x = 1;\n',
        'src/index.ts': 'export const y = 2;\n',
        'src/sub/child/index.ts': 'export const z = 3;\n',
        'entry.js': "const r = require('.');\n",
        'index.js': 'module.exports = 1;\n',
    });
    const dirPairs = new Set(dirIndexEdges.map((e) => `${e.from}->${e.to}`));
    assert.ok(dirPairs.has('src/sub/a.ts->src/sub/index.ts'));
    assert.ok(dirPairs.has('src/sub/a.ts->src/index.ts'));
    assert.ok(dirPairs.has('src/sub/a.ts->src/sub/child/index.ts'));
    assert.ok(dirPairs.has('entry.js->index.js'));

    // 4. Tree-sitter initialized parity for PHP HTML href links & Python from-imports
    const { initTreeSitterRuntime } = await import('./treesitter.js');
    const tsInit = await initTreeSitterRuntime({
        searchRoots: [path.dirname(new URL(import.meta.url).pathname)],
    });
    assert.equal(tsInit.ok, true);

    const parityEdges = extractPolyglotDependencyEdges({
        'public/index.php': '<?php require_once "../src/db.php"; ?><a href="checkout.php">Pay</a>',
        'public/checkout.php': '<?php echo 1;',
        'src/db.php': '<?php function db() {}',
        'app.py': 'from foo import bar\n',
        'foo/__init__.py': '',
        'foo/foo.py': 'x = 1\n',
        'foo/bar.py': 'y = 2\n',
    });
    const parityPairs = new Set(parityEdges.map((e) => `${e.from}->${e.to}`));
    assert.ok(parityPairs.has('public/index.php->src/db.php'));
    assert.ok(parityPairs.has('public/index.php->public/checkout.php'));
    assert.ok(parityPairs.has('app.py->foo/bar.py'));
    assert.equal(parityPairs.has('app.py->foo/foo.py'), false);
});

test('INV-LEGO-PA-06: malformed tsData fallback, backslash URLs, SSH :22, directory-only imports, nested comments, raw strings, Ruby regex, Python package precedence, Go test isolation, and PHP comments', () => {
    // 1. Backslash traversal after host blocked; explicit SSH port 22 normalized
    const bsTrav = normalizeGitHubRepoInput('https://github.com\\owner\\repo\\..\\..\\etc\\passwd');
    assert.equal(bsTrav.invalidGitHubPath, true);
    assert.equal(bsTrav.repoSlug, null);

    const sshPort22 = normalizeGitHubRepoInput('ssh://git@github.com:22/org/repo.git');
    assert.equal(sshPort22.invalidGitHubPath, false);
    assert.equal(sshPort22.repoSlug, 'org/repo');

    // 2. Ruby // regex literal, Rust/Kotlin nested block comments, Kotlin/C# triple-quoted raw strings & @$"..."
    const rbFindings = auditPolyglotSource('parts = s.split(//); Net::HTTP.get(uri)\n', 'app.rb');
    assert.ok(rbFindings.some((f) => f.ruleId === 'polyglot-unguarded-outbound-http'));

    const ktNested = auditPolyglotSource('/* outer /* inner */ SELECT * FROM ghost */', 'A.kt');
    assert.equal(ktNested.length, 0);

    const ktTriple = auditPolyglotSource('val p = """C:\\""" // SELECT * FROM ghost', 'B.kt');
    assert.equal(ktTriple.length, 0);

    const csRaw = auditPolyglotSource('class S { string p = @$"C:\\";\n// var c = new HttpClient();\n}', 'C.cs');
    assert.equal(csRaw.length, 0);

    // 3. Directory-only imports resolve to directory index, never sibling file
    const dirOnlyEdges = extractPolyglotDependencyEdges({
        'src/sub.ts': 'export const s = 1;\n',
        'src/sub/index.ts': 'export const idx = 2;\n',
        'src/sub/a.ts': "import x from './';\n",
        'src/sub/b.js': 'export const b = 1;\n',
        'src/sub/b/index.js': 'export const bi = 2;\n',
        'src/sub/c.js': 'const z = require("./b/");\n',
    });
    const dirOnlyPairs = new Set(dirOnlyEdges.map((e) => `${e.from}->${e.to}`));
    assert.ok(dirOnlyPairs.has('src/sub/a.ts->src/sub/index.ts'));
    assert.equal(dirOnlyPairs.has('src/sub/a.ts->src/sub.ts'), false);
    assert.ok(dirOnlyPairs.has('src/sub/c.js->src/sub/b/index.js'));
    assert.equal(dirOnlyPairs.has('src/sub/c.js->src/sub/b.js'), false);

    // 4. Malformed precomputed tsData degrades cleanly without throwing; Go test isolation; Python package precedence; PHP closing tag & HTML comments
    const safeEdges = extractPolyglotDependencyEdges([
        {
            filePath: 'cmd/main_test.go',
            content: 'package main\nimport "example.com/app/pkg"\n',
            tsData: { supported: true, imports: {} },
        },
        { filePath: 'pkg/impl.go', content: 'package pkg\n' },
        { filePath: 'pkg/impl_test.go', content: 'package pkg\n' },
        { filePath: 'app.py', content: 'import mod\n' },
        { filePath: 'mod.py', content: 'x = 1\n' },
        { filePath: 'mod/__init__.py', content: 'x = 2\n' },
        {
            filePath: 'public/index.php',
            content: '<?php // note ?><a href="b.php#top">Go</a><!-- <a href="old.php">Old</a> -->',
        },
        { filePath: 'public/b.php', content: '<?php echo 1;' },
        { filePath: 'public/old.php', content: '<?php echo 2;' },
    ]);
    const safePairs = new Set(safeEdges.map((e) => `${e.from}->${e.to}`));
    assert.ok(safePairs.has('cmd/main_test.go->pkg/impl.go'));
    assert.equal(safePairs.has('cmd/main_test.go->pkg/impl_test.go'), false);
    assert.ok(safePairs.has('app.py->mod/__init__.py'));
    assert.equal(safePairs.has('app.py->mod.py'), false);
    assert.ok(safePairs.has('public/index.php->public/b.php'));
    assert.equal(safePairs.has('public/index.php->public/old.php'), false);

    // 5. PHP HTML apostrophe comment stripping, Ruby /#tag/ regex + =begin/=end, Kotlin """", shorthand owner/.git
    const phpApostrophe = auditPolyglotSource(
        "<?php echo 1; ?>\n<p>Don't miss out!</p>\n<?php\n// $id = $_GET['id'];\n/* $db = new PDO('sqlite::memory:'); */\n?>",
        'views/a.php'
    );
    assert.equal(phpApostrophe.length, 0);

    const rbRegexHash = auditPolyglotSource('s.match?(/#tag/); Net::HTTP.get(uri)\n', 'app.rb');
    assert.ok(rbRegexHash.some((f) => f.ruleId === 'polyglot-unguarded-outbound-http'));

    const rbBlock = auditPolyglotSource('=begin\nNet::HTTP.get(uri)\n=end\n', 'app.rb');
    assert.equal(rbBlock.length, 0);

    const ktExtraQuote = auditPolyglotSource('val s = """hello""""\n// SELECT * FROM ghost\n', 'A.kt');
    assert.equal(ktExtraQuote.length, 0);

    const badShortDotGit = normalizeGitHubRepoInput('owner/.git');
    assert.equal(badShortDotGit.invalidGitHubPath, true);

    // 6. R04: per-query SELECT * LIMIT check, Ruby return /#tag/, Tree-sitter Rust commented use tree
    const mixedSelects = auditPolyglotSource(
        'fn q() { let a = "SELECT * FROM a"; let b = "SELECT * FROM b LIMIT 10"; }',
        'src/q.rs'
    );
    assert.ok(mixedSelects.some((f) => f.ruleId === 'polyglot-unbounded-select-all'));

    const rbRetRe = auditPolyglotSource('return /#tag/; Net::HTTP.get(uri)\n', 'app.rb');
    assert.ok(rbRetRe.some((f) => f.ruleId === 'polyglot-unguarded-outbound-http'));

    const rsUseCommentEdges = extractPolyglotDependencyEdges({
        'src/lib.rs': 'use crate::{\n // Shared types\n model::User, db::open\n};\n',
        'src/model.rs': 'pub struct User;\n',
        'src/db.rs': 'pub fn open() {}\n',
    });
    const rsUsePairs = new Set(rsUseCommentEdges.map((e) => `${e.from}->${e.to}`));
    assert.ok(rsUsePairs.has('src/lib.rs->src/model.rs'));
    assert.ok(rsUsePairs.has('src/lib.rs->src/db.rs'));

    // 7. R05: TS import() type syntax fallback supplement, quoted SQL WHERE LIMIT, scoped Pageable, Ruby heredoc SQL & 1<<flag, Tree-sitter Rust mod tests super::*
    const tsImportTypeEdges = extractPolyglotDependencyEdges({
        'src/a.ts': "export type X = import('./b').X;\n",
        'src/b.ts': 'export type X = string;\n',
        'src/lib.rs': 'pub mod foo;\n',
        'src/foo.rs': '#[cfg(test)] mod tests { use super::*; }\n',
    });
    const tsPairs = new Set(tsImportTypeEdges.map((e) => `${e.from}->${e.to}`));
    assert.ok(tsPairs.has('src/a.ts->src/b.ts'));
    assert.equal(tsPairs.has('src/foo.rs->src/lib.rs'), false);

    const boundedQuotedSql = auditPolyglotSource(
        'public class Dao { String q = "SELECT * FROM orders WHERE status = \'open\' LIMIT 10"; }',
        'Dao.java'
    );
    assert.equal(
        boundedQuotedSql.some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        false
    );

    const unusedPageableImport = auditPolyglotSource(
        'import org.springframework.data.domain.Pageable;\npublic class Dao { String q = "SELECT * FROM orders"; }',
        'Dao.java'
    );
    assert.ok(unusedPageableImport.some((f) => f.ruleId === 'polyglot-unbounded-select-all'));

    const rbHeredocSql = auditPolyglotSource('sql = <<~SQL\nSELECT * FROM orders\nSQL\n', 'q.rb');
    assert.ok(rbHeredocSql.some((f) => f.ruleId === 'polyglot-unbounded-select-all'));

    const rbShift = auditPolyglotSource('mask = 1<<flag\nNet::HTTP.get(uri)\n', 'app.rb');
    assert.ok(rbShift.some((f) => f.ruleId === 'polyglot-unguarded-outbound-http'));

    // 8. Pre-R06: Rust lib.rs inline mod tests alongside main.rs, Java long imports + Pageable offset parity + text-block SQL
    const rsLibMainEdges = extractPolyglotDependencyEdges({
        'src/lib.rs': 'pub mod foo;\n#[cfg(test)] mod tests { use super::*; }\n',
        'src/main.rs': 'fn main() {}\n',
        'src/foo.rs': 'pub fn run() {}\n',
    });
    const rsLibMainPairs = new Set(rsLibMainEdges.map((e) => `${e.from}->${e.to}`));
    assert.ok(rsLibMainPairs.has('src/lib.rs->src/foo.rs'));
    assert.equal(rsLibMainPairs.has('src/lib.rs->src/main.rs'), false);

    const longImports = Array.from(
        { length: 20 },
        (_, idx) => `import com.example.very.long.package.name.Service${idx};`
    ).join('\n');
    const javaPageableWithLongImports = auditPolyglotSource(
        `${longImports}\nimport org.springframework.data.domain.Pageable;\npublic interface Repo {\n  @Query("SELECT * FROM orders")\n  Page<Order> findAll(Pageable pageable);\n}\n`,
        'Repo.java'
    );
    assert.equal(
        javaPageableWithLongImports.some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        false
    );

    const javaTextBlockBounded = auditPolyglotSource(
        'public class Dao { String q = """\nSELECT * FROM orders WHERE status = "open" LIMIT 10\n"""; }',
        'Dao.java'
    );
    assert.equal(
        javaTextBlockBounded.some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        false
    );

    // 9. R07 SQL clause hardening, Ruby heredoc opener comments/terminator, C# verbatim & Rust raw SQL, method-scoped Pageable, and WASM parity
    assert.equal(
        auditPolyglotSource('sql = <<~SQL # Net::HTTP.get(uri)\nSELECT 1\nSQL\n', 'a.rb').length,
        0
    );
    assert.ok(
        auditPolyglotSource('q = <<~SQL\nSELECT * FROM t\nSQL\nlimit = 1\n', 'q.rb').some(
            (f) => f.ruleId === 'polyglot-unbounded-select-all'
        )
    );
    assert.ok(
        auditPolyglotSource(
            'a = <<~SQL\n  SELECT * FROM orders\nSQL\nb = <<~SQL\n  SELECT * FROM items LIMIT 10\nSQL\n',
            'a.rb'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.equal(
        auditPolyglotSource(
            'class D { string q = @"SELECT * FROM orders WHERE status = ""open"" LIMIT 10"; }',
            'D.cs'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        false
    );
    assert.equal(
        auditPolyglotSource(
            'fn f() { let q = r#"SELECT * FROM orders WHERE status = "open" LIMIT 10"#; }',
            'a.rs'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        false
    );
    assert.ok(
        auditPolyglotSource(
            'class Q { String q = "SELECT * FROM t WHERE v = \'LIMIT\'"; }',
            'Q.java'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource(
            'class Q { String q = "SELECT * FROM t; SELECT * FROM u LIMIT 1"; }',
            'Q.java'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource(
            'class Q { String q = "SELECT * FROM t WHERE EXISTS (SELECT 1 FROM u LIMIT 1)"; }',
            'Q.java'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource(
            'interface R { @Query("SELECT * FROM t") List<T> all(); Page<T> page(Pageable p); }',
            'R.java'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );

    const wasmR07Edges = extractPolyglotDependencyEdges({
        'src/def.tsx': "type X = import('./b').X; export default <>require('./ghost')</>\n",
        'src/b.ts': 'export type X = string;\n',
        'src/ghost.ts': 'export const g = 1;\n',
        'a.php': '<?php require "sub/$dir/" . "b.php"; ?>',
        'b.php': '<?php echo 1;',
        'src/main.rs': 'mod foo; struct T; fn main() {}\n',
        'src/lib.rs': '\n',
        'src/foo.rs': '#[cfg(test)] mod tests { use super::super::T; }\n',
    });
    const wasmR07Pairs = new Set(wasmR07Edges.map((e) => `${e.from}->${e.to}`));
    assert.ok(wasmR07Pairs.has('src/def.tsx->src/b.ts'));
    assert.equal(wasmR07Pairs.has('src/def.tsx->src/ghost.ts'), false);
    assert.equal(wasmR07Pairs.has('a.php->b.php'), false);
    assert.ok(wasmR07Pairs.has('src/foo.rs->src/main.rs'));
    assert.equal(wasmR07Pairs.has('src/foo.rs->src/lib.rs'), false);

    // 10. R08 SQL quoted heredoc/nowdoc, host escape decoding, SQL comments/bind-params, multi-statement quoted ';', Kotlin Pageable, Rust nested mod a { mod b; }, PHP mid-var concat
    assert.ok(
        auditPolyglotSource("q = <<~'SQL'\n  SELECT * FROM orders\nSQL\nlimit = 1\n", 'q.rb').some(
            (f) => f.ruleId === 'polyglot-unbounded-select-all'
        )
    );
    assert.equal(
        auditPolyglotSource(
            "q = <<~'SQL'\n  SELECT * FROM orders WHERE status = 'open' LIMIT 10\nSQL\n",
            'q.rb'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        false
    );
    assert.equal(
        auditPolyglotSource(
            "<?php\n$sql = <<<'SQL'\nSELECT * FROM orders WHERE status = 'open' LIMIT 10\nSQL;\n",
            'a.php'
        ).some((f) => f.ruleId === 'php-unbounded-table-scan'),
        false
    );
    assert.equal(
        auditPolyglotSource(
            'class D { String q = "SELECT * FROM orders WHERE \\"status\\" = \'open\' LIMIT 10"; }',
            'D.java'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        false
    );
    assert.equal(
        auditPolyglotSource(
            "<?php $db->query('SELECT * FROM orders WHERE status = \\'open\\' LIMIT 10');",
            'a.php'
        ).some((f) => f.ruleId === 'php-unbounded-table-scan'),
        false
    );
    assert.ok(
        auditPolyglotSource(
            'class D { string q = @"SELECT * FROM orders WHERE ""LIMIT"" = 1"; }',
            'D.cs'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource('String q = "SELECT * FROM t /* LIMIT 1 */";', 'a.java').some(
            (f) => f.ruleId === 'polyglot-unbounded-select-all'
        )
    );
    assert.ok(
        auditPolyglotSource('String q = "SELECT * FROM t WHERE n = :limit";', 'a.java').some(
            (f) => f.ruleId === 'polyglot-unbounded-select-all'
        )
    );
    assert.equal(
        auditPolyglotSource(
            'String q = "SELECT * FROM t WHERE x=\'SELECT * FROM u\' LIMIT 1";',
            'a.java'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        false
    );
    assert.equal(
        auditPolyglotSource(
            'String q = "SELECT * FROM t LIMIT 1; SELECT * FROM u WHERE x=\';\' LIMIT 1";',
            'a.java'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        false
    );
    assert.ok(
        auditPolyglotSource(
            'interface R {\n  @Query("SELECT * FROM orders")\n  fun all(): List<Order>\n  fun page(p: Pageable): Page<Order>\n}\n',
            'R.kt'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );

    const wasmR08Edges = extractPolyglotDependencyEdges({
        'src/lib.rs': '\n',
        'src/main.rs': 'mod a { mod b; } struct T; fn main() {}\n',
        'src/a/b.rs': 'use super::super::T;\n',
        'p/a.php': '<?php require "x/" . $d . "/b.php"; ?>',
        'p/b.php': '<?php echo 1;',
        'p/x/b.php': '<?php echo 2;',
    });
    const wasmR08Pairs = new Set(wasmR08Edges.map((e) => `${e.from}->${e.to}`));
    assert.ok(wasmR08Pairs.has('src/a/b.rs->src/main.rs'));
    assert.equal(wasmR08Pairs.has('src/a/b.rs->src/lib.rs'), false);
    assert.equal(wasmR08Pairs.has('p/a.php->p/b.php'), false);
    assert.equal(wasmR08Pairs.has('p/a.php->p/x/b.php'), false);

    // 11. R09 forward SQL host-string scanner, annotation-aware Pageable, backtick identifiers, PHP nowdoc comments, Go raw backticks, Rust exact/inline-parent WASM parity
    assert.equal(
        auditPolyglotSource(
            'interface R {\n  @Query(value = "SELECT * FROM orders", nativeQuery = true)\n  fun findAll(p: Pageable): Page<Order>\n}\n',
            'R.kt'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        false
    );
    assert.equal(
        auditPolyglotSource(
            'interface R {\n  @Query(value = "SELECT * FROM orders", nativeQuery = true)\n  @Transactional(readOnly = true)\n  Page<Order> findAll(Pageable p);\n}\n',
            'R.java'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        false
    );
    assert.ok(
        auditPolyglotSource(
            'interface R {\n@Query("SELECT * FROM t")\nfun all(): List<T>\nval p: Pageable\n}\n',
            'R.kt'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource(
            'mask = 1<<flag\na = "SELECT * FROM orders"\nb = "SELECT * FROM items LIMIT 10"\n',
            'a.rb'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource(
            'val q1 = "WITH active AS (SELECT id FROM t) SELECT * FROM active"\nval q2 = "SELECT * FROM items LIMIT 10"\n',
            'Q.kt'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource('String q = "SELECT * FROM \\"t\\"";', 'D.java').some(
            (f) => f.ruleId === 'polyglot-unbounded-select-all'
        )
    );
    assert.ok(
        auditPolyglotSource(
            'String q = "SELECT * FROM t LIMIT 1; -- x\\nSELECT * FROM u";',
            'D.java'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource("<?php $q = <<<'SQL'\nSELECT * FROM t WHERE `limit` = 1\nSQL;", 'a.php').some(
            (f) => f.ruleId === 'php-unbounded-table-scan'
        )
    );
    assert.ok(
        auditPolyglotSource("<?php run(<<<'SQL'\nSELECT * FROM t\nSQL, limit: 1);", 'a.php').some(
            (f) => f.ruleId === 'php-unbounded-table-scan'
        )
    );
    assert.equal(
        auditPolyglotSource('String q = "/* SELECT * FROM t */";', 'D.java').length,
        0
    );
    assert.ok(
        auditPolyglotSource('q := `SELECT * FROM orders -- \\`\nlimit := 10\n', 'q.go').some(
            (f) => f.ruleId === 'polyglot-unbounded-select-all'
        )
    );
    assert.equal(
        auditPolyglotSource(
            "<?php\n$sql = <<<'SQL'\n-- don't scan\nSELECT * FROM orders LIMIT 10\nSQL;\n// $db = new PDO('sqlite::memory:');\n",
            'a.php'
        ).length,
        0
    );

    const wasmR09Edges = extractPolyglotDependencyEdges({
        'src/lib.rs': 'mod a { mod c; }\n',
        'src/main.rs': 'mod a { mod b; } struct T; fn main() {}\n',
        'src/a/b.rs': 'use super::super::T;\n',
        'src/a/c.rs': '\n',
        'C.cs': 'using A.B; class C { D d; }',
        'D.cs': 'namespace A./*x*/B { public class D {} }',
    });
    const wasmR09Pairs = new Set(wasmR09Edges.map((e) => `${e.from}->${e.to}`));
    assert.ok(wasmR09Pairs.has('src/a/b.rs->src/main.rs'));
    assert.equal(wasmR09Pairs.has('src/a/b.rs->src/lib.rs'), false);
    assert.ok(wasmR09Pairs.has('C.cs->D.cs'));

    // 12. R10 PHP inPhp HTML isolation, JVM-gated & annotation-gated Pageable, LIMIT ALL / -1, double-quote \' decode, Ruby opener-line sibling strings, interpolating heredoc \n, Rust non-root & sibling inline parent WASM parity, JS U+2028 WASM parity
    assert.ok(
        auditPolyglotSource(
            "<p>Don't miss out!</p>\n<?php\n$db->query(\"SELECT * FROM orders\");\n",
            'views/orders.php'
        ).some((f) => f.ruleId === 'php-unbounded-table-scan')
    );
    assert.equal(
        auditPolyglotSource(
            '<p data-example="SELECT * FROM orders">Example</p>\n<?php echo 1;\n',
            'views/doc.php'
        ).length,
        0
    );
    assert.ok(
        auditPolyglotSource('val q = "SELECT * FROM t"\nfun f(p: Pageable) {}', 'R.kt').some(
            (f) => f.ruleId === 'polyglot-unbounded-select-all'
        )
    );
    assert.ok(
        auditPolyglotSource(
            'class Repo {\n  fun all() = db.query("SELECT * FROM orders")\n  fun page(p: Pageable) = db.query("SELECT * FROM orders LIMIT 10")\n}\n',
            'Repo.kt'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource(
            'package dao\nconst allOrders = "SELECT * FROM orders"\nfunc List(p Pageable) {}\n',
            'dao.go'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource(
            'interface R { @Query("SELECT * FROM t WHERE x=:Pageable") List<T> f(@Param("Pageable") int x); }',
            'R.java'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource('String q = "SELECT * FROM t LIMIT ALL";', 'D.java').some(
            (f) => f.ruleId === 'polyglot-unbounded-select-all'
        )
    );
    assert.ok(
        auditPolyglotSource('<?php $q = "SELECT * FROM t LIMIT -1";', 'a.php').some(
            (f) => f.ruleId === 'php-unbounded-table-scan'
        )
    );
    assert.equal(
        auditPolyglotSource(
            'String q = "SELECT * FROM orders WHERE status = \\\'open\\\' LIMIT 10";',
            'D.java'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        false
    );
    assert.ok(
        auditPolyglotSource(
            'db.exec(<<~A, "SELECT * FROM orders")\n  SELECT 1\nA\n',
            'a.rb'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource('<?php $q = <<<SQL\n-- x\\nSELECT * FROM t\nSQL;', 'a.php').some(
            (f) => f.ruleId === 'php-unbounded-table-scan'
        )
    );
    assert.ok(
        auditPolyglotSource('q = <<~SQL\n-- x\\nSELECT * FROM t\nSQL\n', 'q.rb').some(
            (f) => f.ruleId === 'polyglot-unbounded-select-all'
        )
    );

    const wasmR10Edges = extractPolyglotDependencyEdges({
        'js/a.js': '// x\u2028require("./b");\n',
        'js/b.js': 'module.exports = 1;\n',
        'cs/C.cs': 'using /* /* */ A.B; class C { D d; }',
        'cs/D.cs': 'namespace A./* /* */B { public class D {} }',
        'rs1/src/lib.rs': 'mod a;\n',
        'rs1/src/a.rs': 'mod b { struct T; mod c; }\n',
        'rs1/src/a/b/c.rs': 'use super::T;\n',
        'rs2/src/lib.rs': 'mod a;\n',
        'rs2/src/a.rs': '\n',
        'rs2/src/main.rs': 'mod a { struct T; mod b; } fn main() {}\n',
        'rs2/src/a/b.rs': 'use super::T;\n',
    });
    const wasmR10Pairs = new Set(wasmR10Edges.map((e) => `${e.from}->${e.to}`));
    assert.ok(wasmR10Pairs.has('js/a.js->js/b.js'));
    assert.ok(wasmR10Pairs.has('cs/C.cs->cs/D.cs'));
    assert.ok(wasmR10Pairs.has('rs1/src/a/b/c.rs->rs1/src/a.rs'));
    assert.ok(wasmR10Pairs.has('rs2/src/a/b.rs->rs2/src/main.rs'));
    assert.equal(wasmR10Pairs.has('rs2/src/a/b.rs->rs2/src/a.rs'), false);

    // 13. R11 edge cases: Kotlin expr-body Pageable inside class & consecutive fun isolation, Java intervening stmt & int Pageable, PHP \' / \" escape preservation, HTML-wrapped PHP & HTML text isolation, PHP single vs double-quoted SQL interpolation, multi-Ruby heredocs, LIMIT-1/LIMIT(-1)/LIMIT NULL, WHERE top = 1, FETCH NEXT, Java string "double price", malformed tsData imports, Rust inline ownerDir & crate::T, Python self-import, Go image/png, PHP 1 . "b.php" & __dir__, Ruby hex & concat
    assert.equal(
        auditPolyglotSource(
            'class Repo {\n  fun page(p: Pageable) = db.query("SELECT * FROM orders")\n}\n',
            'Repo.kt'
        ).length,
        0
    );
    assert.ok(
        auditPolyglotSource(
            'fun page(p: Pageable) = db.query("SELECT * FROM orders LIMIT 10")\nfun all() = db.query("SELECT * FROM orders")\n',
            'Repo.kt'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource(
            'class Repo {\n  fun helper() {}\n  fun page(p: Pageable) = db.query("SELECT * FROM orders LIMIT 10")\n  fun all() = db.query("SELECT * FROM orders")\n}\n',
            'Repo.kt'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.equal(
        auditPolyglotSource(
            'class R { void f(Pageable p) { int x = 1; db.query("SELECT * FROM t", p); } }',
            'R.java'
        ).length,
        0
    );
    assert.ok(
        auditPolyglotSource(
            'interface R { @Query("SELECT * FROM t") List<T> f(int Pageable); }',
            'R.java'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.equal(
        auditPolyglotSource(
            '<?php $sql = "SELECT * FROM orders WHERE name = \'O\\\'Brien\' LIMIT 10";',
            'a.php'
        ).length,
        0
    );
    assert.equal(
        auditPolyglotSource(
            '<?php $sql = <<<SQL\nSELECT * FROM orders WHERE name = \'O\\\'Brien\' LIMIT 10\nSQL;\n',
            'a.php'
        ).length,
        0
    );
    assert.equal(
        auditPolyglotSource(
            '<?php $sql = <<<SQL\nSELECT * FROM orders WHERE col = "a\\"b" LIMIT 10\nSQL;\n',
            'a.php'
        ).length,
        0
    );
    assert.ok(
        auditPolyglotSource('<!-- <?php $q="SELECT * FROM t"; ?> -->', 'a.php').some(
            (f) => f.ruleId === 'php-unbounded-table-scan'
        )
    );
    assert.equal(
        auditPolyglotSource('<?php echo 1; ?><p>session_start()</p>', 'a.php').length,
        0
    );
    assert.equal(
        auditPolyglotSource("<?php $q='SELECT id FROM t WHERE id=$id';", 'a.php').length,
        0
    );
    assert.ok(
        auditPolyglotSource('<?php $q="SELECT id FROM t WHERE name=\'$name\'";', 'a.php').some(
            (f) => f.ruleId === 'php-raw-sql-interpolation'
        )
    );
    assert.ok(
        auditPolyglotSource('f(<<~A, <<~B)\nx\nA\nSELECT * FROM t\nB\n', 'a.rb').some(
            (f) => f.ruleId === 'polyglot-unbounded-select-all'
        )
    );
    for (const unlimSql of [
        '<?php $q="SELECT * FROM t LIMIT-1";',
        '<?php $q="SELECT * FROM t LIMIT(-1)";',
        '<?php $q="SELECT * FROM t LIMIT NULL";',
    ]) {
        assert.ok(
            auditPolyglotSource(unlimSql, 'a.php').some(
                (f) => f.ruleId === 'php-unbounded-table-scan'
            ),
            `Expected unbounded finding for: ${unlimSql}`
        );
    }
    assert.ok(
        auditPolyglotSource('String q = "SELECT * FROM t WHERE top = 1";', 'A.java').some(
            (f) => f.ruleId === 'polyglot-unbounded-select-all'
        )
    );
    assert.equal(
        auditPolyglotSource(
            'String q = "SELECT * FROM t ORDER BY id OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY";',
            'A.java'
        ).length,
        0
    );
    assert.equal(auditPolyglotSource('String msg = "double price";', 'A.java').length, 0);

    const r11DepEdges = extractPolyglotDependencyEdges([
        { filePath: 'badts/a.js', content: 'import "./b";', tsData: { supported: true, imports: [{}] } },
        { filePath: 'badts/b.js', content: 'export const b = 1;' },
        { filePath: 'rs3/src/lib.rs', content: 'mod a;\npub struct RootT;\n' },
        { filePath: 'rs3/src/a.rs', content: 'use crate::RootT;\npub struct T;\nmod b;\n' },
        { filePath: 'rs3/src/a/b.rs', content: 'mod c { mod d; }\n' },
        { filePath: 'rs3/src/a/b/c/d.rs', content: 'use super::super::super::T;\n' },
        { filePath: 'py1/pkg/__init__.py', content: 'X = 1\nfrom . import X\n' },
        { filePath: 'py1/pkg.py', content: 'X = 2\n' },
        { filePath: 'go1/main.go', content: 'package main\nimport _ "image/png"\n' },
        { filePath: 'go1/png/p.go', content: 'package png\n' },
        { filePath: 'cs2/C.cs', content: 'using global::A.B; class C { D d; }' },
        { filePath: 'cs2/D.cs', content: 'namespace A { namespace B { public class D {} } }' },
        { filePath: 'jv/A.java', content: 'import a./*x*/B; class A { B b; }' },
        { filePath: 'jv/B.java', content: 'package a; public class B {}' },
        { filePath: 'rb/a.rb', content: 'require_relative "foo\\x62ar"\n' },
        { filePath: 'rb/foo.rb', content: '' },
        { filePath: 'rb/foobar.rb', content: '' },
    ]);
    const r11Pairs = new Set(r11DepEdges.map((e) => `${e.from}->${e.to}`));
    assert.ok(r11Pairs.has('badts/a.js->badts/b.js'));
    assert.ok(r11Pairs.has('rs3/src/a.rs->rs3/src/lib.rs'));
    assert.ok(r11Pairs.has('rs3/src/a/b/c/d.rs->rs3/src/a.rs'));
    assert.equal(r11Pairs.has('rs3/src/a/b/c/d.rs->rs3/src/a/b.rs'), false);
    assert.equal(r11Pairs.has('py1/pkg/__init__.py->py1/pkg.py'), false);
    assert.equal(r11Pairs.has('go1/main.go->go1/png/p.go'), false);
    assert.ok(r11Pairs.has('cs2/C.cs->cs2/D.cs'));
    assert.ok(r11Pairs.has('jv/A.java->jv/B.java'));
    assert.ok(r11Pairs.has('rb/a.rb->rb/foobar.rb'));
    assert.equal(r11Pairs.has('rb/a.rb->rb/foo.rb'), false);

    // 14. R12 edge cases: parenthesized param annotations @Param/@PageableDefault, Kotlin class ctor Pageable & prev expr-body fun, multiline PHP SQL interp, LIMIT (-1)/(NULL), Kotlin nested comments & Java """ text blocks in cleanedCodeOnly, Rust self-root crate::T, empty importedNames:[""]
    assert.equal(
        auditPolyglotSource(
            'interface R { @Query("SELECT * FROM orders WHERE status = :s") Page<Order> findAll(@Param("s") String s, Pageable p); }',
            'R.java'
        ).length,
        0
    );
    assert.equal(
        auditPolyglotSource(
            'interface R { @Query("SELECT * FROM orders") Page<Order> findAll(@PageableDefault(size = 20) Pageable p); }',
            'R.java'
        ).length,
        0
    );
    assert.ok(
        auditPolyglotSource(
            'class R(val defaultP: Pageable) { fun all() = db.query("SELECT * FROM orders") }',
            'R.kt'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource(
            'class R {\n  fun page(p: Pageable) = 1\n  fun all() { db.query("SELECT * FROM t") }\n}',
            'R.kt'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource('<?php $q="SELECT id FROM t\nWHERE id=$id";', 'a.php').some(
            (f) => f.ruleId === 'php-raw-sql-interpolation'
        )
    );
    for (const spacedParenLim of [
        '<?php $q="SELECT * FROM t LIMIT (-1)";',
        '<?php $q="SELECT * FROM t LIMIT (NULL)";',
    ]) {
        assert.ok(
            auditPolyglotSource(spacedParenLim, 'a.php').some(
                (f) => f.ruleId === 'php-unbounded-table-scan'
            ),
            `Expected unbounded finding for: ${spacedParenLim}`
        );
    }
    assert.equal(
        auditPolyglotSource('/* outer /* inner */ RestTemplate */', 'A.kt').length,
        0
    );
    assert.equal(
        auditPolyglotSource(
            'class A { String doc = """\ndouble price = 1.0;\nnew HttpClient();\n"""; }',
            'A.java'
        ).length,
        0
    );
    const javaAfterTextBlock = auditPolyglotSource(
        'class A { String s = """\nhello\n"""; double price; RestTemplate t; }',
        'A.java'
    );
    assert.ok(javaAfterTextBlock.some((f) => f.ruleId === 'polyglot-float-currency-math'));
    assert.ok(javaAfterTextBlock.some((f) => f.ruleId === 'polyglot-unguarded-outbound-http'));

    const r12DepEdges = extractPolyglotDependencyEdges([
        {
            filePath: 'badimp/a.js',
            content: 'import "./b";',
            tsData: { supported: true, imports: [{ kind: 'import', specifier: '', importedNames: [''] }] },
        },
        { filePath: 'badimp/b.js', content: 'export const b = 1;' },
        {
            filePath: 'rsself/src/lib.rs',
            content: 'pub struct Foo;\n#[cfg(test)] mod tests { use crate::Foo; }\n',
        },
        {
            filePath: 'rsself/src/main.rs',
            content: 'struct Bar;\nmod b { use crate::Bar; }\nfn main() {}\n',
        },
        { filePath: 'rbsq/a.rb', content: "require_relative 'foo\\x62ar'\n" },
        { filePath: 'rbsq/foobar.rb', content: '' },
    ]);
    const r12Pairs = new Set(r12DepEdges.map((e) => `${e.from}->${e.to}`));
    assert.ok(r12Pairs.has('badimp/a.js->badimp/b.js'));
    assert.equal(r12Pairs.has('rsself/src/lib.rs->rsself/src/main.rs'), false);
    assert.equal(r12Pairs.has('rsself/src/main.rs->rsself/src/lib.rs'), false);
    assert.equal(r12Pairs.has('rbsq/a.rb->rbsq/foobar.rb'), false);

    // 15. R13 edge cases: linear-time PHP double-quoted SQL regex (no ReDoS / quote-crossing / even-backslash miss), @PageableDefault braces, @Repository class + init/val blocks, nested/commented LIMIT
    const t0 = performance.now();
    auditPolyglotSource(`<?php $q = "SELECT id FROM t WHERE x = ${'\\'.repeat(40)}`, 'redos.php');
    assert.ok(performance.now() - t0 < 50, 'PHP SQL regex must run in linear time');
    assert.equal(
        auditPolyglotSource('<?php $q = "SELECT id FROM t WHERE x = \\\\"; $x = $id;', 'esc.php').some(
            (f) => f.ruleId === 'php-raw-sql-interpolation'
        ),
        false
    );
    assert.ok(
        auditPolyglotSource(
            '<?php $q = "SELECT id FROM t WHERE x = \'\\\\$id\'";',
            'esc_interp.php'
        ).some((f) => f.ruleId === 'php-raw-sql-interpolation')
    );
    assert.equal(
        auditPolyglotSource(
            'interface R { @Query("SELECT * FROM t") Page<T> find(@PageableDefault(sort = {"id"}) Pageable p); }',
            'R.java'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all'),
        false
    );
    assert.ok(
        auditPolyglotSource(
            '@Repository class R(val p: Pageable) { fun all() = db.query("SELECT * FROM t") }',
            'R.kt'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource(
            'class R {\n  fun page(p: Pageable) = 1\n  init { db.query("SELECT * FROM orders") }\n}',
            'R.kt'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    assert.ok(
        auditPolyglotSource(
            'class R {\n  fun page(p: Pageable) = 1\n  val sql = run { db.query("SELECT * FROM orders") }\n}',
            'R.kt'
        ).some((f) => f.ruleId === 'polyglot-unbounded-select-all')
    );
    for (const badLim of [
        '<?php $q="SELECT * FROM t LIMIT ((-1))";',
        '<?php $q="SELECT * FROM t LIMIT ((NULL))";',
        '<?php $q="SELECT * FROM t LIMIT (/* rows */ -1)";',
        '<?php $q = "SELECT * FROM t LIMIT (SELECT -1) OFFSET 0";',
        '<?php $q = "SELECT * FROM t LIMIT (SELECT 1) FOR UPDATE";',
    ]) {
        assert.ok(
            auditPolyglotSource(badLim, 'lim.php').some(
                (f) => f.ruleId === 'php-unbounded-table-scan'
            ),
            `Expected unbounded finding for: ${badLim}`
        );
    }
    for (const goodLim of [
        '<?php $q = "SELECT * FROM t LIMIT (10) OFFSET 0";',
        '<?php $q = "SELECT * FROM t LIMIT :offset";',
    ]) {
        assert.equal(
            auditPolyglotSource(goodLim, 'lim_ok.php').some(
                (f) => f.ruleId === 'php-unbounded-table-scan'
            ),
            false,
            `Expected bounded query for: ${goodLim}`
        );
    }
});
