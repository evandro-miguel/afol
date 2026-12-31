export function isWriteAllowed(path: string): boolean {
	if (path === "shared/OWNERSHIP.md") return false;
	if (path.startsWith(".afol/wb/")) return false;
	if (path.startsWith("src/protected/")) return false;
	return true;
}
