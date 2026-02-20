class AddSkippedAtToMemberships < ActiveRecord::Migration[8.1]
  def change
    # Set lock_timeout so we don't hang forever waiting for ACCESS EXCLUSIVE lock
    execute "SET lock_timeout TO '10s'"
    add_column :memberships, :skipped_at, :datetime
  end
end
