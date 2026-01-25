class AddPostWorthinessToContentBundles < ActiveRecord::Migration[7.1]
  def change
    add_column :content_bundles, :post_worthy, :boolean
    add_column :content_bundles, :post_worthy_reasoning, :text
    add_column :content_bundles, :worthiness_evaluated_at, :datetime

    add_index :content_bundles, :post_worthy
  end
end
