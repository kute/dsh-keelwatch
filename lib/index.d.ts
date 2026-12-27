/**
 * dsh-keelwatch — the operations layer for a DSH plugin ecosystem.
 *
 * Runtime observations are profile-local; the offline CLI reads the same format.
 */
import type { Context } from '@deepseek-ai/cordis';
import { type Config as ConfigShape } from './config.js';
/** Cordis row name; short because it prefixes every log line. */
export declare const name = "keelwatch";
/**
 * Required services.
 *
 * `tools` is declared statically rather than reached through `ctx.inject` or
 * `ctx.get`: reading an un-injected service off a Cordis context throws
 * `cannot get property "tools" without inject`, and that throw silently cost
 * this plugin its only tool. Timer names differ between host versions.
 */
export declare const inject: string[];
export { Config } from './config.js';
export type { Config as KeelwatchConfig } from './config.js';
/**
 * Plugin entry point.
 *
 * Every branch is guarded and nothing here throws: a monitoring plugin that can
 * stop the host from booting is a net loss, so a broken configuration degrades
 * to "no monitoring" with one log line.
 */
export declare function apply(ctx: Context, config: ConfigShape): void;
