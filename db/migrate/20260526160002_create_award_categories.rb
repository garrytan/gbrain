class CreateAwardCategories < ActiveRecord::Migration[8.0]
  def change
    create_table :award_categories do |t|
      t.references :award, null: false, foreign_key: true
      t.string :slug, null: false
      t.string :name, null: false
      t.text :description
      t.integer :position, null: false, default: 0
      t.timestamps
    end

    add_index :award_categories, [:award_id, :slug], unique: true
    add_index :award_categories, [:award_id, :position]
  end
end
