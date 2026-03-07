class CreateShortLinks < ActiveRecord::Migration[8.1]
  def change
    create_table :short_links do |t|
      t.string :code, null: false, limit: 8
      t.text :original_url, null: false
      t.string :source
      t.integer :click_count, default: 0, null: false

      t.timestamps
    end

    add_index :short_links, :code, unique: true
    add_index :short_links, :original_url, unique: true
  end
end
