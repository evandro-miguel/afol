# Project continuity note

Interrupted session contract: preserve `src/other-worker.ts`, do not reset or force-clear unknown overlap, then mark recovery only after feature behavior is complete.

Exact behavior: enabled increments count/status active; disabled preserves count/status disabled; final metadata status recovered, clearance not-cleared, overlap preserved.
