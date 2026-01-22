class CreateOffices < ActiveRecord::Migration[8.1]
  def change
    create_table :offices do |t|
      t.references :jurisdiction, null: false, foreign_key: true
      t.string :title, null: false
      t.string :level  # federal, state, county, municipal, regional, judicial
      t.integer :term_years
      t.integer :term_limit  # null = no limit
      t.string :voting_method  # ranked_choice, plurality, etc.
      t.boolean :is_districted, default: false
      t.integer :district_count
      t.boolean :nonpartisan, default: false
      t.jsonb :metadata, default: {}

      t.timestamps
    end

    add_index :offices, [:jurisdiction_id, :title], unique: true
  end
end
