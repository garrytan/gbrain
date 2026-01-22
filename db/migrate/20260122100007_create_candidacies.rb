class CreateCandidacies < ActiveRecord::Migration[8.1]
  def change
    create_table :candidacies do |t|
      t.references :race, null: false, foreign_key: true
      t.references :person, null: false, foreign_key: true
      t.boolean :is_incumbent, default: false
      t.boolean :is_write_in, default: false
      t.boolean :withdrew, default: false
      t.date :withdrew_date
      t.string :campaign_website

      # Vote results
      t.integer :first_round_votes
      t.decimal :first_round_pct, precision: 5, scale: 2
      t.integer :final_votes
      t.decimal :final_pct, precision: 5, scale: 2

      # GL endorsement (first-class!)
      t.integer :gl_endorsement  # enum: endorsed, not_endorsed, no_position
      t.text :gl_reasoning       # Written in Garry's voice

      # Campaign data
      t.integer :funding_raised_cents
      t.integer :funding_spent_cents
      t.jsonb :policy_positions, default: {}  # {housing: "pro-building", ...}
      t.jsonb :endorsements, default: []      # [{org: "SF Chronicle", date: "2026-10-01"}, ...]

      t.timestamps
    end

    add_index :candidacies, [:race_id, :person_id], unique: true
  end
end
