class AddFeedFieldsToContentBundles < ActiveRecord::Migration[8.1]
  def change
    add_column :content_bundles, :feed_eligible, :boolean, default: true
    add_column :content_bundles, :display_headline, :string
    add_column :content_bundles, :primary_author, :string
    add_column :content_bundles, :published_at, :datetime

    add_index :content_bundles, [:feed_eligible, :published_at]
  end
end
