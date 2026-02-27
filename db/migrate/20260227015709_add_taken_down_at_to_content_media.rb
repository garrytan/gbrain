class AddTakenDownAtToContentMedia < ActiveRecord::Migration[8.0]
  def change
    add_column :content_media, :taken_down_at, :datetime
    add_index :content_media, :taken_down_at, where: "taken_down_at IS NOT NULL", name: "index_content_media_on_taken_down"
  end
end
