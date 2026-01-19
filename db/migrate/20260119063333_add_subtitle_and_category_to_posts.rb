class AddSubtitleAndCategoryToPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :posts, :subtitle, :text
    add_column :posts, :category, :string
    add_column :posts, :image_caption, :text
  end
end
