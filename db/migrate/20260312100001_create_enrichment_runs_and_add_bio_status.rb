class CreateEnrichmentRunsAndAddBioStatus < ActiveRecord::Migration[7.2]
  def change
    create_table :enrichment_runs do |t|
      t.references :election, null: false, foreign_key: true

      # BatchRunLifecycle columns
      t.string :status, default: "pending", null: false
      t.integer :total_count, default: 0, null: false
      t.integer :generated_count, default: 0, null: false
      t.integer :skipped_count, default: 0, null: false
      t.integer :approved_count, default: 0, null: false
      t.integer :sent_count, default: 0, null: false # unused, BatchRunLifecycle compat
      t.datetime :generation_started_at
      t.datetime :generation_completed_at
      t.datetime :sent_at       # unused, BatchRunLifecycle compat
      t.datetime :deleted_at    # soft delete
      t.text :special_instructions

      t.timestamps
    end

    add_column :candidacies, :bio_status, :string
    add_reference :candidacies, :enrichment_run, foreign_key: true, null: true
  end
end
