class CreateFocusDistricts < ActiveRecord::Migration[8.1]
  def change
    create_table :focus_districts do |t|
      t.string :name, null: false
      t.text :description
      t.integer :display_order, null: false, default: 0
      t.boolean :active, null: false, default: true

      t.timestamps
    end
    add_index :focus_districts, :display_order
  end
end
