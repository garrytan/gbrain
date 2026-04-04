# frozen_string_literal: true

class CreateDoorkeeperTables < ActiveRecord::Migration[8.1]
  def change
    create_table :oauth_applications do |t|
      t.string  :name,         null: false
      t.string  :uid,          null: false
      t.string  :secret
      t.text    :redirect_uri
      t.string  :scopes,       null: false, default: ""
      t.boolean :confidential,  null: false, default: true
      t.timestamps null: false
    end

    add_index :oauth_applications, :uid, unique: true

    create_table :oauth_access_grants do |t|
      t.references :resource_owner,  null: false, type: :bigint
      t.references :application,     null: false
      t.string   :token,             null: false
      t.integer  :expires_in,        null: false
      t.text     :redirect_uri,      null: false
      t.string   :scopes,            null: false, default: ""
      t.datetime :created_at,        null: false
      t.datetime :revoked_at
      t.string   :code_challenge
      t.string   :code_challenge_method
    end

    add_index :oauth_access_grants, :token, unique: true
    add_foreign_key :oauth_access_grants, :users, column: :resource_owner_id

    create_table :oauth_access_tokens do |t|
      t.references :resource_owner, type: :bigint, index: true
      t.references :application,    type: :bigint
      t.string   :token,            null: false
      t.string   :refresh_token
      t.integer  :expires_in
      t.string   :scopes,           null: false, default: ""
      t.datetime :created_at,       null: false
      t.datetime :revoked_at
      t.string   :previous_refresh_token, null: false, default: ""
    end

    add_index :oauth_access_tokens, :token, unique: true
    add_index :oauth_access_tokens, :refresh_token, unique: true
    add_foreign_key :oauth_access_tokens, :users, column: :resource_owner_id

    # Pre-register OAuth apps for MCP clients.
    # Each app uses PKCE (public client, no secret needed).
    reversible do |dir|
      dir.up do
        execute <<~SQL
          INSERT INTO oauth_applications (name, uid, secret, redirect_uri, scopes, confidential, created_at, updated_at)
          VALUES
            ('Claude Desktop', 'claude-desktop', NULL, 'http://localhost', 'read write', false, NOW(), NOW()),
            ('Claude Code', 'claude-code', NULL, 'http://localhost', 'read write', false, NOW(), NOW()),
            ('ChatGPT', 'chatgpt', NULL, 'https://chatgpt.com/aip/g-callback', 'read write', false, NOW(), NOW())
        SQL
      end
    end
  end
end
