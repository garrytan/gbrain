class LinkClick < ApplicationRecord
  belongs_to :short_link, counter_cache: :click_count
  belongs_to :user, optional: true
  belongs_to :user_email, optional: true
end
