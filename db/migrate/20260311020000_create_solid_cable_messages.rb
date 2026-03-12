# frozen_string_literal: true

# solid_cable stores ActionCable messages in the database for cross-process
# pub/sub (web process ↔ SolidQueue worker). Required for dev environment
# where web and worker are separate processes.
#
# Schema matches solid_cable gem v3.0.12 expectations.
class CreateSolidCableMessages < ActiveRecord::Migration[8.0]
  def up
    return if table_exists?(:solid_cable_messages)

    create_table :solid_cable_messages do |t|
      t.binary :channel, limit: 1024, null: false
      t.binary :payload, limit: 536870912, null: false
      t.integer :channel_hash, limit: 8, null: false
      t.datetime :created_at, null: false
    end

    add_index :solid_cable_messages, :channel
    add_index :solid_cable_messages, :channel_hash
    add_index :solid_cable_messages, :created_at
  end

  def down
    drop_table :solid_cable_messages, if_exists: true
  end
end
