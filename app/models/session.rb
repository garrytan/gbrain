class Session < ApplicationRecord
  # == Data Documentation ==
  # Rails 8 authentication session. Links a user to a browser via token.
  #
  # == Key Columns ==
  # ip_address: string (nullable).
  # user_agent: string (nullable).
  # user_id: integer.
  # impersonating_user_id: integer (nullable).
  # login_latitude: decimal (nullable).
  # login_longitude: decimal (nullable).
  # login_city: string (nullable).
  # login_country: string (nullable).

  belongs_to :user
  belongs_to :impersonating_user, class_name: "User", optional: true

  # Clear all sessions after a database restore to prevent cookie collisions.
  # A browser's permanent session_id cookie can match a restored production
  # session belonging to a different user.
  def self.clear_after_restore!
    delete_all
  end
end
