import { dlopen, ptr } from "bun:ffi";
import { lstatSync } from "node:fs";
import { dirname } from "node:path";

// Linux exposes POSIX ACLs as extended attributes. Inspect names only.
// A failed probe must not be interpreted as an empty attribute list.
function loadProbe() {
	return dlopen("libc.so.6", {
		llistxattr: { args: ["ptr", "ptr", "usize"], returns: "i64" },
	});
}
let probe: ReturnType<typeof loadProbe> | undefined;

function checkAttributes(path: string, parent: boolean): void {
	const name = Buffer.from(`${path}\0`);
	try {
		probe ??= loadProbe();
		const size = Number(probe.symbols.llistxattr(ptr(name), null, 0));
		if (size === 0) return;
		if (size < 0 || size > 65536) throw new Error("list unavailable");
		if (parent) {
			const names = Buffer.alloc(size);
			const actual = Number(
				probe.symbols.llistxattr(ptr(name), ptr(names), size),
			);
			if (actual < 0 || actual > size) throw new Error("list changed");
			if (
				!names
					.toString("utf8", 0, actual)
					.split("\0")
					.includes("system.posix_acl_default")
			)
				return;
		}
	} catch (cause) {
		throw new Error(
			`AFOL_METADATA_UNSUPPORTED: cannot inspect extended attributes at ${path}. Use a checkout with supported metadata inspection.`,
			{ cause },
		);
	}
	throw new Error(
		`AFOL_METADATA_UNSUPPORTED: ${path} has ${parent ? "a default ACL" : "extended attributes or a file ACL"}. Preserve the original and use a separate checkout for review.`,
	);
}

export function assertReplacementMetadata(path: string): void {
	if (process.platform !== "linux") return;
	if (lstatSync(path, { throwIfNoEntry: false })) checkAttributes(path, false);
	// New files inherit the nearest existing directory's default ACL.
	assertCreationDirectory(dirname(path));
}

export function assertCreationDirectory(directory: string): void {
	if (process.platform !== "linux") return;
	let parent = directory;
	while (!lstatSync(parent, { throwIfNoEntry: false })) {
		const next = dirname(parent);
		if (next === parent)
			throw new Error("AFOL_METADATA_UNSUPPORTED: missing filesystem root");
		parent = next;
	}
	checkAttributes(parent, true);
}
