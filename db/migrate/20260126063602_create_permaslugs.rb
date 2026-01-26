class CreatePermaslugs < ActiveRecord::Migration[8.1]
  def change
    create_table :permaslugs do |t|
      t.references :post, null: false, foreign_key: true
      t.string :slug, null: false
      t.boolean :primary, default: false, null: false

      t.timestamps
    end
    add_index :permaslugs, :slug, unique: true
  end
end
