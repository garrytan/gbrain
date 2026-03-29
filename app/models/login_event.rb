class LoginEvent < ApplicationRecord
  # == Data Documentation ==
  # Records each user login with IP, user agent, and GeoIP location data.
  #
  # == Key Columns ==
  # user_id: integer.
  # ip_address: string (nullable).
  # latitude: decimal (nullable).
  # longitude: decimal (nullable).
  # city: string (nullable).
  # country: string (nullable).
  # user_agent: string (nullable).
  # device_id: uuid (nullable).

  belongs_to :user
end
