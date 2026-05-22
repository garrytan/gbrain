class AddBulletsToOrganizations < ActiveRecord::Migration[8.0]
  def change
    add_column :organizations, :bullets, :jsonb, default: [], null: false
  end
end
