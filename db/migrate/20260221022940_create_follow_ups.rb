class CreateFollowUps < ActiveRecord::Migration[8.0]
  def change
    create_table :follow_ups do |t|
      t.references :user, null: false, foreign_key: true
      t.references :chat_conversation, null: true, foreign_key: true
      t.references :user_reply, null: true, foreign_key: { to_table: :user_replies }
      t.string :status, null: false, default: "pending"
      t.text :prompt, null: false
      t.text :context
      t.string :topic_category
      t.integer :priority, default: 0
      t.datetime :surfaced_at
      t.datetime :resolved_at
      t.datetime :expires_at
      t.references :resolved_by_memory, null: true, foreign_key: { to_table: :user_memories }
      t.timestamps
    end

    add_index :follow_ups, [:user_id, :status]
    add_index :follow_ups, [:user_id, :expires_at]
    add_index :follow_ups, :status

    add_index :chat_conversations, :updated_at
  end
end
