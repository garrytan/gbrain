# frozen_string_literal: true

# Abstract gate. Each gate is a pure predicate over the request's
# user + cookies — `admits?` returns true if the visitor passes,
# false if they don't. The gate never touches the controller. The
# Gated controller concern is responsible for lockout side effects
# (render the prelaunch view, redirect to login, head 403).
#
# Concrete gates:
#   Outlets::Gates::AdminOnly       — strong: requires User#admin?
#   Outlets::Gates::EmailAllowlist  — strong: email matches allowed_emails / @-suffix in allowed_domains
#   Outlets::Gates::SharedPassword  — weak: signed-in OR :gated cookie
#
# Gates have no behavior beyond the predicate; controllers compose
# them with the existing auth flows (Google OAuth / magic-link /
# password) by sending anonymous visitors to /sessions/new via
# `request_authentication`.
class Outlets::Gates::Base
  # @param user [User, nil]    Current.user for the request
  # @param cookies [#[]]       request.cookie_jar (or any Hash-like)
  # @return [Boolean]          true if the visitor passes the gate
  def admits?(user:, cookies: nil)
    raise NotImplementedError, "#{self.class.name} must implement #admits?"
  end

  # Whether the agent gate-pass cookie (issued by Agents::SessionsController
  # for headless tooling) should bypass this gate. Default is **false** —
  # gates are real perimeters by default, and the agent door must not
  # silently disable a wall someone wrote on purpose.
  #
  # Concrete gates opt in by overriding when bypass is the *whole point*
  # of the gate — e.g. AdminOnly, which exists only to keep public eyes
  # off a staging deploy. SharedPassword (the Root Access wall) and
  # EmailAllowlist deliberately stay false: they're real walls in
  # production, not staging access-control.
  def agent_bypassable?
    false
  end
end
