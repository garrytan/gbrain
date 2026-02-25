class AddDailyDigestSupport < ActiveRecord::Migration[8.1]
  def change
    # Only change the default for NEW users — existing weekly users stay weekly.
    change_column_default :users, :email_frequency, from: "weekly", to: "daily"
  end
end
