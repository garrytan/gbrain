class AddEmailTypeToSpamTests < ActiveRecord::Migration[8.1]
  def change
    add_column :spam_tests, :email_type, :string, default: "digest", null: false
  end
end
