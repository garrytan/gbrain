class CreateRaces < ActiveRecord::Migration[8.1]
  def change
    create_table :races do |t|
      t.references :election, null: false, foreign_key: true
      t.string :name
      t.string :jurisdiction
      t.string :district_type
      t.integer :district_number

      t.timestamps
    end
  end
end
