import { buildComparison, readRun } from "./report";

function runPathFromArgs(args: string[]): string {
	const index = args.indexOf("--run");
	const value = index >= 0 ? args[index + 1] : null;
	if (!value) throw new Error("compare requires --run <run-directory>");
	return value;
}

const run = readRun(runPathFromArgs(process.argv.slice(2)));
console.log(
	JSON.stringify({ comparison: buildComparison(run.trials) }, null, 2),
);
