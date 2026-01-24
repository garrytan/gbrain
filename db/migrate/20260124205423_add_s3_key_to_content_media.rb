class AddS3KeyToContentMedia < ActiveRecord::Migration[8.1]
  def change
    add_column :content_media, :s3_key, :string
  end
end
