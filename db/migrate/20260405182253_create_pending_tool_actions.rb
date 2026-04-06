class CreatePendingToolActions < ActiveRecord::Migration[8.1]
  def change
    create_table :pending_tool_actions do |t|
      t.references :chat_conversation, foreign_key: true, null: false
      t.references :chat_message, foreign_key: true, null: true
      t.references :user, foreign_key: true, null: false
      t.references :confirmed_by, foreign_key: { to_table: :users }, null: true
      t.string :tool_name, null: false
      t.string :status, null: false, default: "pending"
      t.jsonb :proposal_data, null: false, default: {}
      t.jsonb :preview_data, null: false, default: {}
      t.text :result_message
      t.datetime :confirmed_at
      t.datetime :expires_at
      t.integer :lock_version, default: 0
      t.timestamps
    end

    add_index :pending_tool_actions, :status
    add_index :pending_tool_actions, [:chat_conversation_id, :status]
  end
end
