class CreateJurisdictions < ActiveRecord::Migration[8.1]
  def change
    create_table :jurisdictions do |t|
      t.references :parent, foreign_key: { to_table: :jurisdictions }
      t.string :code, null: false
      t.string :name, null: false
      t.string :jurisdiction_type  # federal, state, county, municipal
      t.boolean :is_consolidated_city_county, default: false
      t.jsonb :voting_methods, default: {}  # {primary: "top_two_jungle", general: "plurality"}
      t.jsonb :metadata, default: {}

      t.timestamps
    end

    add_index :jurisdictions, :code, unique: true
  end
end
