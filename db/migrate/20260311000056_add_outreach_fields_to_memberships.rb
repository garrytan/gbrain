class AddOutreachFieldsToMemberships < ActiveRecord::Migration[8.1]
  def change
    add_column :memberships, :outreach_step, :string
    add_column :memberships, :outreach_conversation_id, :bigint
    add_index :memberships, :outreach_conversation_id
    add_column :memberships, :ping_sent_at, :datetime
    add_index :memberships, :outreach_step
  end
end
