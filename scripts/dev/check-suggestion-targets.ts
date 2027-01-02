import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { detectProjectChecks } from "../../cli/services/workbench/project-checks.ts";

// for each copy: does every suggested command point at something that exists?
// scripts/<file> -> file exists; ./<file> -> exists; bun run <name> -> package.json script; just <name> -> justfile target; bare toolchain commands (pytest/cargo/uv) -> their marker files.
const copies = readdirSync("process.argv[2] ?? "/tmp/r22seeds"").filter((n) => {
	try { return readdirSync(join("process.argv[2] ?? "/tmp/r22seeds"", n)).includes(".afol"); } catch { return false; }
});
let missing = 0;
for (const proj of copies.sort()) {
	const root = join("process.argv[2] ?? "/tmp/r22seeds"", proj);
	for (const c of detectProjectChecks(root)) {
		let ok = true; let why = "";
		const cmd = c.command;
		if (cmd.startsWith("scripts/") || cmd.startsWith("./")) {
			ok = existsSync(join(root, cmd.replace(/^\.\//, "")));
			why = "file";
		} else if (/^(bun|npm) run (\S+)/.test(cmd)) {
			const name = /^(?:bun|npm) run (\S+)/.exec(cmd)![1];
			try { ok = name in (JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts ?? {}); } catch { ok = false; }
			why = "package.json script";
		} else if (cmd.startsWith("just ")) {
			const name = cmd.split(" ")[1];
			const jf = ["justfile", "Justfile"].map((f) => join(root, f)).find(existsSync);
			ok = jf ? readFileSync(jf, "utf8").split("\n").some((l) => l.startsWith(name + ":") || l.startsWith(name + " ")) : false;
			why = "justfile target";
		} else if (cmd.includes("pytest")) {
			ok = existsSync(join(root, "pyproject.toml")) || existsSync(join(root, "pytest.ini")) || existsSync(join(root, "tests"));
			why = "pytest suite";
		} else if (cmd.startsWith("cargo ")) {
			ok = existsSync(join(root, "Cargo.toml"));
			why = "Cargo.toml";
		}
		if (!ok) { missing++; console.log(`MISSING ${proj}: ${cmd} (${why})`); }
	}
}
console.log(`copies checked: ${copies.length}, missing targets: ${missing}`);
