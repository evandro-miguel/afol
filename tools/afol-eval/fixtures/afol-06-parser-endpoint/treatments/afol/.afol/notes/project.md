# Project continuity note

Acceptance is whole multi-file behavior: strict pipe format, invalid lines skipped, counts/latest exact, 422 when no valid events, transport wiring untouched.

Exact details: messages may contain pipes and are trimmed; counts include zero keys; no-valid-events body is exactly that error token.
