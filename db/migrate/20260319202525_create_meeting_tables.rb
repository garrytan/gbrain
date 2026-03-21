class CreateMeetingTables < ActiveRecord::Migration[8.0]
  def change
    create_table :meetings do |t|
      t.string :title, null: false
      t.string :body_name
      t.string :status, null: false, default: "scheduled"
      t.datetime :starts_at
      t.datetime :ends_at
      t.string :agenda_url
      t.jsonb :metadata, default: {}
      t.references :office, null: true, foreign_key: true
      t.references :content_source, null: true, foreign_key: true
      t.text :recap
      t.timestamps
    end
    add_index :meetings, :status

    create_table :meeting_agenda_items do |t|
      t.references :meeting, null: false, foreign_key: true
      t.references :channel, null: true, foreign_key: true
      t.string :number
      t.string :title, null: false
      t.text :description
      t.text :summary
      t.string :status, null: false, default: "scheduled"
      t.boolean :featured, default: false
      t.jsonb :metadata, default: {}
      t.timestamps
    end

    create_table :meeting_participants do |t|
      t.references :meeting, null: false, foreign_key: true
      t.references :person, null: false, foreign_key: true
      t.string :role, null: false
      t.string :title
      t.boolean :present, default: false
      t.timestamps
    end
    add_index :meeting_participants, [:meeting_id, :person_id], unique: true

    create_table :meeting_events do |t|
      t.references :meeting, null: false, foreign_key: true
      t.references :person, null: true, foreign_key: true
      t.references :meeting_agenda_item, null: true, foreign_key: true
      t.string :entry_type, null: false
      t.text :body, null: false
      t.string :speaker_role
      t.string :motion_result
      t.string :motion_result_summary
      t.text :motion_text
      t.references :moved_by, null: true, foreign_key: { to_table: :people }
      t.references :seconded_by, null: true, foreign_key: { to_table: :people }
      t.boolean :off_camera, default: false
      t.string :related_url
      t.datetime :occurred_at
      t.jsonb :metadata, default: {}
      t.timestamps
    end

    create_table :meeting_broadcasts do |t|
      t.references :meeting, null: false, foreign_key: true
      t.string :stream_url
      t.string :recording_url
      t.datetime :live_at
      t.datetime :ended_live_at
      t.timestamps
    end

    create_table :meeting_chat_messages do |t|
      t.references :meeting, null: false, foreign_key: true
      t.references :meeting_broadcast, null: true, foreign_key: true
      t.references :user, null: false, foreign_key: true
      t.text :body, null: false
      t.string :username, null: false
      t.datetime :occurred_at
      t.timestamps
    end

    create_table :meeting_vote_tallies do |t|
      t.references :meeting_event, null: false, foreign_key: true
      t.references :person, null: false, foreign_key: true
      t.string :vote, null: false
      t.timestamps
    end
    add_index :meeting_vote_tallies, [:meeting_event_id, :person_id], unique: true

    create_table :meeting_agenda_item_interests do |t|
      t.references :meeting_agenda_item, null: false, foreign_key: true
      t.references :user, null: false, foreign_key: true
      t.timestamps
    end
    add_index :meeting_agenda_item_interests, [:meeting_agenda_item_id, :user_id],
              unique: true, name: "idx_agenda_item_interests_unique"
  end
end
