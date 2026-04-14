class AddCivicAlertV2Fields < ActiveRecord::Migration[8.1]
  def change
    add_column :civic_alerts, :action_deadline, :datetime
    add_column :civic_alerts, :cta_text, :text
    add_column :civic_alerts, :issue_framing, :text

    add_index :civic_alerts, :action_deadline

    # Backfill: set action_deadline to meeting's starts_at for existing alerts
    reversible do |dir|
      dir.up do
        execute <<~SQL
          UPDATE civic_alerts
          SET action_deadline = meetings.starts_at
          FROM meetings
          WHERE civic_alerts.meeting_id = meetings.id
            AND civic_alerts.action_deadline IS NULL
        SQL
      end
    end
  end
end
