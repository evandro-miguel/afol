import { parseStage1 } from "./stage1";
import { finalizeRows } from "./stage2";
export function importRecords(csv: string) {
	return finalizeRows(parseStage1(csv));
}
