class AddThreadFieldsToContentSources < ActiveRecord::Migration[8.1]
  def change
    add_column :content_sources, :conversation_id, :string
    add_column :content_sources, :in_reply_to_tweet_id, :string
    add_column :content_sources, :thread_position, :integer
    add_reference :content_sources, :parent_content_source,
                  foreign_key: { to_table: :content_sources }, null: true
    add_column :content_sources, :relationship_type, :string

    add_index :content_sources, :conversation_id
  end
end
