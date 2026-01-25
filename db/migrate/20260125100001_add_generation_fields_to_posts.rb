class AddGenerationFieldsToPosts < ActiveRecord::Migration[7.1]
  def change
    add_column :posts, :structured_content, :jsonb, default: {}, null: false
    # Schema: { "tldr": "...", "body": "...", "call_to_action": { "type", "text", "url", "deadline" } }

    add_column :posts, :generation_status, :string, default: "manual", null: false
    # Values: manual, generating, generated, edited, failed

    add_column :posts, :generated_at, :datetime
    add_column :posts, :approved_at, :datetime
    add_column :posts, :approved_by_id, :bigint

    add_index :posts, :generation_status
    add_index :posts, :approved_by_id
    add_index :posts, [:status, :published_at]
  end
end
