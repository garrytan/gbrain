class CreateBallotMeasures < ActiveRecord::Migration[8.1]
  def change
    create_table :ballot_measures do |t|
      t.references :election, null: false, foreign_key: true
      t.string :identifier
      t.string :title
      t.text :official_summary
      t.integer :gl_position
      t.text :gl_reasoning
      t.text :plain_english_summary

      t.timestamps
    end
  end
end
