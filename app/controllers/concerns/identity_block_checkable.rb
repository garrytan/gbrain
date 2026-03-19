module IdentityBlockCheckable
  extend ActiveSupport::Concern

  private

  def identity_block_enforced?(user)
    IdentityBlockEnforcer.new(user, ip: real_client_ip, device_id: cookies.signed[CookieNames.device_id]).enforce
  end
end
