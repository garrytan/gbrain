class AddVisualDescriptionToContentMedia < ActiveRecord::Migration[8.1]
  def change
    add_column :content_media, :visual_description, :text
  end
end
