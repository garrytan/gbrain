class AddDailyDigestSupport < ActiveRecord::Migration[8.1]
  def change
    change_column_default :users, :email_frequency, from: "weekly", to: "daily"

    reversible do |dir|
      dir.up do
        execute "UPDATE users SET email_frequency = 'daily' WHERE email_frequency = 'weekly'"
      end
      dir.down do
        execute "UPDATE users SET email_frequency = 'weekly' WHERE email_frequency = 'daily'"
      end
    end
  end
end
