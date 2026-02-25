class AddInboxStatusConversationIdIndexToUserReplies < ActiveRecord::Migration[8.0]
  disable_ddl_transaction!

  def change
    add_index :user_replies, [:inbox_status, :conversation_id],
              name: "index_user_replies_on_inbox_status_and_conversation_id",
              algorithm: :concurrently
  end
end
