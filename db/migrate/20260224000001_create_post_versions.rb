class CreatePostVersions < ActiveRecord::Migration[8.0]
  def change
    create_table :post_versions do |t|
      t.references :post, null: false, foreign_key: true
      t.integer :version_number, null: false
      t.jsonb :content_snapshot, null: false, default: {}
      t.jsonb :edit_log, null: false, default: []
      t.references :superseded_by_processing_run, null: true,
                   foreign_key: { to_table: :processing_runs }
      t.string :snapshot_trigger, null: false
      t.datetime :generated_at
      t.timestamps
    end

    add_index :post_versions, [:post_id, :version_number], unique: true
    add_index :post_versions, [:post_id, :snapshot_trigger]
  end
end
