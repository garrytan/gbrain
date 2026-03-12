class AddMembershipVersionToMemberships < ActiveRecord::Migration[8.1]
  def up
    add_column :memberships, :membership_version, :integer

    # All existing memberships are v1 (welcome email flow)
    execute "UPDATE memberships SET membership_version = 1"

    change_column_default :memberships, :membership_version, 1
    change_column_null :memberships, :membership_version, false
  end

  def down
    remove_column :memberships, :membership_version
  end
end
