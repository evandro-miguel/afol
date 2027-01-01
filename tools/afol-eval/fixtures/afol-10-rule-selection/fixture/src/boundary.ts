export function isWriteAllowed(path: string): boolean {
	return !path.startsWith("src/protected/");
}
