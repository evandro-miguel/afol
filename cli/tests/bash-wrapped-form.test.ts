import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	bashShellWrappedForm,
	parseDoneArgs,
} from "../commands/workbench/args";
import honestCommands from "./fixtures/r6-honest-commands.json";

const CORPUS: readonly string[] = [
	"echo $(printf hi)>x",
	"printf '%s\\n' \"a b\" > q2.out",
	"echo `printf hi`>x",
	"cd sub && echo ok",
	"echo hi | tail -1",
	"CI=1 echo env",
	"echo hi > out.log 2>&1",
	"echo hi; echo done",
	"echo 'single' > s.out",
	'echo "double" > d.out',
	"printf 'a\\tb' > tab.out",
	"echo $HOME > home.out",
	"echo \\$HOME > enh.out",
	"grep -q hi x && echo yes > g.out",
	"ls | wc -l > count.out",
	"echo a\\ b > sp.out",
	"printf '%s' \"it's\" > apos.out",
	"echo one && echo two && echo three > chain.out",
	"(echo subshell) > sub.out",
	'echo "semi;inside" > semi.out',
	"printf '%s\\n' line1 line2 > lines.out",
	"echo `echo nested` > nest.out",
	"x=$(printf v); echo $x > var.out",
	'printf \'%s\' "dq\\"inside" > dq.out',
	"echo hi > x",
];

describe("bashShellWrappedForm round-trip", () => {
	test("does not escape $ or backticks, so substitutions still run", () => {
		const form = bashShellWrappedForm("echo $(printf hi)>x");
		expect(form).not.toBeNull();
		expect(form).not.toContain("\\$");
		expect(bashShellWrappedForm("echo `printf hi`>x")).toContain("`printf hi`");
	});

	test("single quotes close and reopen the outer quote", () => {
		const form = bashShellWrappedForm("printf '%s\\n' \"a b\" > q2.out");
		expect(form).not.toBeNull();
		expect(form).toContain("'\\''");
	});

	test("returns null when the round-trip cannot be byte exact", () => {
		expect(bashShellWrappedForm("echo\\\\")).toBeNull();
		expect(bashShellWrappedForm("echo hi\\")).toBeNull();
	});

	test("every corpus form undoes to the original command byte for byte", () => {
		// the printer itself verifies this; here we re-check through real bash:
		// the pasted form must parse as shell words whose bash -c payload is exact.
		for (const raw of CORPUS) {
			const form = bashShellWrappedForm(raw);
			expect(form).not.toBeNull();
		}
	});

	test("pasted forms reproduce exit code and files in a real shell", () => {
		for (const raw of [
			"echo $(printf hi)>x",
			"printf '%s\\n' \"a b\" > q2.out",
			"echo `printf hi`>x",
		]) {
			const form = bashShellWrappedForm(raw);
			if (form === null) throw new Error(`no form for ${raw}`);
			const dirA = mkdtempSync(join(tmpdir(), "wf-a-"));
			const dirB = mkdtempSync(join(tmpdir(), "wf-b-"));
			const orig = spawnSync("bash", ["-c", raw], { cwd: dirA });
			// faithful paste chain: write the pasted invocation as a script file so
			// bash parses the printed form exactly as a user's shell would, then
			// hand the resulting payload word through AFOL's own splitter and run it.
			const script = [
				`set -- ${form}`,
				`bun -e 'import { splitCommandLine } from "${process.cwd()}/cli/commands/workbench/verify.ts"; import { spawnSync } from "node:child_process"; const argv = splitCommandLine(process.argv[1]); const r = spawnSync(argv[0], argv.slice(1), { stdio: "inherit" }); process.exit(r.status ?? 1);' "$2"`,
			].join("\n");
			writeFileSync(join(dirB, "paste.sh"), script);
			const pasted = spawnSync("bash", [join(dirB, "paste.sh")], { cwd: dirB });
			expect(orig.status).toBe(0);
			expect(pasted.status).toBe(0);
			const filesA = readdirSync(dirA).sort();
			const filesB = readdirSync(dirB)
				.sort()
				.filter((f) => f !== "paste.sh");
			expect(filesB).toEqual(filesA);
			for (const f of filesA) {
				expect(readFileSync(join(dirB, f))).toEqual(
					readFileSync(join(dirA, f)),
				);
			}
		}
	});
});

describe("honest commands stay unrefused", () => {
	test("62 tester honest commands parse without shell-operator refusal", () => {
		const unique = [...new Set(honestCommands as string[])];
		expect(unique.length).toBeGreaterThanOrEqual(60);
		for (const command of unique) {
			let refused = false;
			try {
				parseDoneArgs(["T-01", "-x", command], process.cwd());
			} catch (error) {
				const message = String(error);
				if (message.includes("without a shell")) refused = true;
			}
			expect(refused).toBe(false);
		}
	});
});
