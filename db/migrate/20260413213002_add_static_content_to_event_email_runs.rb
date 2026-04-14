class AddStaticContentToEventEmailRuns < ActiveRecord::Migration[8.1]
  def change
    add_column :event_email_runs, :static_subject, :text
    add_column :event_email_runs, :static_body, :text
  end
end
