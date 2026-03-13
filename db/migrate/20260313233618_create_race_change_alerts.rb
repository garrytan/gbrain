class CreateRaceChangeAlerts < ActiveRecord::Migration[8.1]
  def change
    create_table :race_change_alerts do |t|
      t.references :election, null: false, foreign_key: true
      t.references :race, null: false, foreign_key: true
      t.references :candidacy, foreign_key: true
      t.references :person, foreign_key: true
      t.string :change_type, null: false
      t.string :person_name, null: false
      t.string :status, default: "pending", null: false
      t.text :evidence_summary
      t.jsonb :source_urls, default: []
      t.string :confidence
      t.datetime :detected_at
      t.datetime :resolved_at
      t.timestamps
    end

    add_index :race_change_alerts, [:race_id, :change_type, :person_name],
              unique: true, where: "status = 'pending'",
              name: "idx_race_change_alerts_pending_dedup"
  end
end
