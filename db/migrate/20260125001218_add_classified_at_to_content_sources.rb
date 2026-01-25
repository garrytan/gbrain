class AddClassifiedAtToContentSources < ActiveRecord::Migration[8.1]
  def change
    add_column :content_sources, :classified_at, :datetime
    add_index :content_sources, :classified_at
  end
end
