class Session < ApplicationRecord
  belongs_to :user
  belongs_to :impersonating_user, class_name: "User", optional: true

  # Clear all sessions after a database restore to prevent cookie collisions.
  # A browser's permanent session_id cookie can match a restored production
  # session belonging to a different user.
  def self.clear_after_restore!
    delete_all
  end
end
