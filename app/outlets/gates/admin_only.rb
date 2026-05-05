# frozen_string_literal: true

# Wall in front of an outlet that only `User#admin?` users can pass.
# The gate is a pure predicate; lockout side effects live in the
# Gated concern (anon → /sessions/new via request_authentication;
# authenticated non-admin → 403).
class Outlets::Gates::AdminOnly < Outlets::Gates::Base
  def admits?(user:, cookies: nil)
    user&.admin? == true
  end

  # AdminOnly is a staging access-control wall — the only point of it
  # is to keep the public internet off a staging deploy. The agent
  # gate-pass flow exists precisely to let headless tooling reach
  # those staging pages, so bypass IS the design intent here.
  # SharedPassword (Root Access prod wall) and EmailAllowlist
  # deliberately don't override — they're real perimeters.
  def agent_bypassable?
    true
  end
end
