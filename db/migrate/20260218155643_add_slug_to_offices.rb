class AddSlugToOffices < ActiveRecord::Migration[8.1]
  def up
    add_column :offices, :slug, :string

    # Backfill slugs for existing offices
    Office.reset_column_information
    Office.where(slug: nil).find_each(&:save!)

    add_index :offices, :slug, unique: true
  end

  def down
    remove_index :offices, :slug
    remove_column :offices, :slug
  end
end
