class CreateTeamMembers < ActiveRecord::Migration[8.1]
  def change
    create_table :team_members do |t|
      t.string :name, null: false
      t.string :title, null: false
      t.text :bio
      t.integer :display_order, null: false, default: 0

      t.timestamps
    end
    add_index :team_members, :display_order
  end
end
