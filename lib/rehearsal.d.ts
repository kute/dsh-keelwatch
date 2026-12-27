/** Exercise only the read-only report. Never forward a prompt or run a captured call. */
export declare function rehearse(bin: string, directories?: string[]): Promise<{
    format: number;
    version: string;
    platform: NodeJS.Platform;
    node: string;
    at: number;
    ok: boolean;
    scenario: string;
    bundles: string[];
    declared: Record<string, string> | undefined;
    reportReturned: boolean;
    durationMs: number;
    totalMs: number;
    recorded: boolean;
    unverified: string[];
    header: import("./continuity.js").Catalog | undefined;
    observedVersion: string | null | undefined;
    failedBundles: string[] | undefined;
    rows: {
        id: string;
        module: string;
        phase: string;
    }[] | undefined;
}>;
/** Dependency-closed delta debugging. A result is one minimal observed failing set. */
export declare function isolate(names: string[], needs: Record<string, string[]>, fails: (items: string[]) => Promise<boolean>, repetitions?: number, budget?: number): Promise<{
    candidates: string[];
    runs: number;
}>;
