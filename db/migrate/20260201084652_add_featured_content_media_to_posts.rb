class AddFeaturedContentMediaToPosts < ActiveRecord::Migration[8.1]
  def change
    add_reference :posts, :featured_content_media, foreign_key: { to_table: :content_media }, null: true
  end
end
