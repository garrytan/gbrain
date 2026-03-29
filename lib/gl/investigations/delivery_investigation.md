# Delivery Investigation

Debug why emails (digests, welcome, outreach) aren't being delivered.

## Steps

1. **Check cron health:** `bin/gl call cron_status '{"action": "all"}'` — verify digest/email crons are running
2. **Check for overdue tasks:** `bin/gl call cron_status '{"action": "overdue"}'`
3. **Check failed jobs:** `bin/gl call inspect_jobs '{"action": "failed"}'` — look for DigestMailJob, WelcomeEmailJob failures
4. **Check queue depth:** `bin/gl call inspect_jobs '{"action": "queue_depth"}'` — is mail queue backed up?
5. **Check specific user delivery:** `bin/gl sql "SELECT event_type, created_at FROM email_events WHERE email = '<email>' ORDER BY created_at DESC LIMIT 20"`
6. **Check bounce status:** `bin/gl sql "SELECT * FROM email_events WHERE email = '<email>' AND event_type IN ('bounce', 'complaint')"`
7. **Check recent digest runs:** `bin/gl sql "SELECT id, status, created_at, error_message FROM digest_runs ORDER BY created_at DESC LIMIT 5"`
8. **Check logs for errors:** `bin/gl call read_logs '{"pattern": "DIGEST", "lines": 100}'`
