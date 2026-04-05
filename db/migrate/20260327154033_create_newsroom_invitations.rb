# frozen_string_literal: true

class CreateNewsroomInvitations < ActiveRecord::Migration[8.1]
  def change
    create_table :newsroom_invitations do |t|
      t.references :newsroom, null: false, foreign_key: true
      t.references :invited_by, null: false, foreign_key: { to_table: :users }
      t.references :accepted_by, null: true, foreign_key: { to_table: :users }
      t.string :role, null: false
      t.string :token, null: false
      t.string :email
      t.datetime :expires_at, null: false
      t.datetime :accepted_at
      t.timestamps
    end

    add_index :newsroom_invitations, :expires_at
    add_index :newsroom_invitations, :token, unique: true
  end
end
