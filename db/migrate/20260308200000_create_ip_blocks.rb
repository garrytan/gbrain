# IP blocking table — stores both blocklist and allowlist entries.
#
# ═══ Schema ═══
#
#   ip_cidr    inet     IP or CIDR range (e.g. "1.2.3.4", "1.2.3.0/24")
#   block_type integer  0 = block, 1 = allow (allowlist overrides blocks)
#   reason     text     Why this IP was blocked/allowed
#   blocked_by references  Admin who created the entry
#   expires_at datetime    Optional expiry (nil = permanent)
#
# ═══ Indexes ═══
#
#   GiST on ip_cidr        — fast containment queries (<<= operator)
#   Unique on (ip_cidr, block_type) — prevent duplicate entries
#
class CreateIpBlocks < ActiveRecord::Migration[8.1]
  def change
    create_table :ip_blocks do |t|
      t.column :ip_cidr, :inet, null: false
      t.integer :block_type, null: false, default: 0
      t.text :reason
      t.references :blocked_by, null: false, foreign_key: { to_table: :users }
      t.datetime :expires_at
      t.timestamps
    end

    add_index :ip_blocks, :ip_cidr, using: :gist, opclass: :inet_ops
    add_index :ip_blocks, [:ip_cidr, :block_type], unique: true
  end
end
