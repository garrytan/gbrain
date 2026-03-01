class Current < ActiveSupport::CurrentAttributes
  attribute :session
  attribute :registration_ip
  delegate :user, to: :session, allow_nil: true
end
