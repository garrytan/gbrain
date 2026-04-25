# frozen_string_literal: true

# Enforces Current.outlet.gate. If the outlet has a gate, anonymous
# visitors are blocked at the prelaunch page until they submit the
# matching code (codeful gate) or forever (codeless gate).
#
# Authenticated users bypass the gate. Cookie scope is per-host
# because outlets ↔ hosts are 1:1 — keep it that way.
module Gated
  extend ActiveSupport::Concern

  COOKIE = :gated

  included do
    helper_method :gate_open?
  end

  private

  # Wire as a before_action AFTER set_current_outlet so Current.outlet
  # is populated. ApplicationController controls the ordering.
  def enforce_gate
    return if gate_open?
    render "pages/prelaunch", layout: "minimal"
  end

  def gate_open?
    return true unless Current.outlet&.gate
    return true if authenticated?
    cookies[COOKIE] == "true"
  end
end
