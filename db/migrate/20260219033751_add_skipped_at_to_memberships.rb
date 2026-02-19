class AddSkippedAtToMemberships < ActiveRecord::Migration[8.1]
  def change
    add_column :memberships, :skipped_at, :datetime
  end
end
