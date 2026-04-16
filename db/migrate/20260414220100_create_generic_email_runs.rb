class CreateGenericEmailRuns < ActiveRecord::Migration[8.1]
  def change
    create_table :generic_email_runs do |t|
      t.string :name
      t.string :email_type, default: "initial_invite", null: false
      t.string :status, default: "pending", null: false
      t.jsonb :audience_filter, default: {}, null: false
      t.jsonb :blocks, default: [], null: false
      t.integer :total_count, default: 0, null: false
      t.integer :generated_count, default: 0, null: false
      t.integer :approved_count, default: 0, null: false
      t.integer :sent_count, default: 0, null: false
      t.integer :skipped_count, default: 0, null: false
      t.string :triggered_by
      t.text :special_instructions
      t.datetime :generation_started_at
      t.datetime :generation_completed_at
      t.datetime :sent_at
      t.datetime :deleted_at

      t.timestamps
    end

    add_index :generic_email_runs, :status
    add_index :generic_email_runs, :deleted_at

    add_reference :user_emails, :generic_email_run, null: true, foreign_key: true, index: true
  end
end
