class CreateEventEmailRuns < ActiveRecord::Migration[8.0]
  def change
    create_table :event_email_runs do |t|
      t.references :event, null: false, foreign_key: true
      t.string :email_type, null: false
      t.string :status, null: false, default: "pending"
      t.text :special_instructions
      t.integer :total_count, null: false, default: 0
      t.integer :generated_count, null: false, default: 0
      t.integer :approved_count, null: false, default: 0
      t.integer :sent_count, null: false, default: 0
      t.integer :skipped_count, null: false, default: 0
      t.string :triggered_by
      t.datetime :generation_started_at
      t.datetime :generation_completed_at
      t.datetime :sent_at
      t.datetime :deleted_at

      t.timestamps
    end

    add_index :event_email_runs, [:event_id, :email_type, :created_at]
  end
end
