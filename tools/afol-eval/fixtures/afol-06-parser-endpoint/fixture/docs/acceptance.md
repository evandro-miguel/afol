# Event endpoint acceptance

Parse lines as `LEVEL|ISO-timestamp|message`. Levels are INFO/WARN/ERROR. Invalid lines are skipped. The service counts by level and tracks latest timestamp. Endpoint returns status 200 with `{counts,latest}` for valid input and status 422 when no valid events exist.
Exact contract: messages may contain additional pipe characters and are trimmed; timestamps must parse as dates. Counts always include INFO, WARN, and ERROR keys, including zeroes. Latest is the greatest valid timestamp string. No-valid-events responses use body `{ "error": "no-valid-events" }`.
