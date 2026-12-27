import { type KeelwatchHost } from './host.js';
export declare const sessionKey: (id: string) => string;
export declare function profileDir(home: string, profile: string): string;
export declare function profileOf(host: KeelwatchHost): {
    dshHome: string;
    profile: string;
    dshVersion: string | null;
    dir: string;
};
