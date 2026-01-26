class AddProcessingStatusToContentMedia < ActiveRecord::Migration[8.1]
  def change
    add_column :content_media, :processing_status, :string, default: "pending", null: false
    add_column :content_media, :last_error, :text
    add_column :content_media, :error_count, :integer, default: 0, null: false
    add_column :content_media, :last_attempted_at, :datetime

    add_index :content_media, :processing_status
    add_index :content_media, [:processing_status, :error_count]
  end
end
