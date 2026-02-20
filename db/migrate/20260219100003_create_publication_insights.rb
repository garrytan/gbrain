class CreatePublicationInsights < ActiveRecord::Migration[8.0]
  def change
    create_table :publication_insights do |t|
      t.references :publication, null: false, foreign_key: true, index: { unique: true }
      t.string :status, null: false, default: "pending"
      t.jsonb :observations, default: []
      t.jsonb :stats_snapshot, default: {}
      t.string :model_used
      t.string :last_error
      t.datetime :generated_at
      t.timestamps
    end
  end
end
