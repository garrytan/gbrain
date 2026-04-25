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
    !prelaunch_mode? || authenticated? || cookies[CookieNames.invited] == "true"
  end

  def require_invite_or_login
    return unless prelaunch_mode?
    return if authenticated?
    return if cookies[CookieNames.invited] == "true"

    render "pages/prelaunch", layout: "minimal"
  end

  def grant_invite_access(code)
    expected = ENV["INVITE_CODE"]
    return false if expected.blank?

    if ActiveSupport::SecurityUtils.secure_compare(code.to_s.downcase.strip, expected.downcase.strip)
      cookies[CookieNames.invited] = {
        value: "true",
        expires: 1.year.from_now,
        httponly: true,
        secure: Rails.env.production? || Rails.env.staging?,
        same_site: :lax
      }
      true
    else
      false
    end
  end
end
