export {
    DEFAULT_RESPONSIVE_BREAKPOINTS,
    DEFAULT_REDACTION_MARKER,
    DEFAULT_REDACTION_MIN_LENGTH,
    DEFAULT_REDACTION_MAX_BYTES,
    attachBrowserLifecycleGuard,
    auditPageWithArgon,
    buildHardwareWebglArgs,
    buildVirtualClockInitScript,
    captureResponsiveBreakpoints,
    captureScreenshot,
    connectBrowserOverCdp,
    createBrowserControlLease,
    createInputRedactor,
    interpolatePointerAt,
    interpolateScrollAt,
    launchBrowser,
    parseScrollKeyframes,
    recordPageVideo,
    runInteractiveSession,
    scrapeHtml,
    withBrowser
} from "./research.js";
export type {
    BrowserControlLease,
    InputRedactor,
    InputRedactorState,
    RecordPageVideoOptions,
    RecordPageVideoResult,
    ResponsiveBreakpoint,
    ScrollKeyframe
} from "./research.js";
