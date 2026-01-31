class AddHiddenStatusAndIndexes < ActiveRecord::Migration[8.1]
  def change
    # "hidden" is just a new value in the status string column - no schema change needed
    # Current statuses: draft, published, archived, rejected
    # Adding: hidden (posts accessible by URL but not listed in feeds)

    # Add index for status + display_date (admin views sort by this)
    add_index :posts, [:status, :display_date], name: 'index_posts_on_status_and_display_date'
  end
end
