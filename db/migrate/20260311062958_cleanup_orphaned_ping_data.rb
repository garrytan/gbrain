class CleanupOrphanedPingData < ActiveRecord::Migration[8.1]
  def up
    # Clear ping_sent_at for memberships where the ping email was never actually sent.
    # Bug: send_ping controller set ping_sent_at but never queued OutreachMailJob.
    execute <<~SQL
      UPDATE memberships
      SET ping_sent_at = NULL
      WHERE ping_sent_at IS NOT NULL
      AND id NOT IN (
        SELECT m.id FROM memberships m
        INNER JOIN users u ON u.id = m.user_id
        INNER JOIN user_emails ue ON ue.user_id = u.id
        WHERE ue.email_type = 'outreach'
        AND ue.outreach_step = 'ping'
        AND ue.status = 'sent'
      )
    SQL

    # Delete orphaned ping emails that were generated but never sent
    execute <<~SQL
      DELETE FROM user_emails
      WHERE email_type = 'outreach'
      AND outreach_step = 'ping'
      AND status = 'generated'
      AND sent_at IS NULL
    SQL
  end

  def down
    # Irreversible — data was incorrect
  end
end
