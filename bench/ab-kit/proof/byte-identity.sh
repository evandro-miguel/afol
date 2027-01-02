#!/bin/sh
# Proves the two start repos of every task differ ONLY in AFOL's own files:
# .afol/**, .agents/**, AGENTS.md (the AFOL operating instructions live there
# in the with-afol form). Everything else must be byte-identical.
# usage: sh proof/byte-identity.sh   (run from the ab-kit root) — rc 0 = identical
rc=0
for task in bug-hidden-test small-feature resume-handoff; do
  diff -r "tasks/$task/start-with-afol" "tasks/$task/start-no-afol" \
    --exclude=.afol --exclude=.agents --exclude=AGENTS.md --exclude=.git >/tmp/abdiff.$$ 2>&1
  if [ -s /tmp/abdiff.$$ ]; then
    echo "$task: NON-AFOL DIFFERENCES:"; cat /tmp/abdiff.$$
    rc=1
  else
    echo "$task: identical outside AFOL files"
  fi
done
rm -f /tmp/abdiff.$$
exit $rc
