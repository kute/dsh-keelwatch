import semver from 'semver';
const options = { includePrerelease: true };
export function parseVersion(input) {
    const v = semver.parse(input);
    return v && { major: v.major, minor: v.minor, patch: v.patch, pre: v.prerelease.map(String) };
}
function text(v) {
    return `${v.major}.${v.minor}.${v.patch}${v.pre.length ? '-' + v.pre.join('.') : ''}`;
}
export function compareVersion(a, b) {
    return semver.compare(text(a), text(b));
}
export function isAnalyzableRange(range) {
    return range.trim() !== '' && semver.validRange(range, options) !== null;
}
export function satisfies(version, range) {
    return isAnalyzableRange(range) ? semver.satisfies(text(version), range, options) : null;
}
export function minimumVersion(range) {
    if (!isAnalyzableRange(range))
        return null;
    const min = semver.minVersion(range);
    return min ? parseVersion(min.version) : null;
}
export function classifyDrift(declared, latest) {
    const version = parseVersion(latest);
    const anchor = minimumVersion(declared);
    if (!version || !anchor)
        return { level: 'skipped', reason: `scanner does not model ${declared} vs ${latest}` };
    if (satisfies(version, declared))
        return { level: 'none', reason: `${latest} satisfies ${declared}` };
    if (compareVersion(version, anchor) < 0)
        return { level: 'skipped', reason: 'registry latest precedes the declared range' };
    const level = version.major !== anchor.major ? 'major' : version.minor !== anchor.minor ? 'minor' : 'patch';
    return { level, reason: `${latest} outside ${declared}` };
}
export function checkEngine(range, running) {
    const version = parseVersion(running);
    if (!version || !isAnalyzableRange(range))
        return { level: 'skipped', reason: `unknown compatibility: ${range} vs ${running}` };
    const allowed = satisfies(version, range);
    return { level: allowed ? 'none' : 'major', reason: `DSH ${running} ${allowed ? 'satisfies' : 'does not satisfy'} ${range}` };
}
