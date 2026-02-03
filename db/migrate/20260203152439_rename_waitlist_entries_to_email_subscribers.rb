class RenameWaitlistEntriesToEmailSubscribers < ActiveRecord::Migration[8.1]
  def change
    rename_table :waitlist_entries, :email_subscribers
    add_column :email_subscribers, :source_url, :string
    add_column :email_subscribers, :utm_params, :jsonb, default: {}

    # Rename index if it still has the old name (Postgres auto-renames on table rename)
    if index_name_exists?(:email_subscribers, "index_waitlist_entries_on_email")
      rename_index :email_subscribers, "index_waitlist_entries_on_email", "index_email_subscribers_on_email"
    end
  end
end
