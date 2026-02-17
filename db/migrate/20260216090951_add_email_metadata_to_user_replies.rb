class AddEmailMetadataToUserReplies < ActiveRecord::Migration[8.1]
  def change
    add_column :user_replies, :to_addresses, :jsonb, default: []
    add_column :user_replies, :cc_addresses, :jsonb, default: []
    add_column :user_replies, :html_body, :text
  end
end
