# frozen_string_literal: true

# OAuth 2.1 provider for MCP server.
# Admins authenticate via browser session, get per-user OAuth tokens.
# MCP clients (Claude Desktop, ChatGPT, etc.) use these tokens.

Doorkeeper.configure do
  # Resource owner (the admin) authenticates via existing cookie-based session.
  # If not logged in, redirect to login page.
  resource_owner_authenticator do
    session_record = Session.find_by(id: cookies.signed[CookieNames.session])
    user = session_record&.user

    if user&.admin?
      user
    else
      # Store the OAuth authorize URL so we can redirect back after login
      session[:return_to_after_authenticating] = request.fullpath
      redirect_to new_session_path
      nil
    end
  end

  # Only admins can authorize OAuth applications
  resource_owner_from_credentials do |_routes|
    nil # We don't support password grant — browser session only
  end

  # PKCE enforcement for public clients (MCP spec 2025-03-26 requires it).
  # All registered OAuth apps are public (confidential: false, no secret).
  # Hash tokens before storage (SHA-256). Prevents token compromise on DB breach.
  hash_token_secrets

  force_pkce

  # Allow non-SSL redirect URIs in development (separate from PKCE)
  force_ssl_in_redirect_uri false if Rails.env.development? || Rails.env.test?

  # Authorization code grant only (no implicit, no password, no client_credentials)
  grant_flows %w[authorization_code]

  # Token lifetime: 30 days, with refresh tokens
  access_token_expires_in 30.days
  use_refresh_token

  # Scopes
  default_scopes :read
  optional_scopes :write

  # Allow token introspection only for authorized applications
  allow_token_introspection false

  # Skip authorization screen for already-authorized applications
  skip_authorization do |_resource_owner, _client|
    false # Always show consent screen for transparency
  end

  # Use Rails 8 session-based CSRF protection
  enforce_content_type

  # Base controller for Doorkeeper's own controllers (authorize, token)
  base_controller "ApplicationController"
end
