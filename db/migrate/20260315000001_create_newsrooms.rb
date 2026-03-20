# frozen_string_literal: true

class CreateNewsrooms < ActiveRecord::Migration[8.0]
  def up
    create_table :newsrooms do |t|
      t.string :name, null: false
      t.string :slug, null: false
      t.string :outlet_module, null: false
      t.timestamps
    end
    add_index :newsrooms, :slug, unique: true
    add_index :newsrooms, :outlet_module, unique: true

    # Seed in migration — code depends on these records existing.
    Newsroom.create!(name: "Garry's List", slug: "garrys-list", outlet_module: "GarrysList")
    Newsroom.create!(name: "Root Access", slug: "root-access", outlet_module: "RootAccess")
  end

  def down
    drop_table :newsrooms
  end
end
