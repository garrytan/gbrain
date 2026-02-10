class CreateAdminUsersForrestAndShaudi < ActiveRecord::Migration[8.1]
  def up
    password = "C0mmonS3nse1776"

    %w[forrest@garryslist.org shaudi@garryslist.org].each do |email|
      user = User.find_or_initialize_by(email_address: email)
      user.password = password
      user.admin = true
      user.save!
    end
  end

  def down
    User.where(email_address: %w[forrest@garryslist.org shaudi@garryslist.org]).destroy_all
  end
end
