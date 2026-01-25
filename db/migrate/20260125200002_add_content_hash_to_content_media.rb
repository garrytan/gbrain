class AddContentHashToContentMedia < ActiveRecord::Migration[8.1]
  def change
    add_column :content_media, :content_hash, :string
    add_column :content_media, :duplicate_of_id, :bigint

    add_index :content_media, :content_hash
    add_foreign_key :content_media, :content_media, column: :duplicate_of_id
  end
end
