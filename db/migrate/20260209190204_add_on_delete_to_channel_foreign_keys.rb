class AddOnDeleteToChannelForeignKeys < ActiveRecord::Migration[8.1]
  def change
    # SET NULL for optional belongs_to (channel_id is nullable)
    remove_foreign_key :user_memories, :channels
    add_foreign_key :user_memories, :channels, on_delete: :nullify

    remove_foreign_key :x_posts, :channels
    add_foreign_key :x_posts, :channels, on_delete: :nullify

    # CASCADE for dependent: :destroy associations
    remove_foreign_key :post_classifications, :channels
    add_foreign_key :post_classifications, :channels, on_delete: :cascade

    remove_foreign_key :user_channel_preferences, :channels
    add_foreign_key :user_channel_preferences, :channels, on_delete: :cascade
  end
end
