class CreateActionGroupMemberships < ActiveRecord::Migration[8.1]
  def change
    create_table :action_group_memberships do |t|
      t.references :action_group, null: false, foreign_key: true
      t.references :user, null: false, foreign_key: true

      t.timestamps
    end
    add_index :action_group_memberships, [:action_group_id, :user_id], unique: true
  end
end
