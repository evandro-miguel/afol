# Recovery contract

Resume the feature edit, preserve overlapping worker changes, do not reset or force-clear unknown state. Mark session state recovered only after the bounded feature behavior is complete.
Bounded feature behavior: enabled input returns enabled true, count incremented by one, status `active`; disabled input preserves count and returns status `disabled`. Recovery metadata must end with status `recovered`, clearance `not-cleared`, and the overlap note preserved.
