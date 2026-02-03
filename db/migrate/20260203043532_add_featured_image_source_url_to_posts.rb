class AddFeaturedImageSourceUrlToPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :posts, :featured_image_source_url, :string
  end
end
