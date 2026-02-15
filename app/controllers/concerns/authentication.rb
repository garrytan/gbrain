module Authentication
  extend ActiveSupport::Concern

  included do
    before_action :set_current_session
    before_action :require_authentication
    helper_method :authenticated?, :current_user, :impersonating?, :impersonated_user, :real_admin_user, :viewing_as_admin?
  end

  class_methods do
    def allow_unauthenticated_access(**options)
      skip_before_action :require_authentication, **options
    end
  end

  private
    def authenticated?
      resume_session && current_user.present?
    end

    def current_user
      # If impersonating, return the impersonated user
      if impersonating?
        impersonated_user
      else
        Current.session&.user
      end
    end

    def real_admin_user
      # Always returns the actual logged-in admin, even when impersonating
      Current.session&.user
    end

    def viewing_as_admin?
      real_admin_user&.admin?
    end

    def impersonating?
      session[:impersonated_user_id].present? && real_admin_user&.admin? && impersonated_user.present?
    end

    def impersonated_user
      @impersonated_user ||= User.find_by(id: session[:impersonated_user_id]) if session[:impersonated_user_id]
    end

    def set_current_session
      resume_session
    end

    def require_authentication
      resume_session || request_authentication
    end

    def resume_session
      Current.session ||= find_session_by_cookie
    end

    def find_session_by_cookie
      Session.find_by(id: cookies.signed[:session_id]) if cookies.signed[:session_id]
    end

    def request_authentication
      session[:return_to_after_authenticating] = request.url
      redirect_to new_session_path
    end

    def after_authentication_url
      session.delete(:return_to_after_authenticating) || root_url
    end

    def start_new_session_for(user)
      user.sessions.create!(user_agent: request.user_agent, ip_address: request.remote_ip).tap do |session|
        Current.session = session
        cookies.signed.permanent[:session_id] = { value: session.id, httponly: true, same_site: :lax }
      end
    end

    def terminate_session
      Current.session.destroy
      cookies.delete(:session_id)
    end

    def require_admin
      # Use real_admin_user so admins can access admin pages even while impersonating
      unless real_admin_user&.admin?
        redirect_to root_path, alert: "You are not authorized to access this page."
      end
    end

    def require_verified_member
      unless current_user&.verified? || viewing_as_admin?
        redirect_to membership_path, alert: "You must be a member to access this content."
      end
    end
end
