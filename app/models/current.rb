class Current < ActiveSupport::CurrentAttributes
  attribute :session
  attribute :registration_ip
  attribute :outlet
  delegate :user, to: :session, allow_nil: true
end
