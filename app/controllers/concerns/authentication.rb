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
      Current.registration_ip = real_client_ip
      resume_session
    end

    def require_authentication
      resume_session || request_authentication
    end

    def resume_session
      return Current.session if Current.session

      session_record = find_session_by_cookie
      if session_record&.created_at&.< 30.days.ago
        session_record.destroy
        cookies.delete(CookieNames.session)
        cookies.delete(CookieNames.admin)
        return nil
      end
      if session_record&.user&.blocked?
        session_record.destroy
        cookies.delete(CookieNames.session)
        cookies.delete(CookieNames.admin)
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

    # Complete pending email verification after login.
    # Called after start_new_session_for when a verify_email_token was stored in session.
    def complete_pending_email_verification
      token = session.delete(:pending_verify_email_token)
      return unless token.present?

      linked_email = LinkedEmail.find_by_token_for(:email_verification, token)
      return unless linked_email && !linked_email.verified?

      if linked_email.user_id == current_user.id
        linked_email.verify!
        Rails.logger.info("[LinkedEmail] Auto-verified ##{linked_email.id} for user ##{current_user.id} after login")
        flash[:notice] = "#{linked_email.email} has been verified and linked to your account."
      else
        Rails.logger.warn("[LinkedEmail] Post-login verification failed: user mismatch (expected ##{linked_email.user_id}, got ##{current_user.id})")
      end
    rescue => e
      Rails.logger.warn("[LinkedEmail] Post-login verification error: #{e.class}: #{e.message}")
    end

    # Login flow:
    #   Session.create!          → ephemeral auth token (deleted on logout)
    #   user.update_columns      → IP tracking (last_sign_in_ip, sign_in_count)
    #   GeoipService.lookup      → session gets lat/lng/city/country
    #   LoginEvent.create!       → durable IP log (never deleted)
    def start_new_session_for(user)
      ip = real_client_ip
      user.sessions.create!(user_agent: request.user_agent, ip_address: ip).tap do |new_session|
        Current.session = new_session
        cookies.signed[CookieNames.session] = { value: new_session.id, expires: 30.days.from_now, httponly: true, same_site: :lax }
        if user.admin?
          cookies.signed[CookieNames.admin] = { value: user.id, expires: 30.days.from_now, httponly: true, same_site: :lax }
        else
          cookies.delete(CookieNames.admin)
        end

        # IP tracking — must not break login if columns missing or error
        begin
          user.update_columns(
            last_sign_in_ip: ip,
            last_sign_in_at: Time.current,
            sign_in_count: user.sign_in_count + 1,
            registration_ip: user.registration_ip || ip
          )
        rescue => e
          Rails.logger.error("[IP Tracking] Failed to update user #{user.id}: #{e.message}")
        end

        # GeoIP resolve — sub-millisecond local lookup
        geo = GeoipService.lookup(ip)
        if geo
          new_session.update_columns(
            login_latitude: geo[:latitude],
            login_longitude: geo[:longitude],
            login_city: geo[:city],
            login_country: geo[:country]
          )
        end

        # Durable login log — survives session deletion (logout, password reset, block)
        device_id = cookies.signed[CookieNames.device_id]
        begin
          LoginEvent.create!(
            user: user,
            ip_address: ip,
            device_id: device_id,
            latitude: geo&.dig(:latitude),
            longitude: geo&.dig(:longitude),
            city: geo&.dig(:city),
            country: geo&.dig(:country),
            user_agent: request.user_agent
          )
        rescue => e
          Rails.logger.error("[LoginEvent] Failed to log login for user #{user.id}: #{e.message}")
        end

        # Record device sighting — links device to user for cross-account detection
        if device_id.present?
          DeviceFingerprint.record_sighting!(device_id: device_id, user: user, ip: ip)
        end

        # Associate the in-flight Ahoy visit with this user so pre-login
        # pageviews attribute to them. No-op if Ahoy is disabled or the
        # visit was never created.
        ahoy.authenticate(user) if respond_to?(:ahoy)
      end
    end

    # Real client IP, accounting for Fly.io proxy.
    # Matches Rack::Attack.real_ip in config/initializers/rack_attack.rb.
    def real_client_ip
      fly_ip = request.get_header("HTTP_FLY_CLIENT_IP")
      if fly_ip
        fly_ip
      else
        Rails.logger.warn("[IP] Fly-Client-IP header missing, falling back to request.remote_ip (#{request.remote_ip})") if Rails.env.production?
        request.remote_ip
      end
    end

    def terminate_session
      Current.session.user.sessions.delete_all
      cookies.delete(CookieNames.session)
      cookies.delete(CookieNames.admin)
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
