class CreateEventMeetingGroupsAndEmails < ActiveRecord::Migration[8.1]
  def change
    create_table :event_meeting_groups do |t|
      t.references :event, null: false, foreign_key: true
      t.string :name, null: false
      t.text :connection_theme
      t.jsonb :talking_points, default: []
      t.jsonb :member_profiles, default: []
      t.integer :position, default: 0
      t.timestamps
    end

    create_table :event_meeting_emails do |t|
      t.references :event, null: false, foreign_key: true
      t.references :event_meeting_group, null: false, foreign_key: true
      t.references :user, null: false, foreign_key: true
      t.string :subject
      t.string :status, default: "draft"
      t.string :error_message
      t.datetime :sent_at
      t.string :sent_message_id
      t.timestamps
    end

    add_column :events, :you_should_meet_generated_at, :datetime
    add_column :events, :you_should_meet_status, :string, default: "idle"
  end
end
