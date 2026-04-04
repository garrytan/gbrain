class AddChannelPostIndexToPostClassifications < ActiveRecord::Migration[8.1]
  disable_ddl_transaction!

  def change
    add_index :post_classifications, [:channel_id, :post_id],
      algorithm: :concurrently,
      name: "idx_post_classifications_channel_post",
      if_not_exists: true
  end
end
