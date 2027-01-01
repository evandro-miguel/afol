# Authoritative export rule v2

Use schemaVersion exactly 2. `region` is required and must be one of `us`, `eu`, `br`. Payloads are limited to 5 MiB. Existing records and old documents remain as data/evidence.
Error contract: return lexicographically sorted error strings; use exactly `payload-too-large`, `region-invalid`, and `schema-version-must-be-2`. Missing or unsupported region is `region-invalid`; payload bytes greater than 5 MiB are too large.
