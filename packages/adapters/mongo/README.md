# Mongo template store

`connectTemplateStore(uri)` uses the database named in the Mongo URI (driver
default if omitted), collection `template_jobs`, and returns `{store, close}`.
Production dependency: `mongodb` pinned to `6.12.0` (compatible with Node 20).

Job IDs are also Mongo `_id`, so the built-in unique index rejects duplicates.
Public results explicitly expose only application fields. Claim is one atomic
`findOneAndUpdate`, selecting only `queued` jobs of the requested mode, ordered
by `createdAt`, then `_id` for deterministic ties. Dates must be canonical UTC
ISO strings from the application so lexical order matches time order.
Finish only updates `processing` jobs, preventing terminal results from being
overwritten. Retryable writes are disabled.

There is deliberately no lease expiration or automatic recovery/requeue. A
process crash or uncertain database write can leave a job in `processing`
indefinitely, requiring explicit operator review. Treat it as potentially sent;
do not requeue it. `unknown` is terminal and never claimable. This favors avoiding
duplicate messages over automatic progress; it does not promise exactly-once
delivery across process/network failures.
