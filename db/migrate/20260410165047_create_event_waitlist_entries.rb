class CreateEventWaitlistEntries < ActiveRecord::Migration[8.1]
  def change
    create_table :event_waitlist_entries do |t|
      t.references :event, null: false, foreign_key: true
      t.references :user, null: false, foreign_key: true
      t.timestamps
    end

    add_index :event_waitlist_entries, [:event_id, :user_id], unique: true
  end
end
