class AddVoterGuideUrlsToOrganizations < ActiveRecord::Migration[8.1]
  def change
    add_column :organizations, :voter_guide_urls, :jsonb
  end
end
