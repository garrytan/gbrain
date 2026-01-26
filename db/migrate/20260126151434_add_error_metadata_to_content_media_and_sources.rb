class AddErrorMetadataToContentMediaAndSources < ActiveRecord::Migration[8.1]
  def change
    add_column :content_media, :error_metadata, :jsonb, default: {}
    add_column :content_sources, :error_metadata, :jsonb, default: {}
  end
end
