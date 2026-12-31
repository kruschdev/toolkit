export { extractSymbolsAndImports } from "./research.js";
export type { ExtractedSymbolsResult } from "./research.js";

export interface RuntimeImportSpecifier {
    specifier: string;
    kind: 'import' | 'export' | 'side-effect' | 'require';
    isRelative: boolean;
    line: number;
}

export interface ExtractRuntimeImportsOptions {
    language?: 'js' | 'ts' | 'python';
    includeRequire?: boolean;
}

export type DependencyGraphInput =
    | ReadonlyMap<string, Iterable<string>>
    | Record<string, ReadonlyArray<string>>;

export type LayerNodeMatcher =
    | ((node: string, isRelative?: boolean) => boolean)
    | RegExp
    | string
    | ReadonlyArray<LayerNodeMatcher>;

export interface ImportLayerRule {
    id: string;
    why?: string;
    from: LayerNodeMatcher;
    to: LayerNodeMatcher;
    requireRelative?: boolean;
    forbidRelative?: boolean;
    allowSelfEdge?: boolean;
}

export interface ImportRatchetBaseline {
    runtimeCycleGroups?: ReadonlyArray<ReadonlyArray<string>>;
    layerViolations?: Readonly<Record<string, ReadonlyArray<string>>>;
}

export interface EvaluateImportRatchetInput {
    graph: DependencyGraphInput;
    relativeEdges?: ReadonlySet<string> | ReadonlyArray<string>;
    externalEdges?: Set<string> | ReadonlySet<string> | ReadonlyArray<string>;
    rules?: ReadonlyArray<ImportLayerRule>;
    baseline?: ImportRatchetBaseline;
    includeSelfLoops?: boolean;
    strictStale?: boolean;
}

export interface ImportRatchetReport {
    ok: boolean;
    cycleGroups: string[][];
    layerViolations: Record<string, string[]>;
    failures: string[];
    stale: string[];
}

export interface ScanDirectoryImportGraphOptions {
    rootDir: string;
    dirs?: ReadonlyArray<string>;
    extensions?: ReadonlyArray<string>;
    ignoreDirs?: ReadonlyArray<string>;
    includeTests?: boolean;
    resolvePackage?: ((specifier: string, fromFile: string, absRoot: string) => string | null | undefined) | null;
}

export interface ScannedImportGraph {
    graph: Map<string, string[]>;
    relativeEdges: Set<string>;
    externalEdges: Set<string>;
    files: string[];
}

export declare function extractRuntimeImports(
    source: string,
    options?: ExtractRuntimeImportsOptions
): RuntimeImportSpecifier[];

export declare function findRuntimeCycleGroups(
    graph: DependencyGraphInput,
    options?: {
        includeSelfLoops?: boolean;
        externalEdges?: Set<string> | ReadonlySet<string> | ReadonlyArray<string>;
    }
): string[][];

export declare function evaluateLayerRules(
    graph: DependencyGraphInput,
    rules?: ReadonlyArray<ImportLayerRule>,
    options?: { relativeEdges?: ReadonlySet<string> | ReadonlyArray<string> }
): Record<string, string[]>;

export declare function evaluateImportRatchet(
    input?: EvaluateImportRatchetInput
): ImportRatchetReport;

export declare function scanDirectoryImportGraph(
    options: ScanDirectoryImportGraphOptions
): ScannedImportGraph;
