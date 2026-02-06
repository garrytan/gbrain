class CreateCronLogs < ActiveRecord::Migration[8.1]
  def change
    create_table :cron_logs do |t|
      t.string :task_key, null: false
      t.datetime :started_at, null: false
      t.datetime :completed_at
      t.string :status, null: false, default: "running"
      t.text :error_message
      t.integer :duration_ms
      t.timestamps
    end

    add_index :cron_logs, :task_key
    add_index :cron_logs, [:task_key, :started_at]
  end
end
