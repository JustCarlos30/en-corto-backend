# Kapso template sender

`createKapsoTemplateSender(options)` implements the application sender port for
two approved text templates without variables. The names and language are sent
exactly as configured. The recipient is snapshotted at construction and cannot
be supplied to `send`.

Uses Node 20's native `fetch`, with no additional production transport dependency.
REST is used because the SDK quickstart does not establish its redirect/retry
guarantees. There is exactly one POST per invocation, no automatic retry,
`redirect: "error"`, and a 10-second timeout covering headers and response JSON.
The endpoint is fixed to the public Kapso API:
`https://api.kapso.ai/meta/whatsapp/v24.0/{phone_number_id}/messages`.
Authentication uses `X-API-Key`.

Sources:
- https://docs.kapso.ai/api/meta/whatsapp/messages/send-a-message.md
- https://docs.kapso.ai/docs/whatsapp/typescript-sdk/introduction.md

Only a 2xx response containing a nonempty `messages[0].id` is `accepted`
(provider acceptance, not delivery). Explicit 4xx rejection is `failed`, except
408 which is ambiguous. Network errors, timeout, redirects, 5xx and malformed
success responses become `unknown`. Neither outcome triggers retries. No
secrets, phone numbers, response bodies or transport exceptions are logged or
returned. Tests replace global fetch and never contact WhatsApp.
