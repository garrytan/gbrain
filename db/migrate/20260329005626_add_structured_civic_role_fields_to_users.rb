class AddStructuredCivicRoleFieldsToUsers < ActiveRecord::Migration[8.0]
  def up
    add_column :users, :elected_official_office, :text
    add_column :users, :elected_official_jurisdiction, :text
    add_column :users, :member_of_press, :boolean, default: false, null: false
    add_column :users, :press_outlet, :text
    add_column :users, :press_role, :text

    # Migrate existing free-text descriptions into the structured office field (~20 records)
    execute <<~SQL
      UPDATE users
      SET elected_official_office = elected_official_description
      WHERE elected_official = true
        AND elected_official_description IS NOT NULL
        AND elected_official_description != ''
    SQL

    # Keep elected_official_description for now (expand-then-contract).
    # Drop it in a follow-up PR after this code is running in production.
  end

  def down
    remove_column :users, :elected_official_office
    remove_column :users, :elected_official_jurisdiction
    remove_column :users, :member_of_press
    remove_column :users, :press_outlet
    remove_column :users, :press_role
  end
end
