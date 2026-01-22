class CreateChatConversations < ActiveRecord::Migration[8.1]
  def change
    create_table :chat_conversations do |t|
      t.references :user, null: false, foreign_key: true
      t.string :title
      t.integer :message_count

      t.timestamps
    end
  end
end
