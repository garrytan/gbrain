class AddThumbnailToContentMedia < ActiveRecord::Migration[8.1]
  def change
    add_reference :content_media, :thumbnail,
      foreign_key: { to_table: :content_media },
      index: true
  end
end
