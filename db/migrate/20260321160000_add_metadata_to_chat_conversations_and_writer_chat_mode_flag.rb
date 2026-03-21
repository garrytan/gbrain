class AddMetadataToChatConversationsAndWriterChatModeFlag < ActiveRecord::Migration[8.1]
  def up
    add_column :chat_conversations, :metadata, :jsonb, default: {}

    execute <<~SQL
      INSERT INTO feature_flags (key, description, enabled, created_at, updated_at)
      VALUES ('writer_chat_mode', 'Enable new Writer Chat-first editorial interface (hides legacy admin bar controls)', true, NOW(), NOW())
      ON CONFLICT (key) DO UPDATE SET description = EXCLUDED.description
    SQL
  end

  def down
    remove_column :chat_conversations, :metadata

    FeatureFlag.find_by(key: "writer_chat_mode")&.destroy
  end
end
