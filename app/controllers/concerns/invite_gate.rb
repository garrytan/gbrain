module InviteGate
  extend ActiveSupport::Concern

  included do
    helper_method :prelaunch_mode?, :has_invite?
  end

  private

  def prelaunch_mode?
    Rails.application.config.respond_to?(:prelaunch_mode) && Rails.application.config.prelaunch_mode
  end

  def has_invite?
    !prelaunch_mode? || authenticated? || cookies[:invited] == "true"
  end

  def require_invite_or_login
    return unless prelaunch_mode?
    return if authenticated?
    return if cookies[:invited] == "true"

    render "pages/prelaunch", layout: "minimal"
  end

  def grant_invite_access(code)
    expected = ENV["INVITE_CODE"]
    return false if expected.blank?

    if code.to_s.downcase.strip == expected.downcase.strip
      cookies[:invited] = { value: "true", expires: 1.year.from_now }
      true
    else
      false
    end
  end
end
