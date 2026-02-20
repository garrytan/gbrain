class AddDripCampaignFields < ActiveRecord::Migration[8.0]
  def change
    # Event campaign settings
    add_column :events, :score_threshold, :integer, default: nil
    add_column :events, :auto_invite_enabled, :boolean, default: false, null: false
    add_column :events, :drip_interval_days, :integer, default: 3, null: false

    # EventInvitation drip tracking
    add_column :event_invitations, :drip_step, :integer, default: 0, null: false
    add_column :event_invitations, :last_drip_at, :datetime
    add_column :event_invitations, :next_drip_at, :datetime

    add_index :event_invitations, :next_drip_at, where: "next_drip_at IS NOT NULL"
  end
end
