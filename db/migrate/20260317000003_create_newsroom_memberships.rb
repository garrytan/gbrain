# frozen_string_literal: true

class CreateNewsroomMemberships < ActiveRecord::Migration[8.0]
  def up
    create_table :newsroom_memberships do |t|
      t.references :user, null: false, foreign_key: true
      t.references :newsroom, null: false, foreign_key: true
      t.string :role, null: false
      t.timestamps
    end
    add_index :newsroom_memberships, [:user_id, :newsroom_id], unique: true

    # Seed: give all existing admins owner role in all newsrooms
    execute <<~SQL
      INSERT INTO newsroom_memberships (user_id, newsroom_id, role, created_at, updated_at)
      SELECT u.id, n.id, 'owner', NOW(), NOW()
      FROM users u CROSS JOIN newsrooms n
      WHERE u.admin = true
    SQL
  end

  def down
    drop_table :newsroom_memberships
  end
end
