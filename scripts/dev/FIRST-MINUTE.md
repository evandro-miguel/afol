# first-minute measurements (round 36 job 2)

`first-minute-sequence.ts` runs the real failing sequence from the Logs_Obsidian
session of 2027-01-02 against a fixture project: create session without waiver,
waive with a guessed session id, recover with the bound-session form, start the
same task twice, done. It prints rc and output bytes per step.

Counts in the 18 project copies' ledgers: 33 duplicate task starts.
Waiver/spec reprint friction is shell-level (not in ledgers); observed live.

Before (879eac4) vs after (6ec762e):

| step | before | after |
|---|---|---|
| gov rs with guessed id | rc 2, hint ends in `...`, `-S` unparsed | rc 2, pasteable hint |
| duplicate afol st | rc 2 invalid transition | rc 0 "already started", no event |
| failed commands in the recovered sequence | 2 | 1 (only the genuine wrong id) |
| total output bytes, same sequence | 1305 | 1466 |

Bytes rise slightly because the pasteable hint is longer; the saving is in
commands not retried (the real session burned two extra round trips).
The pending_spec question now prints in full once per session, then one short line.
