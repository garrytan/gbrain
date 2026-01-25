class AddBodyImagesProcessedAtToContentSources < ActiveRecord::Migration[8.1]
  def change
    add_column :content_sources, :body_images_processed_at, :datetime
  end
end
