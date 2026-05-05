# frozen_string_literal: true

# Agent door — exchanges a short-lived :agent_session token (minted
# server-side via `bin/rails 'agents:token[email]'`) for a signed
# `agent_pass` cookie that bypasses the outlet gate. Headless browsers
# (Playwright, gstack, /browse, Puppeteer) and curl all use the same
# primitive: navigate to `/agents/login?token=...&return_to=...`,
# follow the 303, the cookie is set, the request lands on `return_to`
# with the gate out of the way.
#
# What this DOES NOT do: log anyone in. There's no `start_new_session_for`
# call, no `Current.user` set, no `Session` row created. The browser
# remains anonymous to Rails — admin and member pages still require
# their normal sign-in (Google, magic-link, password). The agent flow's
# scope is exactly "get past the gate," nothing more. If a leaked URL
# (or cookie jar) ends up where it shouldn't, the blast radius is "an
# attacker can browse staging public pages for 30 minutes" — not
# "an attacker has an admin session."
#
# Trust root: tokens can only be minted from a Rails console on the box
# (Fly machine SSH or local), so org-level Fly access IS the
# authorization to mint. The 30-minute expiry caps the gate pass; the
# cookie is signed with the unix-timestamp of its expiry baked in, so
# even a cookie value stolen from a jar file dies at minute 30.
#
# GET-with-side-effect mirrors the existing magic-link redeem at
# magic_links#show — same token-in-URL pattern, same browser-friendly
# 303 to a target page. CLAUDE.md flags GET mutations in general; the
# carve-out for token redeems is the established convention here.
class Agents::SessionsController < ApplicationController
  allow_unauthenticated_access
  skip_before_action :enforce_gate

  # Cap DoS / token-fishing on the redeem endpoint. Token is HMAC-signed,
  # so brute force isn't realistic, but every other admin-granting auth
  # endpoint (sessions#create, passwords#create, magic_links#create,
  # invite_codes#create) has a rate_limit — keep parity.
  rate_limit to: 20, within: 3.minutes, only: :show,
    with: -> { head :too_many_requests }

  # Where to land when no return_to is supplied or it fails the
  # safety check. The agent isn't logged in — `/` is the only
  # universally-reachable landing.
  DEFAULT_RETURN_TO = "/"

  # Cap raw token length up front. `User.generates_token_for` emits
  # ~150-byte payloads; anything significantly larger is junk meant
  # to amplify CPU on the MessageVerifier path. Keep the bound loose
  # enough to absorb future Rails-internals shape changes without
  # rejecting legitimate tokens.
  MAX_TOKEN_LENGTH = 512

  def show
    if params[:token].to_s.length > MAX_TOKEN_LENGTH
      Rails.logger.warn("[agent_session] redeem rejected (oversized token) ip=#{real_client_ip}")
      return head :unauthorized
    end

    session = Agents::Session.redeem(params[:token])
    user = session.user

    unless user
      Rails.logger.warn("[agent_session] redeem failed ip=#{real_client_ip}")
      return head :unauthorized
    end

    # Don't let the token leak via Referer header on same-origin
    # subresources of the redirect target. Per-response override of
    # the global `strict-origin-when-cross-origin` policy.
    response.headers["Referrer-Policy"] = "no-referrer"

    # The 303 carries a Set-Cookie header — make sure no upstream
    # proxy/CDN caches the response and serves the cookie to a
    # different visitor. Belt + suspenders alongside the single-use
    # cache claim, which only protects against replays that reach
    # Rails (not edge-cached responses).
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, private"
    response.headers["Pragma"] = "no-cache"

    issue_agent_pass
    landing = safe_return_to

    # Log the user id (not the email) — info-level lines ship to
    # central log storage, and admin emails are PII we don't need to
    # repeat per-redeem when `user_id` is enough for forensics.
    Rails.logger.info(
      "[agent_session] gate pass issued user_id=#{user.id} ip=#{real_client_ip} return_to=#{landing.inspect}"
    )

    redirect_to landing, status: :see_other
  end

  private

  # Cookie value is the unix-timestamp of its server-side expiry. The
  # signed wrapper prevents forgery; the embedded timestamp prevents a
  # stolen cookie value from being replayed past the 30-minute window
  # (the cookie's `expires` attribute is browser-side only, so we
  # repeat the deadline inside the signed payload for server-side
  # enforcement in `Gated#agent_passing?`).
  #
  # No explicit `secure: true` — `force_ssl` is on in staging and
  # production, so ActionDispatch::SSL middleware retrofits Secure
  # onto every Set-Cookie. Matches the convention used by the Session
  # and admin cookies in `Authentication`.
  def issue_agent_pass
    expires_at = Agents::Token::EXPIRES_IN.from_now
    cookies.signed[CookieNames.agent_pass] = {
      value: expires_at.to_i.to_s,
      expires: expires_at,
      httponly: true,
      same_site: :lax
    }
  end

  # Restrict return_to to a same-origin path. Drops anything that:
  #   - is empty
  #   - starts with "//", "http://", "https://" (cross-origin)
  #   - doesn't start with "/" (relative path / scheme)
  #   - contains a backslash or control char (browsers normalize "\" to
  #     "/" in special-scheme URLs per WHATWG, so "/\evil.com" resolves
  #     to "//evil.com"; control chars enable header-splitting tricks)
  def safe_return_to
    raw = params[:return_to].to_s
    return DEFAULT_RETURN_TO if raw.empty?
    return DEFAULT_RETURN_TO if raw.match?(/[\\\x00-\x1f\x7f]/)
    return DEFAULT_RETURN_TO if raw.start_with?("//", "http://", "https://")
    return DEFAULT_RETURN_TO unless raw.start_with?("/")
    raw
  end
end
