class CreateAwards < ActiveRecord::Migration[8.0]
  def change
    create_table :awards do |t|
      t.integer :year, null: false
      t.string :name, null: false
      t.string :tagline
      t.datetime :opens_at, null: false
      t.datetime :closes_at, null: false
      t.timestamps
    end

    add_index :awards, :year, unique: true
  end
end
