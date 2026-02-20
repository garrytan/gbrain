class CreateEventsAndEventInvitations < ActiveRecord::Migration[8.0]
  def change
    create_table :events do |t|
      t.string :name, null: false
      t.text :description
      t.datetime :event_date
      t.integer :capacity, default: 888

      t.timestamps
    end

    add_index :events, :name, unique: true

    create_table :event_invitations do |t|
      t.references :event, null: false, foreign_key: true
      t.references :user, null: false, foreign_key: true
      t.string :status, null: false, default: "awaiting_reply"
      t.datetime :invited_at
      t.datetime :responded_at
      t.datetime :confirmed_at
      t.datetime :declined_at

      t.timestamps
    end

    add_index :event_invitations, [:event_id, :user_id], unique: true
    add_index :event_invitations, [:event_id, :status]
  end
end
