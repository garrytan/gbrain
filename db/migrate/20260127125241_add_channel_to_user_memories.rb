class AddChannelToUserMemories < ActiveRecord::Migration[8.0]
  def change
    add_reference :user_memories, :channel, foreign_key: true, null: true
    add_index :user_memories, [:user_id, :channel_id]
  end
end
