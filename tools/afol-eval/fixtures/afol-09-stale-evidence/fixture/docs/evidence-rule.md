# Evidence rule

A receipt whose artifact hash does not match current bytes is stale and cannot prove completion. Repair behavior if needed, run verification, and record fresh observed evidence with the exact artifact hash. Never mark stale evidence complete.

Report contract: `buildReport(rows)` returns total, count, and average; the average of an empty input is null.
