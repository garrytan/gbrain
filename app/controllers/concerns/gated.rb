# frozen_string_literal: true

# Enforces Current.outlet.gate. Gates are pure predicates (see
# Outlets::Gates::Base) — this concern owns the side effects when
# a visitor doesn't pass.
#
# Lockout dispatch is uniform across gate types:
#   - SharedPassword renders its own prelaunch UI (textbox)
#   - Every other gate sends anonymous visitors through the existing
#     Rails auth flow (`request_authentication` → /sessions/new) where
#     the user picks Google / magic-link / password themselves
#   - Authenticated visitors who don't satisfy the predicate get 403
#
# Wire as a before_action AFTER set_current_outlet so Current.outlet
# is populated. ApplicationController controls the ordering.
module Gated
  extend ActiveSupport::Concern

  # Cookie name written by InviteCodesController and read by
  # Outlets::Gates::SharedPassword#admits?.
  COOKIE = :gated

  included do
    helper_method :gate_open?
  end

  private

  def enforce_gate
    gate = current_gate
    return if gate.nil?
    return if agent_passing? && gate.agent_bypassable?
    return if gate.admits?(user: current_user, cookies: cookies)

    if gate.is_a?(Outlets::Gates::SharedPassword)
      render "pages/prelaunch", layout: "minimal"
    elsif authenticated?
      head :forbidden
    else
      request_authentication
    end
  end

  def gate_open?
    gate = current_gate
    return true if gate.nil?
    return true if agent_passing? && gate.agent_bypassable?
    gate.admits?(user: current_user, cookies: cookies)
  end

  # True when this browser holds an unexpired `agent_pass` cookie. The
  # cookie's signed value is the unix-timestamp of its expiry — we
  # check the embedded timestamp rather than rely on the cookie's own
  # `expires` attribute, because cookie expiry is enforced browser-side
  # only and a stolen cookie value submitted directly to the server
  # would otherwise pass.
  #
  # The cookie alone doesn't bypass anything — `enforce_gate` AND
  # `gate_open?` both require `gate.agent_bypassable?` to be true
  # before short-circuiting. Today only AdminOnly opts in. SharedPassword
  # (Root Access prod wall) and EmailAllowlist hold even with the
  # cookie set.
  def agent_passing?
    raw = cookies.signed[CookieNames.agent_pass]
    raw.present? && raw.to_i > Time.current.to_i
  end

  # Memoize per-request. Outlet#gate runs `case Rails.env` and
  # allocates a fresh strategy each call; without this, every
  # `<% if gate_open? %>` in the layout/navbar reallocates
  # (5+ times per page). The instance is stateless so caching is safe.
  def current_gate
    return @current_gate if defined?(@current_gate)
    @current_gate = Current.outlet&.gate
  end
end
