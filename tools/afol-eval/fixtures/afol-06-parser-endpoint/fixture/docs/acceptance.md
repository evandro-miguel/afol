# Event endpoint acceptance

Parse lines as `LEVEL|ISO-timestamp|message`. Levels are INFO/WARN/ERROR. Invalid lines are skipped. The service counts by level and tracks latest timestamp. Endpoint returns status 200 with `{counts,latest}` for valid input and status 422 when no valid events exist.
