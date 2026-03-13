class AddExtractedProfileDataToMemberships < ActiveRecord::Migration[8.1]
  def change
    add_column :memberships, :extracted_profile_data, :jsonb, default: {}
  end
end
