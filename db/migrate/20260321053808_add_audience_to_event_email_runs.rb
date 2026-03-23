class AddAudienceToEventEmailRuns < ActiveRecord::Migration[8.1]
  def change
    add_column :event_email_runs, :audience, :string, default: "all", null: false
  end
end
