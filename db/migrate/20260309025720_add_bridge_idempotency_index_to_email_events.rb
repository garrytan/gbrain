class AddBridgeIdempotencyIndexToEmailEvents < ActiveRecord::Migration[8.0]
  disable_ddl_transaction!

  def up
    execute <<~SQL
      CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_email_events_bridge_idempotency
      ON email_events (resend_email_id, user_id, event_type, (payload->>'short_link_id'))
      WHERE payload->>'source' = 'gli_st_bridge'
    SQL
  end

  def down
    execute <<~SQL
      DROP INDEX IF EXISTS idx_email_events_bridge_idempotency
    SQL
  end
end
