class AddCleanContentToContentSources < ActiveRecord::Migration[8.1]
  def change
    add_column :content_sources, :clean_content, :text
  end
end
