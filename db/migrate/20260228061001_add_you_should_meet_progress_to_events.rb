class AddYouShouldMeetProgressToEvents < ActiveRecord::Migration[8.1]
  def change
    add_column :events, :you_should_meet_progress, :string
  end
end
