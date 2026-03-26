class AddReasonAndStatusToActionGroupMemberships < ActiveRecord::Migration[8.1]
  def change
    add_column :action_group_memberships, :reason, :text
    add_column :action_group_memberships, :status, :string, default: "approved", null: false
  end
end
