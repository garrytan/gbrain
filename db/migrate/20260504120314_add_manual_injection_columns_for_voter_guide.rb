class AddManualInjectionColumnsForVoterGuide < ActiveRecord::Migration[8.0]
  def change
    add_column :elections, :slug, :string
    add_index :elections, :slug, unique: true

    add_column :races, :summary, :text
    add_column :races, :slug, :string
    add_index :races, [:election_id, :slug], unique: true

    add_column :candidacies, :role_title, :string

    add_column :organizations, :logo_url, :string
    add_column :organizations, :accent_color, :string
  end
end
