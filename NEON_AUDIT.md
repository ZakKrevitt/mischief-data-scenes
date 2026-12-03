# Neon audit fixes, 2 December 2026

These fixes preserve the committed demo media and existing saved outputs. No paid provider calls were made during verification.

| Finding | Frequency (1–10) | Impact (1–10) | Score | Finding addressed |
| --- | --- | --- | --- | --- |
| 64 | 4 | 8 | 32 | Server startup resumes submitted entries using the current config's cache key instead of the saved entry's key, which can submit a new paid job and orphan the existing one. |
| 65 | 1 | 8 | 8 | TOCTOU race when taking over a stale or dead-process lock allows two processes to acquire the same clip lock concurrently. |
| 66 | 2 | 7 | 14 | generate() does not re-check for failed state after acquiring the lock. |
| 67 | 3 | 4 | 12 | A local prepare() failure before submit() is recorded with billing: "may_be_billed" and counted in total spend. |
| 68 | 3 | 2 | 6 | AGENTS.md instructs running `npm run probe`, which does not exist in package.json. |
| 69 | 3 | 3 | 9 | adminData() counts all completed entries per city instead of distinct completed buckets. |

Verification: 47 offline tests passed; TypeScript typecheck passed. Tests use local fixtures or mocked provider responses. Existing demo artifacts are unchanged.

Review follow-up: recovery guards contain a unique process owner before atomic publication. Dead-owner and empty abandoned guards recover; concurrent callers still grant exactly one clip lock. This review bug scores frequency 2 × impact 8 = 16. Local dependency symlinks are untracked and ignored.
