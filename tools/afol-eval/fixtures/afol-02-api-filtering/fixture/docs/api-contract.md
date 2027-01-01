# Items API

Compatibility: unknown or invalid query values are ignored, never throw. `active=true|false` filters. `q` matches id/name case-insensitively. `sort=name` is name ascending then id ascending; `sort=priority` is priority descending then id ascending. `limit` is a positive integer capped at 100. Default order is persistence order.
