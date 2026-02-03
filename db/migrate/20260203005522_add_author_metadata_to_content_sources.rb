class AddAuthorMetadataToContentSources < ActiveRecord::Migration[8.1]
  def change
    add_column :content_sources, :author_expertise, :string
    add_column :content_sources, :publication_type, :string
  end
end
