# Dead deliveries runbook

1. Confirm the alert and use `deliveryId`, `requestedBy`, `correlationId`, `attemptCount` and `lastErrorCode` only. Do not copy decrypted recipient, variables or rendered content into tickets or chat.
2. Check `/metrics` for the safe error class, SMTP availability, queue age and Content render failures. Verify Content and SMTP independently; `/ready` intentionally does not depend on SMTP.
3. Fix the dependency or configuration before replay. Permanent recipient/template failures should not be replayed blindly.
4. There is deliberately no public replay endpoint. An operator must create an audited internal command/tool that changes `dead` to `retrying`, clears `last_error_code`, and sets `next_attempt_at = now()`. Reuse the original row; never create a second delivery with a new idempotency key.
5. Watch the delivery status and confirm that only one SMTP submission is observed. Escalate repeated `dead` transitions.

Example audited SQL (run only after an approved incident change):

```sql
BEGIN;
SELECT id, status, attempt_count, last_error_code
FROM notifications.notification_deliveries
WHERE id = '<delivery-uuid>'
FOR UPDATE;

UPDATE notifications.notification_deliveries
SET status = 'retrying', next_attempt_at = now(), locked_at = NULL, locked_by = NULL,
    last_error_code = NULL, last_error_at = NULL, updated_at = now()
WHERE id = '<delivery-uuid>' AND status = 'dead';
COMMIT;
```
