import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
    inspectSafeZipArchive,
    readJpegCaptureExif,
    DEFAULT_SAFE_ZIP_LIMITS,
    createRateLimiter,
    createTieredRateLimiter,
    SPATIAL_CAPTURE_DEFAULTS,
    arkitWorldFromCameraToOpenCv,
    openCvPointToYUpWorld,
    openCvCameraFromWorldToYUpViewer,
    projectWorldPointToPixel,
    validateCameraTrajectory,
    estimateMotionBlurPixels,
    createTrackingSettleGate,
    createContinuousScanSampler,
    evaluateInputSuitabilityGate,
} from './index.js';

/** Build a synthetic binary ZIP with valid Local File Headers + Central Directory metadata. */
function buildSyntheticZip(entries, { zip64 = false } = {}) {
    const localParts = [];
    const cdParts = [];
    let localOffset = 0;

    for (const e of entries) {
        const nameBytes = Buffer.from(e.name, 'utf8');
        const lfhNameBytes = Buffer.from(e.lfhName ?? e.name, 'utf8');
        const compressedSize = e.compressedSize ?? 16;
        const uncompressedSize = e.uncompressedSize ?? 16;
        const method = e.compressionMethod ?? 0;
        const lfhMethod = e.lfhMethod ?? method;
        const gpFlag = e.gpFlag ?? 0;
        const lfhGpFlag = e.lfhGpFlag ?? gpFlag;
        const versionMadeBy = e.versionMadeBy ?? ((3 << 8) | 20);
        const externalAttr = e.externalAttr ?? ((0o100644 << 16) >>> 0);

        const thisLocalOffset = e.overrideLocalOffset !== undefined ? e.overrideLocalOffset : localOffset;
        if (e.overrideLocalOffset === undefined) {
            const lfhExtraChunks = [];
            if (e.lfhInfoZipUnicodePath !== undefined) {
                const uBytes = Buffer.from(e.lfhInfoZipUnicodePath, 'utf8');
                const uExtra = Buffer.alloc(4 + 5 + uBytes.length);
                uExtra.writeUInt16LE(0x7075, 0);
                uExtra.writeUInt16LE(5 + uBytes.length, 2);
                uExtra[4] = 1;
                uExtra.writeUInt32LE(0, 5);
                uBytes.copy(uExtra, 9);
                lfhExtraChunks.push(uExtra);
            }
            if (e.lfhTrailingExtraBytes) {
                lfhExtraChunks.push(Buffer.from([0xaa, 0xbb]));
            }
            const lfhExtra = Buffer.concat(lfhExtraChunks);
            const lfhCompSize = e.lfhCompressedSize ?? compressedSize;
            const lfhUncompSize = e.lfhUncompressedSize ?? uncompressedSize;
            const payloadLen = e.actualPayloadBytes ?? Math.min(compressedSize, 16);
            const lfh = Buffer.alloc(30 + lfhNameBytes.length + lfhExtra.length + payloadLen);
            lfh.writeUInt32LE(e.lfhSignature ?? 0x04034b50, 0);
            lfh.writeUInt16LE(20, 4);
            lfh.writeUInt16LE(lfhGpFlag, 6);
            lfh.writeUInt16LE(lfhMethod, 8);
            lfh.writeUInt32LE(lfhCompSize >>> 0, 18);
            lfh.writeUInt32LE(lfhUncompSize >>> 0, 22);
            lfh.writeUInt16LE(lfhNameBytes.length, 26);
            lfh.writeUInt16LE(lfhExtra.length, 28);
            lfhNameBytes.copy(lfh, 30);
            if (lfhExtra.length) lfhExtra.copy(lfh, 30 + lfhNameBytes.length);
            localParts.push(lfh);
            localOffset += lfh.length;
        }

        const extraChunks = [];
        if (e.zip64Entry) {
            const z64 = Buffer.alloc(28);
            z64.writeUInt16LE(0x0001, 0);
            z64.writeUInt16LE(24, 2);
            z64.writeBigUInt64LE(BigInt(uncompressedSize), 4);
            z64.writeBigUInt64LE(BigInt(compressedSize), 12);
            z64.writeBigUInt64LE(BigInt(thisLocalOffset), 20);
            extraChunks.push(z64);
            if (e.duplicateZip64) {
                extraChunks.push(Buffer.from(z64));
            }
        }
        const uniPaths = e.infoZipUnicodePaths ?? (e.infoZipUnicodePath !== undefined ? [e.infoZipUnicodePath] : []);
        for (const up of uniPaths) {
            const uBytes = Buffer.from(up, 'utf8');
            const uExtra = Buffer.alloc(4 + 5 + uBytes.length);
            uExtra.writeUInt16LE(0x7075, 0);
            uExtra.writeUInt16LE(5 + uBytes.length, 2);
            uExtra[4] = 1;
            uExtra.writeUInt32LE(0, 5);
            uBytes.copy(uExtra, 9);
            extraChunks.push(uExtra);
        }
        if (e.trailingExtraBytes) {
            extraChunks.push(Buffer.from([0xde, 0xad]));
        }
        const extra = Buffer.concat(extraChunks);

        const cd = Buffer.alloc(46 + nameBytes.length + extra.length);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(versionMadeBy, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(gpFlag, 8);
        cd.writeUInt16LE(method, 10);
        cd.writeUInt32LE(e.zip64Entry || e.unresolvedZip64 ? 0xffffffff : compressedSize >>> 0, 20);
        cd.writeUInt32LE(e.zip64Entry || e.unresolvedZip64 ? 0xffffffff : uncompressedSize >>> 0, 24);
        cd.writeUInt16LE(nameBytes.length, 28);
        cd.writeUInt16LE(extra.length, 30);
        cd.writeUInt16LE(0, 32);
        cd.writeUInt32LE(externalAttr >>> 0, 38);
        cd.writeUInt32LE(e.zip64Entry ? 0xffffffff : thisLocalOffset >>> 0, 42);
        nameBytes.copy(cd, 46);
        if (extra.length) extra.copy(cd, 46 + nameBytes.length);
        cdParts.push(cd);
    }

    const localBuf = Buffer.concat(localParts);
    const cdBuf = Buffer.concat(cdParts);
    const cdOffset = localBuf.length;

    if (zip64) {
        const z64Eocd = Buffer.alloc(56);
        z64Eocd.writeUInt32LE(0x06064b50, 0);
        z64Eocd.writeBigUInt64LE(44n, 4);
        z64Eocd.writeUInt16LE(45, 12);
        z64Eocd.writeUInt16LE(45, 14);
        z64Eocd.writeBigUInt64LE(BigInt(entries.length), 24);
        z64Eocd.writeBigUInt64LE(BigInt(entries.length), 32);
        z64Eocd.writeBigUInt64LE(BigInt(cdBuf.length), 40);
        z64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48);

        const z64Loc = Buffer.alloc(20);
        z64Loc.writeUInt32LE(0x07064b50, 0);
        z64Loc.writeBigUInt64LE(BigInt(cdOffset + cdBuf.length), 8);
        z64Loc.writeUInt32LE(1, 16);

        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0);
        eocd.writeUInt16LE(0xffff, 8);
        eocd.writeUInt16LE(0xffff, 10);
        eocd.writeUInt32LE(0xffffffff, 12);
        eocd.writeUInt32LE(0xffffffff, 16);

        return Buffer.concat([localBuf, cdBuf, z64Eocd, z64Loc, eocd]);
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    return Buffer.concat([localBuf, cdBuf, eocd]);
}

/** Build a synthetic minimal JPEG with APP1 EXIF TIFF block (LE or BE). */
function buildSyntheticExifJpeg({
    littleEndian = true,
    orientation = 1,
    orientationCount = 1,
    exifPtrType = 4,
    dateTimeOriginal = '2026:12:02 10:15:30',
    subSecTimeOriginal = '250',
    offsetTimeOriginal = '-08:00',
    prependMalformedApp1 = false,
} = {}) {
    const w16 = (buf, off, val) => (littleEndian ? buf.writeUInt16LE(val, off) : buf.writeUInt16BE(val, off));
    const w32 = (buf, off, val) => (littleEndian ? buf.writeUInt32LE(val, off) : buf.writeUInt32BE(val, off));

    const tiff = Buffer.alloc(256);
    tiff.write(littleEndian ? 'II' : 'MM', 0, 'ascii');
    w16(tiff, 2, 42);
    w32(tiff, 4, 8);

    w16(tiff, 8, 2);
    w16(tiff, 10, 0x0112);
    w16(tiff, 12, 3);
    w32(tiff, 14, orientationCount);
    w16(tiff, 18, orientation);
    w16(tiff, 22, 0x8769);
    w16(tiff, 24, exifPtrType);
    w32(tiff, 26, 1);
    w32(tiff, 30, 40);
    w32(tiff, 34, 0);

    w16(tiff, 40, 3);
    let dataCursor = 96;
    const writeAsciiEntry = (entryOffset, tag, str) => {
        const bytes = Buffer.from(`${str}\0`, 'ascii');
        w16(tiff, entryOffset, tag);
        w16(tiff, entryOffset + 2, 2);
        w32(tiff, entryOffset + 4, bytes.length);
        if (bytes.length <= 4) {
            bytes.copy(tiff, entryOffset + 8);
        } else {
            w32(tiff, entryOffset + 8, dataCursor);
            bytes.copy(tiff, dataCursor);
            dataCursor += bytes.length;
        }
    };
    writeAsciiEntry(42, 0x9003, dateTimeOriginal);
    writeAsciiEntry(54, 0x9011, offsetTimeOriginal);
    writeAsciiEntry(66, 0x9291, subSecTimeOriginal);
    w32(tiff, 78, 0);

    const exifPayload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff.subarray(0, dataCursor)]);
    const app1Header = Buffer.alloc(4);
    app1Header[0] = 0xff;
    app1Header[1] = 0xe1;
    app1Header.writeUInt16BE(exifPayload.length + 2, 2);

    const parts = [Buffer.from([0xff, 0xd8])];
    if (prependMalformedApp1) {
        const badPayload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), Buffer.from('BAD_TIFF_HEADER!')]);
        const badHdr = Buffer.alloc(4);
        badHdr[0] = 0xff;
        badHdr[1] = 0xe1;
        badHdr.writeUInt16BE(badPayload.length + 2, 2);
        parts.push(badHdr, badPayload);
    }
    parts.push(app1Header, exifPayload, Buffer.from([0xff, 0xd9]));
    return Buffer.concat(parts);
}

describe('Brick 1: Zero-Extract Safe ZIP & JPEG EXIF Inspector', () => {
    it('accepts clean ZIP with single wrapper folder stripping and case-insensitive macOS metadata filtering', () => {
        const zip = buildSyntheticZip([
            { name: 'scan_01/images/Image_000001.jpg', compressedSize: 5000, uncompressedSize: 5100, compressionMethod: 8 },
            { name: 'scan_01/cameras/per_frame_intrinsics.json', compressedSize: 200, uncompressedSize: 400, compressionMethod: 8 },
            { name: '__macosx/scan_01/._Image_000001.jpg', compressedSize: 120, uncompressedSize: 120, compressionMethod: 0 },
            { name: 'scan_01/.ds_store', compressedSize: 100, uncompressedSize: 100, compressionMethod: 0 },
        ]);

        const res = inspectSafeZipArchive(zip, { knownRootDirs: ['images', 'cameras'] });
        assert.equal(res.ok, true);
        assert.equal(res.data.wrapperFolder, 'scan_01');
        assert.equal(res.data.entries.length, 2);
        assert.equal(res.data.entries[0].normalizedPath, 'images/Image_000001.jpg');
        assert.equal(res.data.skipped.length, 2);
    });

    it('rejects Zip-Slip, Darwin/UNIX symlinks, encrypted entries, unsupported compression, Zip-Bombs, and NFC/NFD duplicates', () => {
        const hostileZip = buildSyntheticZip([
            { name: '../etc/passwd', compressedSize: 10, uncompressedSize: 20 },
            { name: 'images/darwin_link.jpg', versionMadeBy: (19 << 8) | 20, externalAttr: (0o120777 << 16) >>> 0 },
            { name: 'images/secret.jpg', gpFlag: 0x01 },
            { name: 'images/lzma.jpg', compressionMethod: 14 },
            { name: 'images/bomb.bin', compressedSize: 2048, uncompressedSize: 2 * 1024 * 1024, compressionMethod: 8 },
            { name: 'images/caf\u00e9.jpg', compressedSize: 100, uncompressedSize: 100 },
            { name: 'images/cafe\u0301.JPG', compressedSize: 100, uncompressedSize: 100 },
        ]);

        const res = inspectSafeZipArchive(hostileZip);
        assert.equal(res.ok, false);
        assert.equal(res.error.code, 'ZIP_VALIDATION_FAILED');
        const codes = new Set(res.error.details.issues.map((i) => i.code));
        assert.ok(codes.has('ZIP_UNSAFE_PATH'));
        assert.ok(codes.has('ZIP_SYMLINK'));
        assert.ok(codes.has('ZIP_ENCRYPTED'));
        assert.ok(codes.has('ZIP_UNSUPPORTED_COMPRESSION'));
        assert.ok(codes.has('ZIP_COMPRESSION_RATIO'));
        assert.ok(codes.has('ZIP_DUPLICATE_ENTRY'));
    });

    it('B1 Audit Regressions: blocks unresolved Zip64 sentinels, Info-ZIP 0x7075 smuggling, LFH spoofing, and overlapping-LFH Zip-Bombs', () => {
        // 1. Unresolved 0xFFFFFFFF Zip64 sentinel without 0x0001 extra field
        const unresolved = buildSyntheticZip([{ name: 'images/a.jpg', unresolvedZip64: true }]);
        const resUnres = inspectSafeZipArchive(unresolved);
        assert.equal(resUnres.ok, false);
        assert.equal(resUnres.error.details.issues[0].code, 'ZIP_INVALID');

        // 2. Info-ZIP 0x7075 Unicode Path smuggling
        const unicodeSmuggle = buildSyntheticZip([
            { name: 'images/safe.jpg', infoZipUnicodePath: '../../etc/cron.d/pwn' },
        ]);
        const resUni = inspectSafeZipArchive(unicodeSmuggle);
        assert.equal(resUni.ok, false);
        assert.equal(resUni.error.details.issues[0].code, 'ZIP_UNSAFE_PATH');

        // 3. LFH filename spoofing (CD says safe.jpg, LFH says ../evil.jpg)
        const lfhSpoof = buildSyntheticZip([
            { name: 'images/safe.jpg', lfhName: '../evil.jpg' },
        ]);
        const resLfh = inspectSafeZipArchive(lfhSpoof);
        assert.equal(resLfh.ok, false);
        assert.equal(resLfh.error.details.issues[0].code, 'ZIP_UNSAFE_PATH');

        // 4. Overlapping-LFH archive-wide Zip-Bomb amplification
        const aliasEntries = [];
        for (let i = 0; i < 40; i++) {
            aliasEntries.push({
                name: `images/f_${i}.bin`,
                compressedSize: 5000,
                uncompressedSize: 200_000, // 40x per entry (<100x), but 40*200KB = 8MB in a ~6KB buffer (>1000x overall)
                compressionMethod: 8,
                actualPayloadBytes: 16,
            });
        }
        const aliasBomb = buildSyntheticZip(aliasEntries);
        const resBomb = inspectSafeZipArchive(aliasBomb);
        assert.equal(resBomb.ok, false);
        assert.ok(resBomb.error.details.issues.some((i) => i.code === 'ZIP_COMPRESSION_RATIO'));

        // 5. Phase 4 Delta: LFH 0x7075 Info-ZIP Unicode Path Zip-Slip smuggling (CD clean, LFH hostile)
        const lfhUniSmuggle = buildSyntheticZip([
            { name: 'images/safe.jpg', lfhInfoZipUnicodePath: '../../etc/evil.jpg' },
        ]);
        const resLfhUni = inspectSafeZipArchive(lfhUniSmuggle);
        assert.equal(resLfhUni.ok, false);
        assert.equal(resLfhUni.error.details.issues[0].code, 'ZIP_UNSAFE_PATH');

        // 6. Phase 4 Delta: duplicate 0x7075 (first hostile, second clean) must NOT be shadowed
        const dupUni = buildSyntheticZip([
            { name: 'images/safe.jpg', infoZipUnicodePaths: ['../../evil.jpg', 'images/safe.jpg'] },
        ]);
        const resDupUni = inspectSafeZipArchive(dupUni);
        assert.equal(resDupUni.ok, false);
        assert.equal(resDupUni.error.details.issues[0].code, 'ZIP_UNSAFE_PATH');

        // 7. Phase 4 Delta: duplicate 0x0001 Zip64 extra block & trailing garbage extra bytes rejected
        const dupZ64 = buildSyntheticZip(
            [{ name: 'images/z64.jpg', compressedSize: 100, uncompressedSize: 200, zip64Entry: true, duplicateZip64: true }],
            { zip64: true }
        );
        const resDupZ64 = inspectSafeZipArchive(dupZ64);
        assert.equal(resDupZ64.ok, false);
        assert.equal(resDupZ64.error.details.issues[0].code, 'ZIP_INVALID');

        const trailingExtra = buildSyntheticZip([{ name: 'images/trail.jpg', trailingExtraBytes: true }]);
        const resTrail = inspectSafeZipArchive(trailingExtra);
        assert.equal(resTrail.ok, false);
        assert.equal(resTrail.error.details.issues[0].code, 'ZIP_INVALID');

        // 8. Phase 4 Delta: LFH size mismatch when bit 3 data-descriptor is clear
        const lfhSizeMismatch = buildSyntheticZip([
            { name: 'images/tampered.jpg', compressedSize: 100, uncompressedSize: 200, lfhUncompressedSize: 9999 },
        ]);
        const resLfhSize = inspectSafeZipArchive(lfhSizeMismatch);
        assert.equal(resLfhSize.ok, false);
        assert.equal(resLfhSize.error.details.issues[0].code, 'ZIP_INVALID');
    });

    it('parses Zip64 EOCD & entry extra fields and enforces entry/size caps', () => {
        const z64 = buildSyntheticZip(
            [{ name: 'images/Image_000001.jpg', compressedSize: 10_000, uncompressedSize: 12_000, zip64Entry: true }],
            { zip64: true }
        );
        const okRes = inspectSafeZipArchive(z64);
        assert.equal(okRes.ok, true);
        assert.equal(okRes.data.isZip64, true);
        assert.equal(okRes.data.entries[0].uncompressedSize, 12_000);

        const capRes = inspectSafeZipArchive(z64, { maxEntryUncompressedBytes: 4096 });
        assert.equal(capRes.ok, false);
        assert.equal(capRes.error.details.issues[0].code, 'ZIP_ENTRY_TOO_LARGE');
        assert.equal(DEFAULT_SAFE_ZIP_LIMITS.maxCompressionRatio, 100);
    });

    it('parses LE/BE EXIF, skips malformed first APP1, enforces valueCount===1 & IFD type 13, and rejects year < 100', () => {
        const leJpeg = buildSyntheticExifJpeg({ littleEndian: true, orientation: 1, prependMalformedApp1: true, exifPtrType: 13 });
        const le = readJpegCaptureExif(leJpeg);
        assert.equal(le.hasExif, true);
        assert.equal(le.orientation, 1);
        assert.equal(le.dateTimeOriginal, '2026:12:02 10:15:30');
        const expected = Date.UTC(2026, 11, 2, 18, 15, 30) / 1000 + 0.25;
        assert.ok(Math.abs(le.captureTimestampSeconds - expected) < 1e-6);

        // Out-of-line orientation (count=3) must not read offset bits as orientation
        const badOrientCount = buildSyntheticExifJpeg({ orientation: 42, orientationCount: 3 });
        assert.equal(readJpegCaptureExif(badOrientCount).orientation, null);

        // Year < 100 rejected consistently in JS and Python
        const year50 = buildSyntheticExifJpeg({ dateTimeOriginal: '0050:01:01 00:00:00' });
        assert.equal(readJpegCaptureExif(year50).captureTimestampSeconds, null);

        const badDate = buildSyntheticExifJpeg({ dateTimeOriginal: '2026:02:30 10:15:30' });
        assert.equal(readJpegCaptureExif(badDate).captureTimestampSeconds, null);
    });
});

describe('Brick 2: Rate Limiter 4xx Quota Refund, LRU & Multi-Bucket Tiers', () => {
    it('preserves remaining on cost > remaining rejection, guards NaN nowFn, uses LRU eviction, and caches edgeCheck.refund()', () => {
        let now = 1_000_000;
        const limiter = createRateLimiter({ max: 10, windowMs: 10_000, maxKeys: 2, nowFn: () => now });
        assert.equal(limiter.consume('u1', 6).remaining, 4);
        // Rejected cost=5 must preserve remaining=4 (not zero it!)
        const partialReject = limiter.consume('u1', 5);
        assert.equal(partialReject.allowed, false);
        assert.equal(partialReject.remaining, 4);

        // LRU eviction: touch u1 after u2 so u2 is evicted when u3 arrives
        limiter.consume('u2', 1);
        limiter.consume('u1', 1); // u1 refreshed -> remaining=3
        limiter.consume('u3', 1); // evicts u2, keeps u1!
        assert.equal(limiter.consume('u1', 1).remaining, 2);

        // Non-finite nowFn falls back cleanly without NaN headers
        const nanLimiter = createRateLimiter({ max: 2, windowMs: 10_000, nowFn: () => Number.NaN });
        const nanRes = nanLimiter.consume('u-nan');
        assert.equal(nanRes.allowed, true);
        assert.notEqual(nanRes.headers['X-RateLimit-Reset'], 'NaN');

        // Repeated edgeCheck().refund() returns cached post-refund remaining
        const edgeLim = createRateLimiter({ max: 5, windowMs: 10_000, nowFn: () => now });
        const check = edgeLim.edgeCheck(new Request('https://example.com', { headers: { 'cf-connecting-ip': '198.51.100.7' } }));
        assert.equal(check.allowed, true);
        assert.equal(check.remaining, 4);
        const r1 = check.refund();
        assert.equal(r1.refunded, true);
        assert.equal(r1.remaining, 5);
        const r2 = check.refund();
        assert.equal(r2.refunded, false);
        assert.equal(r2.remaining, 5);
    });

    it('fails closed on dangling parent tier, ignores Array tiers, refunds 4xx on create tier only, and prevents rollover refund corruption', () => {
        assert.throws(
            () => createTieredRateLimiter({ tiers: { general: { max: 60 }, create: { max: 10, parent: 'genral' } } }),
            /Unknown parent rate-limit tier/
        );
        // Passing Array falls back to default tiers (parity with Python)
        const fallback = createTieredRateLimiter({ tiers: /** @type {any} */ ([]) });
        assert.deepEqual(fallback.tiers, ['general', 'create', 'download']);

        let now = 5_000_000;
        const tiered = createTieredRateLimiter({
            nowFn: () => now,
            tiers: {
                general: { max: 3, windowMs: 60_000, parent: null, refundOnClientError: false },
                create: { max: 1, windowMs: 60_000, parent: 'general', refundOnClientError: true },
                download: { max: 10, windowMs: 60_000, parent: null, refundOnClientError: false },
            },
        });

        for (let i = 0; i < 5; i++) {
            assert.equal(tiered.consume('download', 'key1').allowed, true);
        }
        const c1 = tiered.consume('create', 'key1');
        assert.deepEqual(c1.refundClientError(422).refundedTiers, ['create']);
        assert.equal(tiered.consume('create', 'key1').allowed, true);
        const c3 = tiered.consume('create', 'key1');
        assert.equal(c3.allowed, false);
        assert.equal(c3.bindingTier, 'create');
        assert.equal(tiered.consume('general', 'key1').remaining, 0);

        // Middleware 4xx refund + window rollover guard
        const mwLim = createRateLimiter({ max: 2, windowMs: 10_000, nowFn: () => now });
        const mw = mwLim.middleware({ refundOnClientError: true });
        const runReq = (statusCode) => {
            const req = { headers: {}, socket: { remoteAddress: '198.51.100.1' } };
            const res = Object.assign(new EventEmitter(), {
                statusCode,
                headersSent: false,
                headers: {},
                setHeader(k, v) { this.headers[k] = v; },
                end() {},
            });
            let nextCalled = false;
            mw(req, res, () => {
                nextCalled = true;
                res.emit('finish');
            });
            return nextCalled;
        };
        assert.equal(runReq(422), true);
        assert.equal(runReq(202), true);
        assert.equal(runReq(202), true);
        assert.equal(runReq(202), false);
        const staleReset = now + 10_000;
        now += 20_000;
        assert.equal(mwLim.consume('198.51.100.1').remaining, 1);
        assert.equal(mwLim.refund('198.51.100.1', 1, staleReset).refunded, false);
    });
});

describe('Brick 3: Spatial Capture Geometry, Settle Gate, Motion Blur, Sampler & Suitability Gate', () => {
    it('proves multi-axis ARKit-to-OpenCV conversion via exact point-to-pixel reprojection', () => {
        const arkitWorldFromCamera = [
            [0, 0, 1, 2],
            [0, 1, 0, 1],
            [-1, 0, 0, 3],
            [0, 0, 0, 1],
        ];
        const cvCamFromWorld = arkitWorldFromCameraToOpenCv(arkitWorldFromCamera);
        const intrinsics = { fxPx: 1000, fyPx: 1000, cxPx: 960, cyPx: 720 };
        const proj = projectWorldPointToPixel([-2, 1.5, 2], cvCamFromWorld, intrinsics);
        assert.equal(proj.inFront, true);
        assert.ok(Math.abs(proj.pixel[0] - 1210) < 1e-6);
        assert.ok(Math.abs(proj.pixel[1] - 595) < 1e-6);

        const splatPoint = [1.5, -2.0, 3.0];
        const yUpPoint = openCvPointToYUpWorld(splatPoint);
        assert.deepEqual(yUpPoint, [1.5, 2.0, -3.0]);
        const projViewer = projectWorldPointToPixel(yUpPoint, openCvCameraFromWorldToYUpViewer(cvCamFromWorld), intrinsics);
        const projSplat = projectWorldPointToPixel(splatPoint, cvCamFromWorld, intrinsics);
        assert.ok(Math.abs(projViewer.pixel[0] - projSplat.pixel[0]) < 1e-6);
        assert.ok(Math.abs(projViewer.pixel[1] - projSplat.pixel[1]) < 1e-6);
    });

    it('B3 Audit Regressions: handles roll rotations, NaN poses, world_from_camera trajectories, timestamp length mismatch, and settleSeconds=0 resets', () => {
        // 1. Pure 90-deg optical-axis roll is sampled when rotationMatrix is provided
        const idRot = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
        const roll90 = [[0, -1, 0], [1, 0, 0], [0, 0, 1]];
        const sampler = createContinuousScanSampler({ maxFrames: 5 });
        assert.equal(sampler.evaluate({ timestampS: 0.0, position: [0, 0, 0], forwardVector: [0, 0, 1], rotationMatrix: idRot }).accept, true);
        const rolled = sampler.evaluate({ timestampS: 0.2, position: [0, 0, 0], forwardVector: [0, 0, 1], rotationMatrix: roll90 });
        assert.equal(rolled.accept, true);
        assert.equal(rolled.reason, 'rotation_delta');

        // 2. Backwards timestamp & NaN forwardVector rejected safely
        assert.equal(sampler.evaluate({ timestampS: 0.1, position: [1, 0, 0] }).reason, 'non_monotonic_timestamp');
        assert.equal(sampler.evaluate({ timestampS: 0.5, position: [1, 0, 0], forwardVector: [Number.NaN, 0, 1] }).reason, 'invalid_pose');

        // 3. TrackingSettleGate rejects NaN pose, resets discontinuityCount on explicit reset(), and returns settled:false on reset even when settleSeconds=0
        const zeroGate = createTrackingSettleGate({ settleSeconds: 0, maxFrameGapSeconds: 0.5 });
        assert.equal(zeroGate.observe({ timestampS: 0.0, trackingNormal: true, position: [0, 0, 0], rotationMatrix: idRot }).settled, true);
        assert.equal(zeroGate.observe({ timestampS: 1.0, trackingNormal: true, position: [0, 0, 0], rotationMatrix: idRot }).settled, false);
        assert.equal(zeroGate.observe({ timestampS: 1.1, trackingNormal: true, position: [Number.NaN, 0, 0] }).reason, 'invalid_pose');

        const gate = createTrackingSettleGate({ settleSeconds: 0.5, maxLinearSpeedMps: 5.0 });
        gate.observe({ timestampS: 0.0, trackingNormal: true, position: [0, 0, 0], rotationMatrix: idRot });
        gate.observe({ timestampS: 0.1, trackingNormal: true, position: [20, 0, 0], rotationMatrix: idRot });
        assert.equal(gate.snapshot().discontinuityCount, 1);
        gate.reset();
        assert.equal(gate.snapshot().discontinuityCount, 0);

        // 4. validateCameraTrajectory supports world_from_camera rotating in place & rejects TIMESTAMP_COUNT_MISMATCH
        const wfc1 = [[1, 0, 0, 10], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
        const c10 = Math.cos(Math.PI / 18);
        const s10 = Math.sin(Math.PI / 18);
        const wfc2 = [[c10, 0, s10, 10], [0, 1, 0, 0], [-s10, 0, c10, 0], [0, 0, 0, 1]];
        const wfcOk = validateCameraTrajectory([wfc1, wfc2], {
            timestampsSeconds: [0.0, 0.05],
            poseConvention: 'world_from_camera',
        });
        assert.equal(wfcOk.ok, true);
        const tsMismatch = validateCameraTrajectory([wfc1, wfc2], { timestampsSeconds: [0.0] });
        assert.equal(tsMismatch.ok, false);
        assert.ok(tsMismatch.issues.some((i) => i.code === 'TIMESTAMP_COUNT_MISMATCH'));

        // 5. Invalid motion blur thresholds throw; snake_case suitability signals work in JS
        assert.throws(() => estimateMotionBlurPixels({ fxPx: 1000, coachThresholdPx: Number.NaN }), /non-negative/);
        const snakeStrict = evaluateInputSuitabilityGate({ has_watermark_or_label: true }, { skip: false, error_on_fail: true });
        assert.equal(snakeStrict.ok, false);
        assert.equal(snakeStrict.statusCode, 422);
        assert.equal(SPATIAL_CAPTURE_DEFAULTS.dropBlurPx, 64);

        // 6. Phase 4 Delta: strict numeric coercion (blocks bool/null/"" -> 0/1), SO(3) rotationMatrix check, zero forwardVector, out-of-order dt<=0
        assert.throws(() => estimateMotionBlurPixels({ fxPx: /** @type {any} */ (true) }), /positive finite/);
        assert.throws(() => estimateMotionBlurPixels({ fxPx: 1000, exposureSeconds: /** @type {any} */ (null) }), /non-negative/);

        const zeroRot = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
        const reflectRot = [[-1, 0, 0], [0, 1, 0], [0, 0, 1]]; // det = -1 (not SO(3))
        assert.equal(sampler.evaluate({ timestampS: 0.6, position: [1, 0, 0], rotationMatrix: zeroRot }).reason, 'invalid_pose');
        assert.equal(sampler.evaluate({ timestampS: 0.7, position: [1, 0, 0], rotationMatrix: reflectRot }).reason, 'invalid_pose');
        assert.equal(sampler.evaluate({ timestampS: 0.8, position: [1, 0, 0], forwardVector: [0, 0, 0] }).reason, 'invalid_pose');
        assert.equal(sampler.evaluate({ timestampS: 0.9, position: [1, 0, 0], trackingNormal: /** @type {any} */ ('yes') }).reason, 'tracking_not_normal');

        const oooGate = createTrackingSettleGate({ settleSeconds: 0.5, maxFrameGapSeconds: 0.5 });
        oooGate.observe({ timestampS: 1.0, trackingNormal: true, position: [0, 0, 0], rotationMatrix: idRot });
        oooGate.observe({ timestampS: 1.2, trackingNormal: true, position: [0, 0, 0], rotationMatrix: idRot });
        // Out-of-order late frame (t=0.5 <= 1.2) must NOT regress lastTs back to 0.5
        const lateRes = oooGate.observe({ timestampS: 0.5, trackingNormal: true, position: [0, 0, 0], rotationMatrix: idRot });
        assert.equal(lateRes.reason, 'non_monotonic_timestamp');
        // Next frame at t=1.55 has dt = 0.35s from high-water mark 1.2s (NOT 1.05s from 0.5s!) -> settles cleanly
        const settleRes = oooGate.observe({ timestampS: 1.55, trackingNormal: true, position: [0, 0, 0], rotationMatrix: idRot });
        assert.equal(settleRes.settled, true);
        assert.equal(oooGate.observe({ timestampS: 1.6, trackingNormal: true, position: [0, 0, 0], rotationMatrix: zeroRot }).reason, 'invalid_pose');
    });
});
