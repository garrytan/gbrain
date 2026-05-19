class ApplicationController < ActionController::Base
  include Pagy::Method
  include Authentication
  include Gated

  before_action :ensure_device_id  # MUST BE FIRST — before gate halts chain
  before_action :set_current_outlet
  before_action :set_mailer_host
  before_action :enforce_gate
  before_action :capture_external_referrer

  # Run BEFORE authentication: a request to garrysguide.org/admin should
  # 301 to garryslist.org/admin, not auth-bounce to /session/new.
  prepend_before_action :enforce_garrys_guide_host

  # Controllers whose actions are reachable on the Garry's Guide host.
  # Anything else 301s back to garryslist.org. Keep this small and explicit.
  # `errors` is in the list so 404s on GG render on the GG host (with GG's
  # outlet.site_name) instead of being redirected to garryslist.org/404.
  GARRYS_GUIDE_ALLOWED_CONTROLLERS = %w[
    elections
    ballots
    offices
    candidates
    errors
  ].freeze

  # Changes to the importmap will invalidate the etag for HTML responses
  stale_when_importmap_changes

  private

  def set_mailer_host
    ActionMailer::Base.default_url_options = { host: request.host, port: request.port, protocol: request.protocol }
  end

  def build_signup_metadata(source:, channel: nil, extra: {})
    {
      ip_address: real_client_ip,
      user_agent: request.user_agent,
      referrer: session[:external_referrer],
      signup_source: source,
      account_creation_channel: channel,
      signed_up_at: Time.current.iso8601
    }.merge(extra).compact
  end

  # Safe email extraction — returns nil if param is not a String (e.g. array injection via curl)
  def email_param
    raw = params[:email_address]
    raw.is_a?(String) ? raw.strip.downcase : nil
  end

  # Set a persistent device ID cookie for device fingerprinting.
  # httponly signed cookie, 10-year expiry, UUID v4.
  def ensure_device_id
    return if cookies.signed[CookieNames.device_id].present?
    cookies.signed.permanent[CookieNames.device_id] = {
      value: SecureRandom.uuid, httponly: true, same_site: :lax
    }
  end

  def set_current_outlet
    # Honor the dev toolbar's outlet override anywhere the toolbar itself
    # is enabled (dev OR test). In test env, the e2e + integration suites
    # use this to drive cross-outlet routing without spinning up multiple
    # hostnames. DevToolbarHelper.enabled? is the single source of truth
    # for "is this env safe for dev affordances".
    if DevToolbarHelper.enabled? && session[:dev_outlet].present?
      Current.outlet = Outlets::Hosted.for_host(session[:dev_outlet])
    else
      Current.outlet = Outlets::Hosted.for_host(request.host)
    end
    prepend_view_path(Current.outlet.view_path) if Current.outlet.view_path
    # Single source of truth for outlet→newsroom — see Outlets::Hosted#newsroom.
    Current.newsroom = Current.outlet.newsroom
  end

  # On the Garry's Guide outlet host:
  #   * /                     → 301 to /elections
  #   * voter-guide controller → render normally (through GG outlet view path)
  #   * anything else          → 301 to garryslist.org<path>
  # Off the GG host this is a no-op.
  #
  # Resolved inline rather than via Current.outlet because this runs as a
  # prepend_before_action — set_current_outlet hasn't fired yet. Outlets::
  # Hosted.for_host is memoized at the module level, so the lookup is cheap.
  def enforce_garrys_guide_host
    return unless Outlets::Hosted.for_host(request.host) == Outlets::GarrysGuide

    if request.path == "/" || request.path.blank?
      redirect_to elections_path, status: :moved_permanently and return
    end

    return if GARRYS_GUIDE_ALLOWED_CONTROLLERS.include?(controller_name)

    redirect_to "#{AppConstants.site_base_url}#{request.fullpath}",
                status: :moved_permanently, allow_other_host: true
  end

  def capture_external_referrer
    return if session[:external_referrer].present?
    ref = request.referer
    return if ref.blank?
    begin
      ref_host = URI.parse(ref).host
      session[:external_referrer] = ref unless ref_host == request.host
    rescue URI::InvalidURIError
      # ignore malformed referrers
    end
  end
end
