class AddAdminReadAtToDigestReplies < ActiveRecord::Migration[8.1]
  def change
    add_column :digest_replies, :admin_read_at, :datetime
  end
end
