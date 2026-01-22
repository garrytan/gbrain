class CreateCandidates < ActiveRecord::Migration[8.1]
  def change
    create_table :candidates do |t|
      t.references :race, null: false, foreign_key: true
      t.string :name
      t.string :party
      t.integer :gl_endorsement
      t.text :endorsement_reasoning
      t.jsonb :positions
      t.text :bio_summary
      t.string :campaign_url

      t.timestamps
    end
  end
end
