class AddContextAndWorkingDraftToChatConversations < ActiveRecord::Migration[8.1]
  def change
    add_column :chat_conversations, :context_type, :string
    add_column :chat_conversations, :context_id, :bigint
    add_column :chat_conversations, :working_draft, :jsonb
    add_index :chat_conversations, [:context_type, :context_id]
  end
end
