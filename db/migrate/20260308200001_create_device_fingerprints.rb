class CreateDeviceFingerprints < ActiveRecord::Migration[8.1]
  def change
    create_table :device_fingerprints do |t|
      t.uuid :device_id, null: false
      t.string :fingerprint_hash
      t.jsonb :components, default: {}
      t.datetime :first_seen_at, null: false
      t.datetime :last_seen_at, null: false
      t.timestamps
    end

    add_index :device_fingerprints, :device_id, unique: true
    add_index :device_fingerprints, :fingerprint_hash
  end
end
