class AddCompletenessStatusToContentBundles < ActiveRecord::Migration[8.1]
  def change
    add_column :content_bundles, :completeness_status, :string, default: "pending", null: false
    add_column :content_bundles, :incomplete_reason, :text

    add_index :content_bundles, :completeness_status
  end
end
