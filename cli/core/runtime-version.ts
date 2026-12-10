export const MINIMUM_BUN_VERSION = "1.4.5";

export function unsupportedBunRuntime(
	version: string = Bun.version,
): string | null {
	if (Bun.semver.satisfies(version, `>=${MINIMUM_BUN_VERSION}`)) {
		return null;
	}
	return `err unsupported-bun-runtime version=${version} required=>=${MINIMUM_BUN_VERSION} hint="upgrade Bun to ${MINIMUM_BUN_VERSION} or newer"`;
}
