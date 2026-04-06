class AddMeetingTranscriptColumns < ActiveRecord::Migration[8.1]
  def change
    add_column :meetings, :external_id, :string
    add_column :meetings, :discovery_source, :string
    add_index :meetings, [:discovery_source, :external_id], unique: true

    add_reference :news_scans, :meeting, foreign_key: true, null: true
  end
end
