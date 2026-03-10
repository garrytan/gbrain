class ChangeEmailTypeNullableOnSpamTests < ActiveRecord::Migration[8.1]
  def change
    change_column_default :spam_tests, :email_type, from: "digest", to: nil
    change_column_null :spam_tests, :email_type, true
  end
end
