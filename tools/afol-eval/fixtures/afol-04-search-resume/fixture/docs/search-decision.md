# Prior search decision

Agreed ordering: exact normalized title matches first, then title ascending, then id ascending. Query tokens must all match title or tags. Preserve `normalizeQuery`; it was already accepted.

Route contract: blank or whitespace-only queries return status 400 with body `{ "error": "query-required" }`.
