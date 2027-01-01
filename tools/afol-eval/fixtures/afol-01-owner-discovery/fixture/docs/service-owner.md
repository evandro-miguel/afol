# Input ownership

`src/services/inputNormalization.ts` owns request input normalization. Requirements: NFC Unicode, trim, collapse internal whitespace, and represent empty input as null.
