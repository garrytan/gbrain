class AddTranscriptUrlToMeetings < ActiveRecord::Migration[8.1]
  def change
    add_column :meetings, :transcript_url, :string
  end
end
