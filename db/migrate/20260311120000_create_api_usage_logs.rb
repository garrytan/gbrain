class CreateApiUsageLogs < ActiveRecord::Migration[8.0]
  def change
    create_table :api_usage_logs do |t|
      t.string :service, null: false
      t.string :operation, null: false
      t.string :model
      t.integer :input_tokens
      t.integer :output_tokens
      t.decimal :estimated_cost_cents, precision: 10, scale: 4
      t.integer :duration_ms
      t.string :status, default: "success"
      t.string :error_class
      t.string :caller_class
      t.string :correlation_id
      t.references :user, foreign_key: true, null: true
      t.jsonb :metadata, default: {}
      t.datetime :recorded_at, null: false
      t.timestamps
    end

    add_index :api_usage_logs, [:service, :created_at]
    add_index :api_usage_logs, [:model, :created_at]
    add_index :api_usage_logs, [:user_id, :created_at]
    add_index :api_usage_logs, :created_at
    add_index :api_usage_logs, :correlation_id, where: "correlation_id IS NOT NULL"
    add_index :api_usage_logs, :recorded_at
  end
end
