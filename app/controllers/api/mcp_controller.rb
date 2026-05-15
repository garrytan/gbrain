# frozen_string_literal: true

# MCP (Model Context Protocol) server endpoint.
# Handles Streamable HTTP transport — delegates to the MCP gem's transport layer.
#
# ─── Auth Flow ─────────────────────────────────────────────
#
#   Bearer token → try OAuth → try per-user API key → try shared key (deprecated)
#   All paths: check admin? AND not blocked
#   Scopes resolved per auth method, passed through server_context
#
# ─── Thread Safety ─────────────────────────────────────────
#
#   A new MCP::Server is created per request (with cached tools).
#   Each request gets its own server_context = { user, scopes }.
#   No shared mutable state between concurrent Puma threads.
#
# Rate limit: 120 req/min per IP.
# Routes: POST/GET/DELETE /api/mcp
class Api::McpController < ActionController::API
  include ActionController::Live

  # Ahoy auto-attaches its visit-tracking before_action to every controller
  # (including ActionController::API). Two reasons to skip it here: machine-to-machine
  # MCP traffic isn't a "visit," and Ahoy's request.params read drains rack.input
  # under Puma + HTTP/2 where body_stream doesn't respond_to?(:rewind), breaking
  # the gem's request.body.read downstream.
  skip_before_action :track_ahoy_visit, raise: false
  skip_around_action :set_ahoy_request_store, raise: false

  before_action :authenticate!
  before_action :check_rate_limit!

  # The MCP transport handles POST (requests), GET (SSE streams), and DELETE (session cleanup).
  def handle
    # Defensive: the mcp gem calls Rack::Request#body.read on env["rack.input"].
    # If any upstream code (Ahoy, instrumentation, custom logger) read the body
    # without rewinding, the gem sees "" and returns "Invalid JSON". Rebuild
    # rack.input from Rails' cached raw_post so the gem always reads a full body.
    if request.content_length.to_i > 0
      request.env["rack.input"] = StringIO.new(request.raw_post)
    end

    # Per-request server with user-specific context (thread-safe, no shared state)
    server = Gl::McpServerFactory.build_for_request(user: @current_user, scopes: @scopes)
    transport = MCP::Server::Transports::StreamableHTTPTransport.new(server, stateless: true)

    rack_request = Rack::Request.new(request.env)
    status, headers, body = transport.handle_request(rack_request)

    # Stream SSE responses
    if body.is_a?(Proc)
      response.headers.merge!(headers)
      response.status = status
      self.response_body = ActionController::Live::Buffer.new(response)
      body.call(self.response_body)
    else
      render status: status, json: body.first, content_type: headers["Content-Type"]
    end
  end

  private

  def authenticate!
    raw_token = request.headers["Authorization"]&.sub(/^Bearer\s+/, "")
    unless raw_token.present?
      render json: { error: "Unauthorized" }, status: :unauthorized
      return
    end

    # 1. Try Doorkeeper OAuth token
    doorkeeper_token = Doorkeeper::AccessToken.by_token(raw_token)
    if doorkeeper_token&.accessible?
      @current_user = User.find_by(id: doorkeeper_token.resource_owner_id)
      @scopes = doorkeeper_token.scopes.to_a
      doorkeeper_token.update_column(:last_used_at, Time.current) if doorkeeper_token.respond_to?(:last_used_at)
    else
      # 2. Try per-user API key (token stored as SHA-256 digest)
      if defined?(ApiKey)
        digest = Digest::SHA256.hexdigest(raw_token)
        api_key = ApiKey.active.find_by(token_digest: digest)
        if api_key
          @current_user = api_key.user
          @scopes = api_key.scopes_array
          api_key.update_column(:last_used_at, Time.current)
        end
      end

      # 3. Shared key fallback (deprecated — use per-user API keys)
      unless @current_user
        shared_key = Rails.application.credentials.dig(:api, :tools_key)
        if shared_key.present? && ActiveSupport::SecurityUtils.secure_compare(raw_token, shared_key)
          @current_user = User.where(admin: true).order(:id).first
          @scopes = %w[read write] # shared key = full access
        end
      end
    end

    unless @current_user&.admin? && @current_user&.blocked_at.nil?
      render json: { error: "Unauthorized" }, status: :unauthorized
    end
  end

  def check_rate_limit!
    key = "mcp_rate:#{request.remote_ip}"
    count = Rails.cache.increment(key, 1, expires_in: 1.minute, initial: 0)

    if count.to_i > 120
      render json: { error: "Rate limit exceeded (120 req/min)" }, status: :too_many_requests
    end
  end
end
