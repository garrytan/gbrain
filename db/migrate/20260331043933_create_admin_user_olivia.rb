class CreateAdminUserOlivia < ActiveRecord::Migration[8.1]
  def up
    user = User.find_or_initialize_by(email_address: "olivia@garryslist.org")
    user.name = "Olivia Manes"
    user.password = "C0mmonS3nse1776"
    user.admin = true
    user.save!
  end

  def down
    User.find_by(email_address: "olivia@garryslist.org")&.destroy
  end
end
