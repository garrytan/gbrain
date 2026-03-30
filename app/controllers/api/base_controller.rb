class Api::BaseController < ActionController::API
  before_action :authenticate_api_key!
  before_action :check_rate_limit!

  private

  def authenticate_api_key!
    api_key = expected_api_key
    return render_unauthorized unless api_key.present?

    token = request.headers["Authorization"]&.sub(/^Bearer\s+/, "")
    unless token.present? && ActiveSupport::SecurityUtils.secure_compare(token, api_key)
      render_unauthorized
    end
  end

  # Default credential key for API authentication
  def expected_api_key
    Rails.application.credentials.dig(:api, :tools_key)
  end

  # Default rate limit (per IP, per minute). ToolsController overrides to 120.
  def rate_limit_max
    60
  end

  def render_unauthorized
    render json: { status: "error", message: "Unauthorized" }, status: :unauthorized
  end

  def check_rate_limit!
    key = "api_rate:#{request.remote_ip}"
    count = Rails.cache.increment(key, 1, expires_in: 1.minute, initial: 0)

    if count.to_i > rate_limit_max
      render json: { status: "error", message: "Rate limit exceeded (#{rate_limit_max} req/min)" }, status: :too_many_requests
    end
  end
end
