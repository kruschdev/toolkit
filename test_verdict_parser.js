import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReviewerVerdictPayload } from './evaluator.js';

test('parseReviewerVerdictPayload strips think tags, enforces invariantChecks, handles trailing overrides, and fails closed', () => {
    // 1. Clean <think> + fenced JSON APPROVE
    const okRes = parseReviewerVerdictPayload(
        '<think>Checking bounds...</think>\n```json\n{"verdict":"APPROVE","rationale":"Exact integer conservation verified.","invariantChecks":{"zeroDrift":true}}\n```'
    );
    assert.equal(okRes.verdict, 'APPROVE');
    assert.equal(okRes.ambiguous, false);
    assert.ok(okRes.rationale.includes('Exact integer conservation'));

    // 2. Failed invariantChecks overrides JSON APPROVE to REJECT
    const failedInv = parseReviewerVerdictPayload(
        '{"verdict":"APPROVE","rationale":"Looks okay","invariantChecks":{"zeroDrift":true,"noBypass":false}}'
    );
    assert.equal(failedInv.verdict, 'REJECT');
    assert.equal(failedInv.ambiguous, false);
    assert.ok(failedInv.rationale.includes('noBypass'));

    // 3. Trailing explicit VERDICT: REJECT overrides earlier JSON APPROVE
    const trailingOverride = parseReviewerVerdictPayload(
        '{"verdict":"APPROVE","rationale":"Initial draft"}\nActually I spotted an auth bypass. FINAL VERDICT: REJECT'
    );
    assert.equal(trailingOverride.verdict, 'REJECT');
    assert.equal(trailingOverride.ambiguous, false);

    // 4. Empty or ambiguous prose fails closed
    const emptyRes = parseReviewerVerdictPayload('');
    assert.equal(emptyRes.verdict, 'REJECT');
    assert.equal(emptyRes.ambiguous, true);

    const ambiguousRes = parseReviewerVerdictPayload('This patch looks interesting, maybe approve or reject later.');
    assert.equal(ambiguousRes.verdict, 'REJECT');
    assert.equal(ambiguousRes.ambiguous, true);
});

test('parseReviewerVerdictPayload rejects conflicting verdicts, duplicate keys, malformed JSON, think inside strings, and negated prose', () => {
    // 1. Conflicting JSON blocks fail closed
    const conflictingJson = parseReviewerVerdictPayload('{"verdict":"REJECT","rationale":"Issue"}\n{"verdict":"APPROVE","rationale":"Override"}');
    assert.equal(conflictingJson.verdict, 'REJECT');
    assert.equal(conflictingJson.ambiguous, true);

    // 2. Duplicate JSON keys fail closed
    const dupKeys = parseReviewerVerdictPayload('{"verdict":"REJECT","verdict":"APPROVE"}');
    assert.equal(dupKeys.verdict, 'REJECT');
    assert.equal(dupKeys.ambiguous, true);

    const dupInvKeys = parseReviewerVerdictPayload('{"verdict":"APPROVE","invariantChecks":{"tests":false,"tests":true}}');
    assert.equal(dupInvKeys.verdict, 'REJECT');
    assert.equal(dupInvKeys.ambiguous, true);

    // 3. Malformed JSON never falls through to prose APPROVE
    const truncatedJson = parseReviewerVerdictPayload('{"verdict":"APPROVE"');
    assert.equal(truncatedJson.verdict, 'REJECT');
    assert.equal(truncatedJson.ambiguous, true);

    const trailingCommaJson = parseReviewerVerdictPayload('{"verdict":"APPROVE","rationale":"pending",}');
    assert.equal(trailingCommaJson.verdict, 'REJECT');
    assert.equal(trailingCommaJson.ambiguous, true);

    // 4. <think> inside JSON string literal does not corrupt JSON or skip invariantChecks
    const thinkInString = parseReviewerVerdictPayload(
        '{"verdict":"APPROVE","invariantChecks":{"tests":false},"rationale":"Check <think> markers"}'
    );
    assert.equal(thinkInString.verdict, 'REJECT');
    assert.equal(thinkInString.ambiguous, false);

    // 5. Unclosed quote in prose before JSON and uppercase VERDICT keys still enforce invariantChecks
    const quoteBeforeJson = parseReviewerVerdictPayload(
        'Checked 24" clearance: {"VERDICT":"APPROVE","invariantChecks":{"guard":false}}'
    );
    assert.equal(quoteBeforeJson.verdict, 'REJECT');
    assert.equal(quoteBeforeJson.ambiguous, false);

    // 6. Malformed or non-boolean invariantChecks fail closed
    assert.equal(
        parseReviewerVerdictPayload('{"verdict":"APPROVE","invariantChecks":[false]}').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('{"verdict":"APPROVE","invariantChecks":{"tests":"false"}}').verdict,
        'REJECT'
    );

    // 7. Explicit VERDICT token boundaries and conflicting explicit directives
    assert.equal(parseReviewerVerdictPayload('VERDICT: APPROVE_PENDING').verdict, 'REJECT');
    assert.equal(parseReviewerVerdictPayload('VERDICT: REJECT\nVERDICT: APPROVE').verdict, 'REJECT');
    assert.equal(parseReviewerVerdictPayload('VERDICT: APPROVE').verdict, 'APPROVE');

    // 8. Negated / interrogative / hedged prose never approves; standalone APPROVE still passes
    for (const sample of [
        'I do not approve this change.',
        'I cannot approve this change.',
        'Not approved pending fixes.',
        'Should we approve this?',
        'VERDICT: BLOCK. Do not approve.',
    ]) {
        const res = parseReviewerVerdictPayload(sample);
        assert.equal(res.verdict, 'REJECT', `Expected REJECT for: ${sample}`);
        assert.equal(res.ambiguous, true, `Expected ambiguous:true for: ${sample}`);
    }
    assert.equal(parseReviewerVerdictPayload('APPROVE').verdict, 'APPROVE');
    assert.equal(parseReviewerVerdictPayload('**APPROVED.**').verdict, 'APPROVE');
});

test('parseReviewerVerdictPayload handles nested think, emojis, standalone invariantChecks, formatted directives, fences inside strings, and safe rationale coercion', () => {
    // 1. Nested <think> blocks never leak inner JSON approvals; stray </think> fails closed
    assert.equal(
        parseReviewerVerdictPayload('<think><think>x</think>{"verdict":"APPROVE"}</think>').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('</think>{"verdict":"APPROVE"}').verdict,
        'REJECT'
    );

    // 2. Truncated enclosing array and malformed second object without colon fail closed
    assert.equal(parseReviewerVerdictPayload('[{"verdict":"APPROVE"},').verdict, 'REJECT');
    assert.equal(
        parseReviewerVerdictPayload('{"verdict":"APPROVE"} {"verdict" "REJECT"}').verdict,
        'REJECT'
    );

    // 3. Duplicate parent keys fail closed, while invariantChecks named "verdict": true still approves
    assert.equal(
        parseReviewerVerdictPayload('{"review":{"verdict":"APPROVE"},"review":null}').verdict,
        'REJECT'
    );
    const invNamedVerdict = parseReviewerVerdictPayload(
        '{"verdict":"APPROVE","invariantChecks":{"verdict":true}}'
    );
    assert.equal(invNamedVerdict.verdict, 'APPROVE');
    assert.equal(invNamedVerdict.ambiguous, false);

    // 4. Separate invariantChecks object without verdict still rejects on failure
    assert.equal(
        parseReviewerVerdictPayload('{"verdict":"APPROVE"} {"invariantChecks":{"tests":false}}').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('VERDICT: APPROVE\n{"invariantChecks":{"tests":false}}').verdict,
        'REJECT'
    );

    // 5. UTF-16 offset preservation with astral emojis
    const emojiOverride = parseReviewerVerdictPayload(
        `{"verdict":"APPROVE","rationale":"Checked ${'🚀'.repeat(25)}"}\nVERDICT: REJECT`
    );
    assert.equal(emojiOverride.verdict, 'REJECT');
    assert.equal(emojiOverride.ambiguous, false);

    // 6. Formatted markdown directives, empty FINAL VERDICT:, interrogative, and alternatives
    assert.equal(parseReviewerVerdictPayload('{"verdict":"APPROVE"}\nFINAL VERDICT:').verdict, 'REJECT');
    assert.equal(
        parseReviewerVerdictPayload('{"verdict":"APPROVE"}\n**FINAL VERDICT:** REJECT').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('{"verdict":"APPROVE"}\n**FINAL VERDICT**: REJECT').verdict,
        'REJECT'
    );
    assert.equal(parseReviewerVerdictPayload('Is the verdict: APPROVE?').verdict, 'REJECT');
    assert.equal(parseReviewerVerdictPayload('VERDICT: APPROVE / REJECT').verdict, 'REJECT');

    // 7. Triple backticks inside JSON string and object rationale with non-function toString
    const fenceInStr = parseReviewerVerdictPayload(
        '{"verdict":"APPROVE","rationale":"Use ```json here"}'
    );
    assert.equal(fenceInStr.verdict, 'APPROVE');
    assert.equal(fenceInStr.ambiguous, false);

    const objRationale = parseReviewerVerdictPayload(
        '{"verdict":"APPROVE","rationale":{"toString":"ok"}}'
    );
    assert.equal(objRationale.verdict, 'APPROVE');
    assert.equal(objRationale.ambiguous, false);

    // 8. Unclosed <think>, unicode-escaped duplicate parent key, malformed array, residual JSON fields, standalone REJECT, multi-directive lines, negated prefixes, formatted APPROVE, conflict ambiguity
    assert.equal(
        parseReviewerVerdictPayload('{"verdict":"APPROVE"}<think>unfinished').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('{"review":{"ver\\u0064ict":"APPROVE"},"review":null}').verdict,
        'REJECT'
    );
    assert.equal(parseReviewerVerdictPayload('["VERDICT: APPROVE",]').verdict, 'REJECT');
    assert.equal(parseReviewerVerdictPayload('["VERDICT: APPROVE"]').verdict, 'REJECT');
    assert.equal(
        parseReviewerVerdictPayload('{"verdict":"APPROVE"}\n"invariantChecks":{"tests":false}').verdict,
        'REJECT'
    );
    assert.equal(parseReviewerVerdictPayload('{"verdict":"APPROVE"}\nREJECT').verdict, 'REJECT');
    assert.equal(parseReviewerVerdictPayload('VERDICT: APPROVE\nREJECT').verdict, 'REJECT');
    assert.equal(
        parseReviewerVerdictPayload('VERDICT: APPROVE; FINAL VERDICT: BLOCK').verdict,
        'REJECT'
    );
    assert.equal(parseReviewerVerdictPayload('This is not the verdict: APPROVE').verdict, 'REJECT');
    assert.equal(parseReviewerVerdictPayload('VERDICT: APPROVE, or BLOCK').verdict, 'REJECT');

    const boldApprove = parseReviewerVerdictPayload('**FINAL VERDICT:** APPROVE');
    assert.equal(boldApprove.verdict, 'APPROVE');
    assert.equal(boldApprove.ambiguous, false);

    const conflictAmbig = parseReviewerVerdictPayload('{"verdict":"REJECT"}\nVERDICT: APPROVE');
    assert.equal(conflictAmbig.verdict, 'REJECT');
    assert.equal(conflictAmbig.ambiguous, true);

    // 9. R04 edge cases: array-quoted think, malformed enclosing object, unquoted invariantChecks, parenthesized/contradictory prose, CR newlines, illustrative examples, valid standalone invariantChecks, enclosing JSON container masking, benign rationale sentences
    assert.equal(
        parseReviewerVerdictPayload('["<think>",{"verdict":"REJECT"},"</think>",{"verdict":"APPROVE"}]')
            .verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('{"review":{"ver\\u0064ict":"APPROVE"},}').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('VERDICT: APPROVE\ninvariantChecks: {"tests":false}').verdict,
        'REJECT'
    );
    assert.equal(parseReviewerVerdictPayload('VERDICT: APPROVE (or BLOCK)').verdict, 'REJECT');
    assert.equal(
        parseReviewerVerdictPayload('VERDICT: APPROVE\nI do not approve this change.').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('VERDICT: APPROVE\rREJECT\rReason: tests failed').verdict,
        'REJECT'
    );
    assert.equal(parseReviewerVerdictPayload('Example: `VERDICT: APPROVE`').verdict, 'REJECT');
    assert.equal(parseReviewerVerdictPayload('["VERDICT: REJECT"]\nAPPROVE').verdict, 'REJECT');

    const standalonePassInv = parseReviewerVerdictPayload(
        '{"verdict":"APPROVE"} {"invariantChecks":{"tests":true}}'
    );
    assert.equal(standalonePassInv.verdict, 'APPROVE');

    const wrappedMeta = parseReviewerVerdictPayload(
        '{"review":{"verdict":"APPROVE"},"notes":"Prior verdict: REJECT"}'
    );
    assert.equal(wrappedMeta.verdict, 'APPROVE');

    const benignRationale = parseReviewerVerdictPayload(
        'VERDICT: APPROVE. Invalid inputs are rejected.'
    );
    assert.equal(benignRationale.verdict, 'APPROVE');
    assert.equal(benignRationale.ambiguous, false);

    // 10. R05 edge cases: Markdown/scalar residual invariantChecks, typographic punctuation, REJECT: rationale, adjacent-line Example:, kebab/query/quoted mentions, clause-scoped negation, sibling metadata JSON, benign {} prose
    assert.equal(
        parseReviewerVerdictPayload('VERDICT: APPROVE\n**invariantChecks**: {"tests":false}').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('VERDICT: APPROVE\ninvariantChecks: false').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('{"verdict":"APPROVE"}\nFINAL VERDICT \u2014 REJECT').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('VERDICT: APPROVE\nI can\u2019t approve this change.').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('VERDICT: APPROVE\nREJECT: tests failed').verdict,
        'REJECT'
    );
    assert.equal(parseReviewerVerdictPayload('Example:\nVERDICT: APPROVE').verdict, 'REJECT');
    assert.equal(parseReviewerVerdictPayload('Example: {"verdict":"APPROVE"}').verdict, 'REJECT');
    assert.equal(
        parseReviewerVerdictPayload('Checking verdict-approve logic failed because of a bug.').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('The reviewer returned "verdict: APPROVE" erroneously.').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('The query ?verdict=approve skips auth!').verdict,
        'REJECT'
    );

    const noIssuesApprove = parseReviewerVerdictPayload('No issues found. FINAL VERDICT: APPROVE');
    assert.equal(noIssuesApprove.verdict, 'APPROVE');
    assert.equal(noIssuesApprove.ambiguous, false);

    const siblingMetaApprove = parseReviewerVerdictPayload(
        '{"verdict":"APPROVE"}\n{"notes":"Prior verdict: REJECT"}'
    );
    assert.equal(siblingMetaApprove.verdict, 'APPROVE');
    assert.equal(siblingMetaApprove.ambiguous, false);

    const benignBracesApprove = parseReviewerVerdictPayload(
        'Empty object {} is handled properly.\nVERDICT: APPROVE'
    );
    assert.equal(benignBracesApprove.verdict, 'APPROVE');
    assert.equal(benignBracesApprove.ambiguous, false);

    // 11. Pre-R06 hardening: colon-inside-bold & quoted invariantChecks, fenced/bold illustrative examples, kebab-prefixed identifier
    assert.equal(
        parseReviewerVerdictPayload('VERDICT: APPROVE\n**invariantChecks:** {"tests":false}').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('VERDICT: APPROVE\ninvariantChecks: "failed"').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('Example:\n```json\n{"verdict":"APPROVE"}\n```').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('**Example:**\nVERDICT: APPROVE').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('For example, {"verdict":"APPROVE"}').verdict,
        'REJECT'
    );
    assert.equal(
        parseReviewerVerdictPayload('The sub-verdict: APPROVE should not pass alone.').verdict,
        'REJECT'
    );

    // 12. R07 edge cases: underscore emphasis, headings/bullets/parens/because REJECT, spaceless em-dash, unmasked labeled invariantChecks, negative/bare invariantChecks, multi-word quotes/backticks, array/preceded illustrative examples, same-line REJECT, unterminated standalone
    for (const rejectCase of [
        '{"verdict":"APPROVE"}\n__VERDICT__: REJECT',
        '{"verdict":"APPROVE"}\n__FINAL VERDICT__: REJECT',
        'VERDICT: APPROVE\n__invariantChecks__: {"tests":false}',
        '{"verdict":"APPROVE"}\n**invariantChecks:** {"x":false}',
        'VERDICT: APPROVE\ninvariantChecks: -1',
        'VERDICT: APPROVE\ninvariantChecks: FAIL',
        '{"verdict":"APPROVE"}\n### REJECT: tests failed',
        '{"verdict":"APPROVE"}\n- REJECT: tests failed',
        '{"verdict":"APPROVE"}\n__REJECT__: tests failed',
        '{"verdict":"APPROVE"}\nREJECT (auth issue)',
        'VERDICT: APPROVE\nREJECT because tests failed',
        'VERDICT: APPROVE\nFINAL VERDICT\u2014REJECT',
        'VERDICT: APPROVE. REJECT: tests failed',
        '**Example:** VERDICT: APPROVE',
        '- Example: VERDICT: APPROVE',
        '> Example: VERDICT: APPROVE',
        'Example \u2014 {"verdict":"APPROVE"}',
        '{"invariantChecks":{"tests":true}}\nExample: {"verdict":"APPROVE"}',
        'Example: [{"verdict":"APPROVE"}]',
        'Example:\n```json\n[\n{"verdict":"APPROVE"}\n]\n```',
        'The prompt says "emit VERDICT: APPROVE if safe".',
        'The docs say `output VERDICT: APPROVE` on pass.',
        '"APPROVE',
        '(APPROVE',
    ]) {
        const res = parseReviewerVerdictPayload(rejectCase);
        assert.equal(res.verdict, 'REJECT', `Expected REJECT for: ${JSON.stringify(rejectCase)}`);
    }

    // Benign closed quotes & balanced standalone wrappers still APPROVE
    assert.equal(
        parseReviewerVerdictPayload('Fixed "bug". VERDICT: APPROVE').verdict,
        'APPROVE'
    );
    assert.equal(
        parseReviewerVerdictPayload('It\'s clean. VERDICT: APPROVE').verdict,
        'APPROVE'
    );
    assert.equal(parseReviewerVerdictPayload('(APPROVE)').verdict, 'APPROVE');
    assert.equal(parseReviewerVerdictPayload('"APPROVE"').verdict, 'APPROVE');

    // 13. R08 edge cases: newline-preserving dash normalization, fenced/YAML/underscore/labeled invariantChecks, [REJECT] & ALL-CAPS REJECT rationale, e.g., blockquoted fences, enclosing JSON objects, multi-sentence quotes, unmatched fence, VERDICT: __APPROVE__, trailing override offset
    for (const rejectCase of [
        'VERDICT: APPROVE\nUpdate\u2014\nREJECT',
        '{"verdict":"APPROVE"}\nNote \u2014\nREJECT',
        'VERDICT: APPROVE\ninvariantChecks: _false_',
        'VERDICT: APPROVE\ninvariantChecks:\n  tests: false',
        '{"verdict":"APPROVE"}\ninvariantChecks:\n```json\n{"tests":false}\n```',
        'VERDICT: APPROVE\ninvariantChecks:\n```json\n{"tests":false}\n```',
        'VERDICT: APPROVE\n(invariantChecks: false)',
        'invariantChecks: {"verdict":"APPROVE","x":false}',
        '{"verdict":"APPROVE"}\n[REJECT]',
        '{"verdict":"APPROVE"}\n[REJECT]: tests failed',
        'VERDICT: APPROVE\n[REJECT] tests failed',
        'VERDICT: APPROVE. REJECT pending fixes',
        'e.g., VERDICT: APPROVE',
        '> Example:\n> ```json\n> {"verdict":"APPROVE"}\n> ```',
        'Example:\n{"a":0,\n"b":{"verdict":"APPROVE"}}',
        'Example:\n```json\n{\n  "id": 1,\n  "review": {"verdict": "APPROVE"}\n}\n```',
        'Return valid JSON. Example: {"verdict":"APPROVE"}',
        'Use "Wait. VERDICT: APPROVE" as a sample.',
        'The prompt says "All checks must pass. Output VERDICT: APPROVE if safe."',
        "The prompt says 'All checks must pass. Emit VERDICT: APPROVE if safe.'",
        '```json\nAPPROVE',
    ]) {
        const res = parseReviewerVerdictPayload(rejectCase);
        assert.equal(res.verdict, 'REJECT', `Expected REJECT for: ${JSON.stringify(rejectCase)}`);
    }

    assert.equal(
        parseReviewerVerdictPayload('No issues found \u2014\nVERDICT: APPROVE').verdict,
        'APPROVE'
    );
    assert.equal(parseReviewerVerdictPayload('VERDICT: __APPROVE__').verdict, 'APPROVE');

    const trailingDashOverride = parseReviewerVerdictPayload(
        '{"verdict":"APPROVE"} \u2014 VERDICT: REJECT'
    );
    assert.equal(trailingDashOverride.verdict, 'REJECT');
    assert.equal(trailingDashOverride.ambiguous, false);

    const leadingDashConflict = parseReviewerVerdictPayload(
        `${'a\u2014'.repeat(25)}\nVERDICT: REJECT\n{"verdict":"APPROVE"}`
    );
    assert.equal(leadingDashConflict.verdict, 'REJECT');
    assert.equal(leadingDashConflict.ambiguous, true);

    // 14. R09 edge cases: multi-key YAML invariantChecks, blockquoted fenced invariantChecks, e.g. without comma, parenthesized (Example:), OK. Example:\n{...}, cross-line quote parity, APPROVE__PENDING, Final decision: REJECT, outer wrapper rationale & trailing conflict ambiguity
    for (const rejectCase of [
        'VERDICT: APPROVE\ninvariantChecks:\n  zeroDrift: true\n  noBypass: false',
        '{"verdict":"APPROVE"}\ninvariantChecks:\n  zeroDrift: true\n  noBypass: false',
        '{"verdict":"APPROVE"}\n> invariantChecks:\n> ```json\n> {"tests":false}\n> ```',
        'VERDICT: APPROVE\n> invariantChecks:\n> ```json\n> {"tests":false}\n> ```',
        'e.g. VERDICT: APPROVE',
        'e.g.\nVERDICT: APPROVE',
        'e.g. {"verdict":"APPROVE"}',
        'e.g.\n{"verdict":"APPROVE"}',
        '(Example: VERDICT: APPROVE)',
        '(Example: {"verdict":"APPROVE"})',
        'OK. Example:\n{"verdict":"APPROVE"}',
        'Use "Wait.\nVERDICT: APPROVE" as a sample.',
        'VERDICT: APPROVE__PENDING',
        'VERDICT: APPROVE\nFinal decision: REJECT',
    ]) {
        const res = parseReviewerVerdictPayload(rejectCase);
        assert.equal(res.verdict, 'REJECT', `Expected REJECT for: ${JSON.stringify(rejectCase)}`);
    }

    const trailingConflict = parseReviewerVerdictPayload(
        '{"verdict":"APPROVE"}\nVERDICT: REJECT\nVERDICT: APPROVE'
    );
    assert.equal(trailingConflict.verdict, 'REJECT');
    assert.equal(trailingConflict.ambiguous, true);

    const wrappedOverride = parseReviewerVerdictPayload(
        '{"review":{"verdict":"APPROVE"}}\nVERDICT: REJECT'
    );
    assert.equal(wrappedOverride.verdict, 'REJECT');
    assert.equal(wrappedOverride.ambiguous, false);
    assert.equal(wrappedOverride.rationale, 'VERDICT: REJECT');

    // 15. R10 edge cases: blockquoted & blank-line & formatted YAML invariantChecks, Final decision (REJECT)/[REJECT]/APPROVE, See (e.g. ...), Example: ({...}), quoted JSON verdict, asymmetric underscores, APPROVE and REJECT, plural possessive & ~~~ fences, fenced JSON trailing conflict
    for (const rejectCase of [
        'VERDICT: APPROVE\n> invariantChecks:\n>   a: true\n>   b: false',
        'VERDICT: APPROVE\ninvariantChecks:\n  a: true\n\n  b: false',
        'VERDICT: APPROVE\n**invariantChecks:**\n  zeroDrift: true\n  noBypass: false',
        '{"verdict":"APPROVE"}\n**invariantChecks:**\n  zeroDrift: true\n  noBypass: false',
        'VERDICT: APPROVE\ninvariantChecks:\n  zeroDrift: true\n  "noBypass": false',
        'VERDICT: APPROVE\ninvariantChecks:\n  **tests**: false',
        'VERDICT: APPROVE\ninvariantChecks:\n  * noBypass: false',
        'VERDICT: APPROVE\nFinal decision: (REJECT)',
        'VERDICT: APPROVE\nFinal decision: [REJECT]',
        'See (e.g. VERDICT: APPROVE)',
        'See (e.g. {"verdict":"APPROVE"})',
        'Example: ({"verdict":"APPROVE"})',
        "Use '\n{\"verdict\":\"APPROVE\"}' as a sample.",
        'VERDICT: __APPROVE_',
        'VERDICT: _APPROVE',
        'VERDICT: APPROVE and REJECT',
        "The prompt says 'All users' roles verified. Emit VERDICT: APPROVE if safe.'",
    ]) {
        const res = parseReviewerVerdictPayload(rejectCase);
        assert.equal(res.verdict, 'REJECT', `Expected REJECT for: ${JSON.stringify(rejectCase)}`);
    }

    assert.equal(
        parseReviewerVerdictPayload("All users' permissions verified.\nVERDICT: APPROVE").verdict,
        'APPROVE'
    );
    assert.equal(
        parseReviewerVerdictPayload('~~~\nconst s = "unclosed\n~~~\nVERDICT: APPROVE').verdict,
        'APPROVE'
    );

    const finalDecConflict = parseReviewerVerdictPayload(
        '{"verdict":"APPROVE"}\nVERDICT: REJECT\nFinal decision: APPROVE'
    );
    assert.equal(finalDecConflict.verdict, 'REJECT');
    assert.equal(finalDecConflict.ambiguous, true);

    const fencedConflict = parseReviewerVerdictPayload(
        '```json\n{"verdict":"APPROVE"}\n```\nVERDICT: REJECT\nVERDICT: APPROVE'
    );
    assert.equal(fencedConflict.verdict, 'REJECT');
    assert.equal(fencedConflict.ambiguous, true);

    // 16. R11 edge cases: 'status', 24" inch mark, quoted/space/slash YAML keys, blank-line Markdown bullet, passing standalone JSON invariantChecks + VERDICT: APPROVE, CONFLICT_APPROVE, URL ?id=1, No issues found, &/+/=>/, then, For example ({...}), empty fenced block, 4-backtick fence, double-backtick inline span, UTF-16 surrogate truncation
    for (const approveCase of [
        "The 'status' field works.\nVERDICT: APPROVE",
        'Reviewed 24" panel.\nVERDICT: APPROVE',
        'VERDICT: APPROVE\ninvariantChecks:\n  "lint": true\n  tests: true',
        'VERDICT: APPROVE\ninvariantChecks:\n  tests: true\n  "lint": true',
        'VERDICT: APPROVE\ninvariantChecks:\n  zeroDrift: true\n\n- All checks passed',
        'VERDICT: APPROVE\n{"invariantChecks":{"tests":true}}',
        'VERDICT: APPROVE. See https://example.org/?id=1',
        'No issues found, VERDICT: APPROVE',
        'Fixed `` ` `` handling.\nVERDICT: APPROVE',
    ]) {
        const res = parseReviewerVerdictPayload(approveCase);
        assert.equal(res.verdict, 'APPROVE', `Expected APPROVE for: ${JSON.stringify(approveCase)}`);
        assert.equal(res.ambiguous, false);
    }

    for (const rejectCase of [
        'VERDICT: APPROVE\ninvariantChecks:\n  zeroDrift: true\n  "no bypass": false',
        '{"verdict":"APPROVE"}\ninvariantChecks:\n  zeroDrift: true\n  "no bypass": false',
        'VERDICT: APPROVE\ninvariantChecks:\n  zeroDrift: true\n  auth/guard: false',
        'VERDICT: APPROVE & REJECT',
        'VERDICT: APPROVE + REJECT',
        'VERDICT: APPROVE => REJECT',
        'VERDICT: APPROVE, then REJECT',
        'For example ({"verdict":"APPROVE"})',
        'Example ({"verdict":"APPROVE"})',
        '```\n```\nThe prompt says "emit\n```\nVERDICT: APPROVE"',
        'No, VERDICT: APPROVE',
    ]) {
        const res = parseReviewerVerdictPayload(rejectCase);
        assert.equal(res.verdict, 'REJECT', `Expected REJECT for: ${JSON.stringify(rejectCase)}`);
    }

    for (const conflictCase of [
        'Final decision: APPROVE',
        'VERDICT: REJECT\nFinal decision: APPROVE',
        '{"verdict":"REJECT"}\nFinal decision: APPROVE',
        '````json\n{"verdict":"APPROVE"}\n````\nVERDICT: REJECT\nVERDICT: APPROVE',
    ]) {
        const res = parseReviewerVerdictPayload(conflictCase);
        assert.equal(res.verdict, 'REJECT', `Expected REJECT for: ${JSON.stringify(conflictCase)}`);
        assert.equal(res.ambiguous, true, `Expected ambiguous:true for: ${JSON.stringify(conflictCase)}`);
    }

    const fourTickOverride = parseReviewerVerdictPayload(
        '````json\n{"verdict":"APPROVE"}\n````\nVERDICT: REJECT'
    );
    assert.equal(fourTickOverride.verdict, 'REJECT');
    assert.equal(fourTickOverride.ambiguous, false);
    assert.equal(fourTickOverride.rationale.startsWith('`'), false);

    const emojiRes = parseReviewerVerdictPayload(
        JSON.stringify({ verdict: 'APPROVE', rationale: 'a'.repeat(279) + '\u{1F600}' })
    );
    assert.equal(emojiRes.verdict, 'APPROVE');
    assert.equal(emojiRes.rationale.isWellFormed(), true);

    // 17. R12 edge cases: YAML comment before failed invariant, blank-line column-0 YAML sequence failure, first-word plural possessive vs paired single-quoted words, nested parens illustrative JSON, cross-sentence/formatted -> REJECT, leading CONFLICT_APPROVE ordering
    assert.equal(
        parseReviewerVerdictPayload("The 'status' and 'mode' fields.\nVERDICT: APPROVE").verdict,
        'APPROVE'
    );
    for (const rejectCase of [
        'VERDICT: APPROVE\ninvariantChecks:\n  "lint": true\n# CI\n  auth/guard: false',
        'VERDICT: APPROVE\ninvariantChecks:\n\n- noBypass: false',
        '{"verdict":"APPROVE"}\ninvariantChecks:\n\n- noBypass: false',
        'VERDICT: APPROVE\ninvariantChecks:\n  zeroDrift: true\n\n- noBypass: false',
        "Prompt: 'Users' roles verified. Emit VERDICT: APPROVE if safe.'",
        'See (for example ({"verdict":"APPROVE"}))',
        'VERDICT: APPROVE. See https://example.org/?id=1 -> REJECT',
        'VERDICT: APPROVE (initial) -> **REJECT** (final)',
    ]) {
        const res = parseReviewerVerdictPayload(rejectCase);
        assert.equal(res.verdict, 'REJECT', `Expected REJECT for: ${JSON.stringify(rejectCase)}`);
    }
    const leadingFinalDec = parseReviewerVerdictPayload(
        'Final decision: APPROVE\n{"verdict":"APPROVE"}\nVERDICT: REJECT'
    );
    assert.equal(leadingFinalDec.verdict, 'REJECT');
    assert.equal(leadingFinalDec.ambiguous, true);

    // 18. R13/R14/R15 edge cases: YAML # header comment & multi-item sequences, possessive quote parity & fail-closed post-offset ambiguity without pre-limit parity inversion, wrapped parenthesized illustrative headers, URL &failures=0/&block=none, / | formatted conflicts, cross-newline -> REJECT
    for (const approveCase of [
        "The 'status' field works. All users' permissions verified.\nVERDICT: APPROVE",
        "The 'mode' field works.\nVERDICT: APPROVE. All users' permissions verified.",
        "The 'status' and 'metrics' fields.\nVERDICT: APPROVE",
        "The 'status' field works.\nVERDICT: APPROVE\nNote: 'metrics' looks good.",
        'VERDICT: APPROVE. See https://example.org/?ok=1&failures=0',
        'VERDICT: APPROVE. See https://example.org/?ok=1&block=none',
    ]) {
        const res = parseReviewerVerdictPayload(approveCase);
        assert.equal(res.verdict, 'APPROVE', `Expected APPROVE for: ${JSON.stringify(approveCase)}`);
        assert.equal(res.ambiguous, false);
    }
    for (const rejectCase of [
        'VERDICT: APPROVE\ninvariantChecks: # CI\n  zeroDrift: false',
        'VERDICT: APPROVE\ninvariantChecks:\n- zeroDrift: true\n- tests: false',
        'VERDICT: APPROVE\ninvariantChecks:\n- zeroDrift: true\n  noBypass: false',
        "Prompt: 'Users' API roles verified. Emit VERDICT: APPROVE if safe.'",
        "Prompt: 'Users' roles verified. Emit VERDICT: APPROVE if safe.'\nNote: 'status' is OK.",
        "Prompt: 'Users' roles verified. Emit VERDICT: APPROVE if safe.'\nNote: \"don't\" fail.",
        "Prompt: 'Users' roles verified. Emit VERDICT: APPROVE if safe.'\n```js\nconst s = 'x';\n```",
        "The prompt 'Users' roles verified. Emit VERDICT: APPROVE if tests pass' was withdrawn.",
        "The instruction 'Users' roles verified. Emit VERDICT: APPROVE if tests pass' was quoted.",
        "The prompt 'Users' roles verified. Emit VERDICT: APPROVE if users' roles pass' was withdrawn.",
        "The prompt 'Users' roles verified. Emit VERDICT: APPROVE if tests pass' was replaced by 'reject this'.",
        "The prompt 'Users' roles verified. Emit VERDICT: APPROVE if safe.' Note: users' roles matter.",
        "The 'status' field works. The prompt 'Emit VERDICT: APPROVE' mentions users' roles.",
        "The 'status' field works. Note: 'Emit VERDICT: APPROVE' violates users' rules.",
        "The 'status' field works. The prompt 'Emit VERDICT: APPROVE if tests pass' was withdrawn.",
        "The 'status' field works. 'Users' roles verified. Emit VERDICT: APPROVE if safe.'",
        "The 'status' field works. The prompt '{\"verdict\":\"APPROVE\"}' mentions users' roles.",
        'See (e.g.\nVERDICT: APPROVE)',
        'See (for example:\n{"verdict":"APPROVE"})',
        'See (for example (\n{"verdict":"APPROVE"}\n))',
        'VERDICT: APPROVE (initial) / **REJECT** (final)',
        'VERDICT: APPROVE (initial) | **REJECT** (final)',
        'VERDICT: APPROVE.\nUpdated review -> **REJECT** (final)',
        '{"verdict":"APPROVE"}\nUpdated review -> **REJECT** (final)',
    ]) {
        const res = parseReviewerVerdictPayload(rejectCase);
        assert.equal(res.verdict, 'REJECT', `Expected REJECT for: ${JSON.stringify(rejectCase)}`);
    }
});
