# frozen_string_literal: true

# Per-user API keys for MCP and CLI authentication.
# Replaces the shared API key (credentials[:api][:tools_key]) with per-user keys
# that carry scopes and can be individually revoked.
#
# Auth flow: Bearer token → SHA-256 digest → lookup api_keys.token_digest
# The raw token is only visible once (on creation), never stored.
class CreateApiKeys < ActiveRecord::Migration[8.1]
  def change
    create_table :api_keys do |t|
      t.references :user, null: false, foreign_key: true
      t.string :token_digest, null: false
      t.string :name, null: false
      t.string :scopes, null: false, default: "read write"
      t.datetime :last_used_at
      t.datetime :revoked_at
      t.timestamps
    end

    add_index :api_keys, :token_digest, unique: true
    add_index :api_keys, [:user_id, :revoked_at], name: "index_api_keys_on_user_active"
  end
end
