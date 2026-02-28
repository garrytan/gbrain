class CreateFunnelSnapshots < ActiveRecord::Migration[8.0]
  def change
    create_table :funnel_snapshots do |t|
      t.date :date, null: false
      t.integer :visitors          # nullable — nil means PostHog API failed
      t.integer :signups, null: false
      t.integer :applications, null: false
      t.timestamps
    end
    add_index :funnel_snapshots, :date, unique: true
  end
end
