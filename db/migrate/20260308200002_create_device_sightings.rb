class CreateDeviceSightings < ActiveRecord::Migration[8.1]
  def change
    create_table :device_sightings do |t|
      t.references :device_fingerprint, null: false, foreign_key: true
      t.references :user, null: false, foreign_key: true
      t.string :ip_address
      t.datetime :created_at, null: false
    end

    add_index :device_sightings, [:device_fingerprint_id, :user_id], unique: true
  end
end
