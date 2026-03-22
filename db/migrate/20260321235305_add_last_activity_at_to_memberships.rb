class AddLastActivityAtToMemberships < ActiveRecord::Migration[8.1]
  def change
    add_column :memberships, :last_activity_at, :datetime
    add_index :memberships, :last_activity_at

    reversible do |dir|
      dir.up do
        execute "UPDATE memberships SET last_activity_at = COALESCE(applied_at, created_at)"
      end
    end
  end
end
