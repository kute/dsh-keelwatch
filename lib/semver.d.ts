export interface SemVer {
    readonly major: number;
    readonly minor: number;
    readonly patch: number;
    readonly pre: readonly string[];
}
export type DriftLevel = 'major' | 'minor' | 'patch' | 'none' | 'skipped';
export interface DriftResult {
    level: DriftLevel;
    reason: string;
}
export declare function parseVersion(input: string): SemVer | null;
export declare function compareVersion(a: SemVer, b: SemVer): number;
export declare function isAnalyzableRange(range: string): boolean;
export declare function satisfies(version: SemVer, range: string): boolean | null;
export declare function minimumVersion(range: string): SemVer | null;
export declare function classifyDrift(declared: string, latest: string): DriftResult;
export declare function checkEngine(range: string, running: string): DriftResult;
