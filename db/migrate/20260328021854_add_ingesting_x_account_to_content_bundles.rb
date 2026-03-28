class AddIngestingXAccountToContentBundles < ActiveRecord::Migration[8.1]
  def change
    add_reference :content_bundles, :ingesting_x_account, foreign_key: { to_table: :x_accounts }, null: true
  end
end
