module Authentication
  extend ActiveSupport::Concern

  included do
    before_action :set_current_session
    before_action :require_authentication
    helper_method :authenticated?, :current_user, :impersonating?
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
      # When impersonating, returns the impersonated user.
      # Impersonation state is stored on the Session record (DB-backed),
      # so it survives browser restarts unlike cookie-based session data.
      # Safety: only honor impersonation if the real session owner is an admin.
      @current_user ||= if Current.session&.impersonating_user_id && Current.session.user&.admin?
        User.find_by(id: Current.session.impersonating_user_id).tap do |user|
          unless user # impersonated user was deleted — clear and fall back
            Current.session.update!(impersonating_user_id: nil)
          end
        end || Current.session.user
      else
        # Clean stale impersonation if session owner lost admin
        if Current.session&.impersonating_user_id && Current.session.user && !Current.session.user.admin?
          Current.session.update!(impersonating_user_id: nil)
        end
        Current.session&.user
      end
    end

    def impersonating?
      Current.session&.impersonating_user_id.present?
    end

    def set_current_session
      resume_session
    end

    def require_authentication
      resume_session || request_authentication
    end

    def resume_session
      return Current.session if Current.session

      session_record = find_session_by_cookie
      if session_record&.user&.blocked?
        session_record.destroy
        cookies.delete(CookieNames.session)
        return nil
      end

      Current.session = session_record
    end

    def find_session_by_cookie
      Session.find_by(id: cookies.signed[CookieNames.session]) if cookies.signed[CookieNames.session]
    end

    def request_authentication
      session[:return_to_after_authenticating] = request.url
      redirect_to new_session_path
    end

    def after_authentication_url
      session.delete(:return_to_after_authenticating) || root_url
    end

    def start_new_session_for(user)
      user.sessions.create!(user_agent: request.user_agent, ip_address: request.remote_ip).tap do |new_session|
        Current.session = new_session
        cookies.signed.permanent[CookieNames.session] = { value: new_session.id, httponly: true, same_site: :lax }
      end
    end

    def terminate_session
      Current.session.user.sessions.delete_all
      cookies.delete(CookieNames.session)
    end

    def require_admin
      unless current_user&.admin?
        redirect_to root_path, alert: "You are not authorized to access this page."
      end
    end

    def require_member
      unless current_user&.member? || current_user&.admin?
        redirect_to membership_path, alert: "You must be a member to access this content."
      end
    end
end
