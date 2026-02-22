class AddChannelToChatMessages < ActiveRecord::Migration[8.0]
  def change
    add_reference :chat_messages, :channel, foreign_key: true, null: true
    add_column :chat_messages, :classified_at, :datetime
    add_index :chat_messages, [:role, :channel_id],
              name: "index_chat_messages_on_role_and_channel",
              where: "role = 'user' AND channel_id IS NOT NULL"
  end
end
