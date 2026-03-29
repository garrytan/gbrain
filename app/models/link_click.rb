class LinkClick < ApplicationRecord
  # == Data Documentation ==
  # Click tracking for ShortLink URLs.
  #
  # == Key Columns ==
  # short_link_id: integer.
  # user_id: integer (nullable).
  # user_email_id: integer (nullable).
  # ip_address: string (nullable).
  # user_agent: string (nullable).
  # referrer: string (nullable).

  belongs_to :short_link, counter_cache: :click_count
  belongs_to :user, optional: true
  belongs_to :user_email, optional: true
end
