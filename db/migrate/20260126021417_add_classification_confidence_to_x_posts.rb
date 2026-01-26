class AddClassificationConfidenceToXPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :x_posts, :classification_confidence, :string
  end
end
