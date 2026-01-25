class AddDeletedAtToContentMedia < ActiveRecord::Migration[8.1]
  def change
    add_column :content_media, :deleted_at, :datetime
    add_index :content_media, :deleted_at, where: "deleted_at IS NULL", name: "idx_content_media_not_deleted"
  end
end
