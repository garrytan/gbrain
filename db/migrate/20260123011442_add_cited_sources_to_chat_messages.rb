class AddCitedSourcesToChatMessages < ActiveRecord::Migration[8.1]
  def change
    add_column :chat_messages, :cited_source_ids, :jsonb, default: []
  end
end
