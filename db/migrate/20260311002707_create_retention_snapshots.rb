class CreateRetentionSnapshots < ActiveRecord::Migration[8.1]
  def change
    create_table :retention_snapshots do |t|
      t.date :week_start, null: false
      t.integer :wau_count, null: false, default: 0
      t.bigint :wau_user_ids, array: true, default: []
      t.timestamps
    end
    add_index :retention_snapshots, :week_start, unique: true
  end
end
