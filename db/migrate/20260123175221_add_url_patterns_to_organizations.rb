class AddUrlPatternsToOrganizations < ActiveRecord::Migration[8.1]
  def change
    add_column :organizations, :url_patterns, :jsonb, default: []
  end
end
