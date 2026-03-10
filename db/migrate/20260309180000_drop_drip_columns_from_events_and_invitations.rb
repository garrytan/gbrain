class DropDripColumnsFromEventsAndInvitations < ActiveRecord::Migration[8.0]
  def change
    # Events: drip template fields and confirmation custom templates (replaced by AI email pipeline)
    remove_column :events, :drip_1_subject, :string
    remove_column :events, :drip_1_body, :text
    remove_column :events, :drip_2_subject, :string
    remove_column :events, :drip_2_body, :text
    remove_column :events, :drip_3_subject, :string
    remove_column :events, :drip_3_body, :text
    remove_column :events, :confirmation_subject, :string
    remove_column :events, :confirmation_body, :text
    remove_column :events, :drip_interval_days, :integer, default: 3, null: false

    # EventInvitations: drip scheduling state (no longer used — emails sent via AI pipeline)
    remove_column :event_invitations, :drip_step, :integer, default: 0, null: false
    remove_column :event_invitations, :next_drip_at, :datetime
    remove_column :event_invitations, :last_drip_at, :datetime
  end
end
