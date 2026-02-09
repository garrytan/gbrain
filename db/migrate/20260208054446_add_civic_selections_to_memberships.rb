class AddCivicSelectionsToMemberships < ActiveRecord::Migration[8.1]
  def change
    add_column :memberships, :civic_issues_selected, :jsonb, default: []
    add_column :memberships, :civic_engagement_selected, :jsonb, default: []
  end
end
