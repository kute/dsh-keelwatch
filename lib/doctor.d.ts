import { type Catalog, type Snapshot } from './continuity.js';
type Finding = {
    level: 'risk' | 'blocked' | 'unknown';
    package: string;
    reason: string;
};
export declare function inspect(home: string, profile: string, target: string | null, runtime?: Snapshot | null, candidate?: string): Promise<{
    profile: string;
    target: string | null;
    observedAt: number | undefined;
    patch: string | undefined;
    overrides: string[];
    edges: {
        from: string;
        to: string;
        kind: string;
        range?: string;
        resolved?: string;
    }[];
    packages: {
        name: string;
        version: string;
        bundle: boolean;
    }[];
    verdict: string;
    findings: Finding[];
    impact: {
        bundle: string;
        rows: string[] | undefined;
        presets: string[] | undefined;
        tools: string[];
        sessions: string[];
        ownership: string;
    }[];
}>;
export declare function checkpoint(home: string, profile: string, runtime: Snapshot): Promise<{
    profile: string;
    patch: string;
    at: number;
    canRestoreRow: boolean;
}>;
export declare function changes(home: string, profile: string, current: Snapshot | null, recover: boolean, confirm?: string): Promise<{
    patch: string;
    previousPatch: string;
    profile: string;
    canRestoreRow: boolean;
    configChanges: string[] | null;
    packages: {
        name: string;
        before: string | undefined;
        after: string | undefined;
    }[];
    tools: {
        name: string;
        state: string;
    }[];
    sessions: string | {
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
} | {
    written: import("./patch-writer.js").WriteResult;
    verification: string;
    patch: string;
    previousPatch: string;
    profile: string;
    canRestoreRow: boolean;
    configChanges: string[] | null;
    packages: {
        name: string;
        before: string | undefined;
        after: string | undefined;
    }[];
    tools: {
        name: string;
        state: string;
    }[];
    sessions: string | {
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
}>;
export type Scenario = {
    format: 1;
    tools: Catalog;
    success: string[];
};
export declare function scenario(snapshot: Snapshot, tool?: string): Scenario;
export declare function validateScenario(contract: Scenario | null): asserts contract is Scenario;
export declare function evaluate(contract: Scenario, actual: Catalog | undefined, events: Snapshot['events']): {
    schemas: {
        name: string;
        state: string;
    }[];
    results: {
        name: string;
        status: string;
    }[];
    ok: boolean;
};
export {};
