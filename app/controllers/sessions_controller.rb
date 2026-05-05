class SessionsController < ApplicationController
  allow_unauthenticated_access only: %i[ new create ]
  # Login surface must be reachable when an outlet's gate is up — otherwise
  # AdminOnly / EmailAllowlist would loop (gate → request_authentication →
  # /sessions/new → gate → ...). The gate's own predicate still keeps
  # locked-out visitors from accessing content elsewhere.
  skip_before_action :enforce_gate
  rate_limit to: 10, within: 3.minutes, only: :create, with: -> { redirect_to new_session_path, alert: "Try again later." }

  def new
  end

  def create
    if user = User.authenticate_by(params.permit(:email_address, :password))
      if user.blocked?
        redirect_to blocked_path
        return
      end
      if user.force_password_reset?
        start_new_session_for user
        redirect_to set_password_account_path
        return
      end
      start_new_session_for user
      complete_pending_email_verification
      redirect_to after_authentication_url
    else
      redirect_to new_session_path, alert: "Try another email address or password."
    end
  end

  def destroy
    if Current.session&.impersonating_user_id.present?
      Current.session.update!(impersonating_user_id: nil)
      redirect_to admin_users_path, notice: "Stopped impersonating."
    else
      terminate_session
      redirect_back fallback_location: root_path, status: :see_other
    end
  end
end
