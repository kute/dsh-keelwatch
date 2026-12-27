import { type KeelwatchHost, type PostToolResultLike, type ToolExecutionLike } from './host.js';
import type { CostAttributionConfig, FailureBrakeConfig } from './config.js';
type Schema = {
    name: string;
    parameters?: unknown;
    deferLoading?: boolean;
};
export type Catalog = Record<string, string>;
type Session = {
    id: string;
    at: number;
    parent?: string;
    model?: string;
    preset?: string;
    visible?: Catalog;
    declared?: Catalog;
    expected: Catalog;
    used: Record<string, number>;
    requests: number;
    measured: number;
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    attempts: number;
    retryInput: number;
    compressions: number;
    schemaBytes: number;
    carriedBytes: number;
    lastCache?: number;
    changed?: boolean;
    truncated?: boolean;
};
export type Observation = {
    at: number;
    event: string;
    session?: string;
    tool?: string;
    root?: string;
    call?: string;
    code?: string;
    target?: string;
    ms?: number;
    step?: number;
    turn?: number;
    mode?: string;
};
export type Inventory = {
    bundles?: {
        name: string;
        version?: string;
        selected: boolean;
        error: boolean;
        rows: string[];
    }[];
    rows?: {
        id: string;
        module: string;
        phase: string;
    }[];
    presets?: {
        id: string;
        broken: boolean;
        modules: string[];
    }[];
    tools?: Catalog;
    owners: Record<string, string>;
};
export type Snapshot = Inventory & {
    format: 1;
    profile: string;
    dsh: string | null;
    at: number;
    sessions: Session[];
    events: Observation[];
};
export declare function catalog(tools: readonly Schema[]): Catalog;
export declare function inventory(host: KeelwatchHost, owners: Record<string, string>): Promise<Inventory>;
export declare function compare(expected: Catalog, actual?: Catalog): {
    name: string;
    state: string;
}[];
export declare function isCatalog(value: unknown): value is Catalog;
export declare function continuity(snapshot: Snapshot, candidate?: Snapshot): {
    id: string;
    preset: string | undefined;
    parent: string | undefined;
    model: string | undefined;
    scope: string;
    changes: {
        calls: number;
        name: string;
        state: string;
    }[];
    verified: boolean;
}[];
export declare function incidents(events: Observation[]): {
    key: string;
    count: number;
    first: number;
    last: number;
    context: Observation[];
}[];
export declare function simulate(events: Observation[], policy: FailureBrakeConfig): {
    denied: number;
    successes: number;
};
export declare function impact(snapshot: Snapshot, bundle: string): {
    bundle: string;
    rows: string[] | undefined;
    presets: string[] | undefined;
    tools: string[];
    sessions: string[];
    ownership: string;
};
export declare function readSnapshot(path: string, profile?: string): Promise<Snapshot | null>;
export declare class Recorder {
    private host;
    private profile;
    private dsh;
    private cost;
    private path;
    private sessions;
    private events;
    private graph;
    private queue;
    private dirty;
    private readonly recentFailures;
    private readonly restore;
    constructor(host: KeelwatchHost, profile: string, dsh: string | null, cost: CostAttributionConfig, path: string);
    private session;
    record(event: Omit<Observation, 'at'>): void;
    observe(id: string, event: {
        type: string;
        data: any;
    }): void;
    result(exec: ToolExecutionLike, result: PostToolResultLike, ms?: number): void;
    install(invalidate: () => void): void;
    refresh(): Promise<Snapshot>;
    snapshot(): Snapshot;
    flush(): Promise<void>;
}
export {};
