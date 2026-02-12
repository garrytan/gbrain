class AddSignupMetadataToUsers < ActiveRecord::Migration[8.1]
  def change
    add_column :users, :signup_metadata, :jsonb, default: {}
  end
end
