import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeOutboundText, sanitizeOutboundProse } from './security.js';

test('INV-LEGO-13: assertSafeOutboundText blocks private IPs, internal hosts, local paths, secrets, token echoes, forbidden terms, and em-dashes', () => {
    assert.equal(assertSafeOutboundText('Clean release summary for v1.0.0.').ok, true);

    const lanIp = ['192', '168', '1', '55'].join('.');
    const meshIp = ['100', '65', '10', '20'].join('.');
    const userPath = ['', 'home', 'alice', 'repo', 'app.js'].join('/');

    assert.equal(assertSafeOutboundText(`Reachable at ${lanIp}:8080`).error.code, 'OUTBOUND_PRIVATE_IP');
    assert.equal(assertSafeOutboundText(`Mesh peer ${meshIp} online`).error.code, 'OUTBOUND_PRIVATE_IP');
    assert.equal(assertSafeOutboundText('Loopback ::1 listener').error.code, 'OUTBOUND_PRIVATE_IP');
    assert.equal(assertSafeOutboundText('Host buildbox.local active').error.code, 'OUTBOUND_INTERNAL_HOST');
    assert.equal(assertSafeOutboundText(`File ${userPath}`).error.code, 'OUTBOUND_LOCAL_PATH');

    const fakeOpenAiKey = `sk-${'a1b2c3d4'.repeat(3)}`;
    assert.equal(assertSafeOutboundText(`token=${fakeOpenAiKey}`).error.code, 'OUTBOUND_SECRET_PATTERN');

    const fakeBearer = 'tok_secret_value_123456';
    assert.equal(
        assertSafeOutboundText(`leaked ${fakeBearer}`, { knownTokens: [fakeBearer] }).error.code,
        'OUTBOUND_TOKEN_ECHO'
    );
    assert.equal(
        assertSafeOutboundText(`leaked ${fakeBearer}`, [fakeBearer]).error.code,
        'OUTBOUND_TOKEN_ECHO'
    );

    assert.equal(
        assertSafeOutboundText('Mentions SecretCodename internally', {
            forbiddenPatterns: [/secretcodename/i],
        }).error.code,
        'OUTBOUND_FORBIDDEN_TERM'
    );

    assert.equal(assertSafeOutboundText('Uses an em\u2014dash').error.code, 'OUTBOUND_EM_DASH');
    assert.equal(
        assertSafeOutboundText('Uses an em\u2014dash', { forbidEmDash: false }).ok,
        true
    );
});

test('INV-LEGO-13: sanitizeOutboundProse scrubs sensitive data, normalizes dashes, redacts custom terms, and clamps length', () => {
    const privIp = ['10', '0', '0', '5'].join('.');
    const localApp = ['', 'home', 'alice', 'app'].join('/');
    const dirty = `Build on node.local (${privIp}) at ${localApp} \u2014 SecretCodename passed`;
    const clean = sanitizeOutboundProse(dirty, {
        maxChars: 120,
        forbiddenPatterns: ['SecretCodename'],
    });
    assert.ok(!clean.includes(privIp));
    assert.ok(!clean.includes('node.local'));
    assert.ok(!clean.includes(localApp));
    assert.ok(!clean.includes('\u2014'));
    assert.ok(!clean.includes('SecretCodename'));
    assert.ok(clean.length <= 120);
    assert.equal(assertSafeOutboundText(clean, { forbiddenPatterns: ['SecretCodename'] }).ok, true);
});

test('INV-LEGO-13: outbound validator and sanitizer agree on validated IPs, terminal internal hosts, URL paths, key=value paths, and PEM headers', () => {
    // 1. Invalid IPv4 / IPv6 syntax is neither blocked nor redacted
    const invalidV4 = `Release ${['10', '0', '301', '1'].join('.')} complete`;
    assert.equal(assertSafeOutboundText(invalidV4).ok, true);
    assert.equal(sanitizeOutboundProse(invalidV4), invalidV4);

    const invalidV6 = 'Release fe80: complete';
    assert.equal(assertSafeOutboundText(invalidV6).ok, true);
    assert.equal(sanitizeOutboundProse(invalidV6), invalidV6);

    // 2. Public URL paths and intermediate .internal. DNS labels are preserved
    const publicDocsUrl = 'See https://docs.example.org/users/guide and https://api.internal.example.com/v1';
    assert.equal(assertSafeOutboundText(publicDocsUrl).ok, true);
    assert.equal(sanitizeOutboundProse(publicDocsUrl), publicDocsUrl);

    // 3. Key=value and file:// local paths & IPv6 literals are blocked and scrubbed without eating punctuation
    const kvLocalPath = `path=${['', 'home', 'alice', 'secret.env'].join('/')}`;
    const fileUriPath = `file://${['', 'home', 'alice', 'secret.env'].join('/')}`;
    const sudoersPath = `See ${['', 'etc', 'sudoers'].join('/')}`;
    const kvLoopback = 'ip=::1 and host=fe80::1';
    const quotedUla = 'Running on "fd00::1" and (fd00::2).';

    for (const sample of [kvLocalPath, fileUriPath, sudoersPath, kvLoopback, quotedUla]) {
        assert.equal(assertSafeOutboundText(sample).ok, false, `Expected block for: ${sample}`);
        const scrubbed = sanitizeOutboundProse(sample);
        assert.equal(
            assertSafeOutboundText(scrubbed).ok,
            true,
            `Expected scrubbed output to pass validator: ${scrubbed}`
        );
    }

    // Punctuation around IPv6 is preserved
    assert.equal(sanitizeOutboundProse('Running on "fd00::1".'), 'Running on "[redacted-ipv6]".');
    assert.equal(sanitizeOutboundProse('(fd00::1)'), '([redacted-ipv6])');

    // 4. Truncated PEM private key header is scrubbed so output passes validator
    const truncPem = `${'-----BEGIN RSA '}PRIVATE KEY-----\nMIIEplaceholderBase64Line`;
    assert.equal(assertSafeOutboundText(truncPem).error.code, 'OUTBOUND_SECRET_PATTERN');
    const scrubbedPem = sanitizeOutboundProse(truncPem);
    assert.equal(assertSafeOutboundText(scrubbedPem).ok, true);

    // 5. Sticky regex flag (y) in forbiddenPatterns is normalized safely
    const stickyPattern = /CodenameX/y;
    assert.equal(
        assertSafeOutboundText('Prefix CodenameX suffix', { forbiddenPatterns: [stickyPattern] }).error.code,
        'OUTBOUND_FORBIDDEN_TERM'
    );
    const cleanedSticky = sanitizeOutboundProse('Prefix CodenameX suffix', {
        forbiddenPatterns: [stickyPattern],
    });
    assert.ok(!cleanedSticky.includes('CodenameX'));

    // 6. Sentence-ending periods on private IPv4 and /etc/shadow are blocked and scrubbed cleanly
    const sentV4 = `Listening on ${['10', '0', '0', '5'].join('.')}.`;
    assert.equal(assertSafeOutboundText(sentV4).error.code, 'OUTBOUND_PRIVATE_IP');
    assert.equal(sanitizeOutboundProse(sentV4), 'Listening on [redacted-ip].');

    const sentShadow = `Read ${['', 'etc', 'shadow'].join('/')}.`;
    assert.equal(assertSafeOutboundText(sentShadow).error.code, 'OUTBOUND_LOCAL_PATH');
    assert.equal(sanitizeOutboundProse(sentShadow), 'Read [redacted-path].');

    // 7. Rust/C++ :: scope operators and bracketed public IPv6 URLs are preserved untouched
    const rustScope = 'Use tokio::spawn and String::new() in Rust.';
    assert.equal(assertSafeOutboundText(rustScope).ok, true);
    assert.equal(sanitizeOutboundProse(rustScope), rustScope);

    const publicV6Url = 'See https://[2606:4700:4700::1111]/users/guide';
    assert.equal(assertSafeOutboundText(publicV6Url).ok, true);
    assert.equal(sanitizeOutboundProse(publicV6Url), publicV6Url);

    // 8. Encoded file:// URI path is redacted completely
    const encodedFileUri = `file://${['', 'Users', 'Alice%20Smith', 'report.txt'].join('/')}`;
    assert.equal(assertSafeOutboundText(encodedFileUri).error.code, 'OUTBOUND_LOCAL_PATH');
    assert.equal(sanitizeOutboundProse(encodedFileUri), '[redacted-path]');

    // 9. Truncation and post-scrub convergence prevent newly-formed hosts/secrets from escaping
    const truncHost = sanitizeOutboundProse('api.internal.example.com', { maxChars: 12 });
    assert.ok(truncHost.length <= 12);
    assert.equal(assertSafeOutboundText(truncHost).ok, true);

    const postForbidden = sanitizeOutboundProse('api.internal.example.org', {
        forbiddenPatterns: ['example.org'],
    });
    assert.equal(
        assertSafeOutboundText(postForbidden, { forbiddenPatterns: ['example.org'] }).ok,
        true
    );

    const dashExposedKey = sanitizeOutboundProse(`sk\u2014proj\u2014${'12345678'.repeat(2)}`);
    assert.equal(assertSafeOutboundText(dashExposedKey).ok, true);

    // 10. Trailing prose colons on private IPv6, balanced parens in URLs, IPv6-embedded IPv4, file://localhost, /etc/sudoers.d
    assert.equal(assertSafeOutboundText('Peer fd00::1: healthy').error.code, 'OUTBOUND_PRIVATE_IP');
    assert.equal(sanitizeOutboundProse('Peer fd00::1: healthy'), 'Peer [redacted-ipv6]: healthy');
    assert.equal(assertSafeOutboundText('Peer ::1: healthy').error.code, 'OUTBOUND_PRIVATE_IP');
    assert.equal(sanitizeOutboundProse('Peer ::1: healthy'), 'Peer [redacted-ipv6]: healthy');

    const parenUrl = 'https://docs.example.org/releases(v2)/users/guide';
    assert.equal(assertSafeOutboundText(parenUrl).ok, true);
    assert.equal(sanitizeOutboundProse(parenUrl), parenUrl);

    const docV6Embedded = `https://[2001:db8::${['10', '0', '0', '1'].join('.')}]/users/guide`;
    assert.equal(assertSafeOutboundText(docV6Embedded).ok, true);
    assert.equal(sanitizeOutboundProse(docV6Embedded), docV6Embedded);

    const localhostFileUri = `file://localhost${['', 'home', 'alice', 'secret.env'].join('/')}`;
    assert.equal(assertSafeOutboundText(localhostFileUri).error.code, 'OUTBOUND_LOCAL_PATH');
    assert.equal(assertSafeOutboundText(sanitizeOutboundProse(localhostFileUri)).ok, true);

    const sudoersSub = `Check ${['', 'etc', 'sudoers.d', 'alice'].join('/')}`;
    assert.equal(assertSafeOutboundText(sudoersSub).error.code, 'OUTBOUND_LOCAL_PATH');
    assert.equal(sanitizeOutboundProse(sudoersSub), 'Check [redacted-path]');

    // 11. R04 edge cases: nested balanced URL parens, ::1.2.3.4 public IPv6 vs IPv4-compatible/SIIT/NAT64 private IPv6, /etc/shadow-, bracketed local path
    const nestedParenUrl = 'https://docs.example.org/releases(v2(beta))/users/guide';
    assert.equal(assertSafeOutboundText(nestedParenUrl).ok, true);
    assert.equal(sanitizeOutboundProse(nestedParenUrl), nestedParenUrl);

    const publicCompat = 'https://[::1.2.3.4]/users/guide';
    assert.equal(assertSafeOutboundText(publicCompat).ok, true);
    assert.equal(sanitizeOutboundProse(publicCompat), publicCompat);

    for (const privV6 of [
        `Reachable at ::${['127', '0', '0', '1'].join('.')}`,
        `Reachable at ::${['10', '0', '0', '5'].join('.')}`,
        `https://[::ffff:0:${['10', '0', '0', '1'].join('.')}]/api`,
        `https://[64:ff9b::${['10', '0', '0', '1'].join('.')}]/api`,
        'https://[::7f00:1]/api',
    ]) {
        assert.equal(assertSafeOutboundText(privV6).error.code, 'OUTBOUND_PRIVATE_IP');
        assert.equal(assertSafeOutboundText(sanitizeOutboundProse(privV6)).ok, true);
    }

    const shadowBak = `See ${['', 'etc', 'shadow-'].join('/')}`;
    assert.equal(assertSafeOutboundText(shadowBak).error.code, 'OUTBOUND_LOCAL_PATH');
    assert.equal(sanitizeOutboundProse(shadowBak), 'See [redacted-path]');

    const bracketPath = `See [${['', 'home', 'alice', 'app.js'].join('/')}]`;
    assert.equal(sanitizeOutboundProse(bracketPath), 'See [[redacted-path]]');

    // 12. R05 edge cases: URL query array brackets, dual-stack ::ffff:private:port, ::private-v4:port, RFC 8215 NAT64
    const queryBracketUrl = 'https://docs.example.org/?filter[]=a&next=/users/guide';
    assert.equal(assertSafeOutboundText(queryBracketUrl).ok, true);
    assert.equal(sanitizeOutboundProse(queryBracketUrl), queryBracketUrl);

    for (const dualStack of [
        `Client ::ffff:${['127', '0', '0', '1'].join('.')}:3000 connected`,
        `Client ::ffff:${['192', '168', '1', '55'].join('.')}:8080 connected`,
        `Client ::${['10', '0', '0', '1'].join('.')}:8080 connected`,
        `host 64:ff9b:1::${['10', '0', '0', '1'].join('.')} end`,
    ]) {
        assert.equal(assertSafeOutboundText(dualStack).error.code, 'OUTBOUND_PRIVATE_IP');
        const scrubbed = sanitizeOutboundProse(dualStack);
        assert.equal(assertSafeOutboundText(scrubbed).ok, true, `Expected safe: ${scrubbed}`);
        assert.ok(!scrubbed.includes('.0.0.1'));
    }

    // 13. R07 edge cases: 5-digit ports and colon-word tokens after private IPv6, redacted authority URL path scrubbing
    for (const privV6Suffix of [
        `Listening on ::1:${11434}`,
        `Listening on ${['fd00', '', '1'].join(':')}:${18080}`,
        `Listening on ${['fd7a', '115c', 'a1e0', '', '1'].join(':')}:${18080}`,
        `Peer ${['fd00', '', '1'].join(':')}:connected`,
        'Peer ::1:down',
    ]) {
        assert.equal(
            assertSafeOutboundText(privV6Suffix).error.code,
            'OUTBOUND_PRIVATE_IP',
            `Expected OUTBOUND_PRIVATE_IP for: ${privV6Suffix}`
        );
        const scrubbed = sanitizeOutboundProse(privV6Suffix);
        assert.equal(assertSafeOutboundText(scrubbed).ok, true, `Expected safe: ${scrubbed}`);
        assert.ok(scrubbed.includes('[redacted-ipv6]'));
    }

    const privIpUrlWithPath = `https://${['10', '0', '0', '1'].join('.')}${['', 'home', 'alice', 'secret.env'].join('/')}`;
    const scrubbedIpUrl = sanitizeOutboundProse(privIpUrlWithPath);
    assert.equal(assertSafeOutboundText(scrubbedIpUrl).ok, true);
    assert.equal(scrubbedIpUrl.includes('alice'), false);

    const internalHostUrlWithPath = `http://buildbox.local${['', 'home', 'alice', 'secret.env'].join('/')}`;
    const scrubbedHostUrl = sanitizeOutboundProse(internalHostUrlWithPath);
    assert.equal(assertSafeOutboundText(scrubbedHostUrl).ok, true);
    assert.equal(scrubbedHostUrl.includes('alice'), false);

    const alreadyRedactedPathUrl = `https://[redacted-ip]${['', 'home', 'alice', 'secret.env'].join('/')}`;
    assert.equal(assertSafeOutboundText(alreadyRedactedPathUrl).error.code, 'OUTBOUND_LOCAL_PATH');

    // 14. R08 edge cases: :port and user@ URL path scrubbing, invalid bracketed authority [abc], :::8080 & 8-hextet IPv6:8080
    const privPath = ['', 'home', 'alice', 'secret.env'].join('/');
    for (const leakyUrl of [
        `https://${['10', '0', '0', '1'].join('.')}:8080${privPath}`,
        `http://buildbox.local:3000${privPath}`,
        `https://box.local:443${['', 'home', 'a'].join('/')}`,
        `http://[::1]:18080${privPath}`,
        `ssh://alice@${['10', '0', '0', '1'].join('.')}${privPath}`,
    ]) {
        const cleaned = sanitizeOutboundProse(leakyUrl);
        assert.equal(assertSafeOutboundText(cleaned).ok, true, `Expected safe: ${cleaned}`);
        assert.equal(cleaned.includes('/home/'), false, `Leaked path in: ${cleaned}`);
    }
    for (const badAuthPath of [
        `https://[redacted-ip]:8080${privPath}`,
        `https://[redacted-host]:443${['', 'home', 'a'].join('/')}`,
        `https://user@[redacted-ip]${privPath}`,
        `https://[abc]${['', 'home', 'a'].join('/')}`,
    ]) {
        assert.equal(
            assertSafeOutboundText(badAuthPath).error.code,
            'OUTBOUND_LOCAL_PATH',
            `Expected OUTBOUND_LOCAL_PATH for: ${badAuthPath}`
        );
    }
    for (const v6Port of [
        'Listening on :::8080',
        `Listening on ${['fd00', '0', '0', '0', '0', '0', '0', '1'].join(':')}:8080`,
        `Listening on ${['0', '0', '0', '0', '0', '0', '0', '1'].join(':')}:8080`,
    ]) {
        assert.equal(assertSafeOutboundText(v6Port).error.code, 'OUTBOUND_PRIVATE_IP');
        const cleaned = sanitizeOutboundProse(v6Port);
        assert.equal(assertSafeOutboundText(cleaned).ok, true);
        assert.ok(cleaned.includes('[redacted-ipv6]'));
    }
    assert.equal(
        assertSafeOutboundText('https://docs.example.org:443/users/guide').ok,
        true
    );

    // 15. R09 edge cases: delimiter-terminated host URLs + local path, localhost / *.localhost, fd00:::8080 / fe80:::8080
    for (const delimPath of [
        `(https://docs.example.org)${privPath}`,
        `[docs](https://docs.example.org)${privPath}`,
        `https://docs.example.org,${privPath}`,
        `http://localhost:8080${['', 'etc', 'shadow'].join('/')}`,
        `ssh://alice@localhost${privPath}`,
        `https://example.org:abc${['', 'home', 'a'].join('/')}`,
        `https://[2606:4700::1111]:65536${['', 'home', 'a'].join('/')}`,
        `https://a@@example.org${['', 'home', 'a'].join('/')}`,
    ]) {
        assert.equal(
            assertSafeOutboundText(delimPath).error.code,
            'OUTBOUND_LOCAL_PATH',
            `Expected OUTBOUND_LOCAL_PATH for: ${delimPath}`
        );
        const scrubbed = sanitizeOutboundProse(delimPath);
        assert.equal(assertSafeOutboundText(scrubbed).ok, true, `Expected safe: ${scrubbed}`);
        assert.equal(scrubbed.includes('/home/'), false);
        assert.equal(scrubbed.includes('/etc/shadow'), false);
    }
    for (const compV6Port of [
        `Listening on ${['fd00', '', ''].join(':')}:8080`,
        `Listening on ${['fe80', '', ''].join(':')}:8080`,
    ]) {
        assert.equal(assertSafeOutboundText(compV6Port).error.code, 'OUTBOUND_PRIVATE_IP');
        const scrubbed = sanitizeOutboundProse(compV6Port);
        assert.equal(assertSafeOutboundText(scrubbed).ok, true);
        assert.ok(scrubbed.includes('[redacted-ipv6]'));
    }

    // 16. R10 edge cases: 7-group trailing-:: & compressed :port IPv6, single-label & obfuscated IPv4 URLs, trailing FQDN dot, truncated encrypted PEM
    for (const v6Edge of [
        `Host ${['fd00', '1', '2', '3', '4', '5', '6', '', ''].join(':')}`,
        `Host ${['fe80', '1', '2', '3', '4', '5', '6', '', ''].join(':')}`,
        `[${['fd00', '1', '2', '3', '4', '5', '6', '', ''].join(':')}]:8080`,
        `Host ${['fd00', '1', '2', '3', '4', '5', '6', '', ''].join(':')}:8080`,
        `Host ${['fd00', '1', '2', '3', '4', '5', '', '1'].join(':')}:8080`,
    ]) {
        assert.equal(
            assertSafeOutboundText(v6Edge).error.code,
            'OUTBOUND_PRIVATE_IP',
            `Expected OUTBOUND_PRIVATE_IP for: ${v6Edge}`
        );
        const scrubbed = sanitizeOutboundProse(v6Edge);
        assert.equal(assertSafeOutboundText(scrubbed).ok, true, `Expected safe: ${scrubbed}`);
        assert.ok(scrubbed.includes('[redacted-ipv6]'));
    }
    for (const nonPublicUrl of [
        `ssh://devbox${privPath}`,
        `http://nas${['', 'mnt', 'data', 'secrets.env'].join('/')}`,
        `http://intranet:8080${['', 'etc', 'shadow'].join('/')}`,
        `ssh://${['127', '1'].join('.')}${privPath}`,
        `ssh://0x${'7f000001'}${privPath}`,
    ]) {
        assert.equal(
            assertSafeOutboundText(nonPublicUrl).error.code,
            'OUTBOUND_LOCAL_PATH',
            `Expected OUTBOUND_LOCAL_PATH for: ${nonPublicUrl}`
        );
        const scrubbed = sanitizeOutboundProse(nonPublicUrl);
        assert.equal(assertSafeOutboundText(scrubbed).ok, true, `Expected safe: ${scrubbed}`);
        assert.equal(scrubbed.includes('/home/'), false);
        assert.equal(scrubbed.includes('/mnt/'), false);
        assert.equal(scrubbed.includes('/etc/shadow'), false);
    }
    assert.equal(
        sanitizeOutboundProse('https://docs.example.org./users/guide'),
        'https://docs.example.org./users/guide'
    );
    const encryptedTruncPem = `-----BEGIN ${'RSA PRIVATE KEY'}-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\nMIIEpAIBAAKCAQEA1234`;
    const encryptedScrubbedPem = sanitizeOutboundProse(encryptedTruncPem);
    assert.equal(assertSafeOutboundText(encryptedScrubbedPem).ok, true);
    assert.equal(encryptedScrubbedPem.includes('MIIEpAIBAAKCAQEA'), false);

    // 17. R11 edge cases: benign Basic prose, public ssh:// user@host, IDN domain, release v-prefix, leading-:: 7-group IPv6, file://<host>, PEM trailing spaces
    assert.equal(assertSafeOutboundText('Basic checks passed.').ok, true);
    assert.equal(sanitizeOutboundProse('Basic checks passed.'), 'Basic checks passed.');

    const pubSsh = 'ssh://git@github.com/users/team';
    assert.equal(assertSafeOutboundText(pubSsh).ok, true);
    assert.equal(sanitizeOutboundProse(pubSsh), pubSsh);

    const idnUrl = 'https://b\u00fccher.de/users/guide';
    assert.equal(assertSafeOutboundText(idnUrl).ok, true);
    assert.equal(sanitizeOutboundProse(idnUrl), idnUrl);

    const relVer = `Release v${['10', '0', '0', '1'].join('.')}`;
    assert.equal(assertSafeOutboundText(relVer).ok, true);
    assert.equal(sanitizeOutboundProse(relVer), relVer);

    for (const leading7V6 of [
        `Host ${['', '', '0', '0', '0', '0', 'ffff', 'c0a8', '1a'].join(':')}`,
        `Host ${['', '', '0', '0', '0', '0', 'ffff', '7f00', 'a'].join(':')}`,
        `Host ${['', '', '0', '0', '0', '0', '0', '0', '1'].join(':')}:8080`,
        `Host ${['', '', '0', '0', '0', 'ffff', '0', ['10', '0', '0', '1'].join('.')].join(':')}`,
    ]) {
        assert.equal(
            assertSafeOutboundText(leading7V6).error.code,
            'OUTBOUND_PRIVATE_IP',
            `Expected OUTBOUND_PRIVATE_IP for: ${leading7V6}`
        );
        const scrubbed = sanitizeOutboundProse(leading7V6);
        assert.equal(assertSafeOutboundText(scrubbed).ok, true, `Expected safe: ${scrubbed}`);
        assert.ok(scrubbed.includes('[redacted-ipv6]'));
    }

    const publicLeading7V6 = `::2001:db8:0:0:0:${['10', '0', '0', '1'].join('.')}`;
    assert.equal(assertSafeOutboundText(publicLeading7V6).ok, true);
    assert.equal(sanitizeOutboundProse(publicLeading7V6), publicLeading7V6);

    for (const fileHostUri of [
        `file://devbox${privPath}`,
        `file://nas${['', 'mnt', 'data', 'secret.env'].join('/')}`,
        `file://devbox${['', 'etc', 'shadow'].join('/')}`,
    ]) {
        assert.equal(
            assertSafeOutboundText(fileHostUri).error.code,
            'OUTBOUND_LOCAL_PATH',
            `Expected OUTBOUND_LOCAL_PATH for: ${fileHostUri}`
        );
        const scrubbed = sanitizeOutboundProse(fileHostUri);
        assert.equal(assertSafeOutboundText(scrubbed).ok, true, `Expected safe: ${scrubbed}`);
        assert.equal(scrubbed.includes('/home/'), false);
        assert.equal(scrubbed.includes('/mnt/'), false);
        assert.equal(scrubbed.includes('/etc/shadow'), false);
    }

    const spacedPem = `-----BEGIN ${'RSA PRIVATE KEY'}-----  \nMIIEpAIBAAKCAQEA5678`;
    const scrubbedSpacedPem = sanitizeOutboundProse(spacedPem);
    assert.equal(assertSafeOutboundText(scrubbedSpacedPem).ok, true);
    assert.equal(scrubbedSpacedPem.includes('MIIEpAIBAAKCAQEA'), false);

    // 18. R12 edge cases: complete PEM preserves subsequent prose, benign Basic/Bearer prose preserved while real credentials scrub
    const fullPemWithTail = `-----BEGIN ${'PRIVATE KEY'}-----  \nQUJDRA==\n-----END ${'PRIVATE KEY'}-----\nDo not deploy.`;
    assert.equal(sanitizeOutboundProse(fullPemWithTail), '[redacted-secret]\nDo not deploy.');

    for (const benignAuthProse of [
        'Basic requirements',
        'Basic validation passed.',
        'Basic authentication works.',
        'Bearer authentication.',
        'Bearer authorization, check it.',
    ]) {
        assert.equal(assertSafeOutboundText(benignAuthProse).ok, true);
        assert.equal(sanitizeOutboundProse(benignAuthProse), benignAuthProse);
    }
    assert.equal(
        sanitizeOutboundProse('Header Basic dXNlcjpwYXNzd29yZDEyMzQ1Ng== ok'),
        'Header [redacted-secret] ok'
    );
    assert.equal(
        sanitizeOutboundProse('Header Bearer tok_secret_value_123456 ok'),
        'Header [redacted-secret] ok'
    );

    // 19. R13 edge cases: mixed truncated + complete PEM preserves intervening prose; slash-separated Basic prose preserved
    const mixedTruncAndFullPem = `-----BEGIN ${'PRIVATE KEY'}-----\nMIIE12345678\nDo not deploy.\n-----BEGIN ${'PRIVATE KEY'}-----\nQUJDRA==\n-----END ${'PRIVATE KEY'}-----`;
    assert.equal(
        sanitizeOutboundProse(mixedTruncAndFullPem),
        '[redacted-secret]\nDo not deploy.\n[redacted-secret]'
    );
    const slashBasicProse = 'Basic authentication/authorization works.';
    assert.equal(assertSafeOutboundText(slashBasicProse).ok, true);
    assert.equal(sanitizeOutboundProse(slashBasicProse), slashBasicProse);
});
