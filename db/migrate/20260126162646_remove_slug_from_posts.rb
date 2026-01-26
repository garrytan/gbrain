class RemoveSlugFromPosts < ActiveRecord::Migration[8.1]
  def change
    # All posts now use permaslugs for URL routing
    # The slug column is no longer needed
    remove_index :posts, :slug if index_exists?(:posts, :slug)
    remove_column :posts, :slug, :string
  end
end
