class AddPublicationToContentSources < ActiveRecord::Migration[8.1]
  def change
    add_reference :content_sources, :publication, null: true, foreign_key: true
    add_index :content_sources, [:publication_id, :created_at]
  end
end
