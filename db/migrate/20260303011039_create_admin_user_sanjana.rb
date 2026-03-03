class CreateAdminUserSanjana < ActiveRecord::Migration[8.0]
  def up
    user = User.find_or_initialize_by(email_address: "sanjana@garryslist.org")
    user.name = "Sanjana Friedman"
    user.password = "C0mmonS3nse1776"
    user.admin = true
    user.save!
  end

  def down
    User.find_by(email_address: "sanjana@garryslist.org")&.destroy
  end
end
