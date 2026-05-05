# frozen_string_literal: true

# Mint short-lived agent_session tokens that headless agents redeem at
# /agents/login to bypass the outlet gate on staging. Trust root: this
# task can only be run on a host with Rails console access, so Fly org
# membership IS the auth-to-mint.
#
# The token does NOT log anyone in. Redeeming the URL only sets a
# 30-minute signed `agent_pass` cookie that gets the browser past
# `Gated#enforce_gate`. Admin and member pages still require their
# normal sign-in (Google, magic-link, password). See
# Agents::SessionsController for the redeem-side contract.
#
# Use:
#   bin/rails 'agents:token[brad@garryslist.org]'
#
# From a Fly machine:
#   fly ssh console --app garryslist-staging --quiet \
#     -C "bin/rails 'agents:token[brad@garryslist.org]'" | tail -1
#
# Pair with `bin/gl staging-url <path>` for a one-call agent login URL.
namespace :agents do
  desc "Mint a 30-min agent_session token (gate pass URL) for a User by email."
  task :token, [:email] => :environment do |_t, args|
    # The token only opens AdminOnly gates, and production has none —
    # so a prod token is functionally inert. But minting on production
    # is still operator error: the URL would be redeemed against a
    # live RootAccess SharedPassword wall (which the cookie can't
    # bypass post-`agent_bypassable?` polymorphism), and the audit
    # log noise from "redeem failed" lines on prod is just confusing.
    # Refuse loudly so the operator notices and re-runs against
    # `--app garryslist-staging`.
    abort "agents:token is staging-only (refusing to mint on production)" if Rails.env.production?

    email = args[:email].to_s.strip.downcase
    abort "usage: bin/rails 'agents:token[email@example.com]'" if email.empty?

    user = User.find_by(email_address: email)
    abort "no user with email #{email}" unless user

    # Audit trail: every mint goes to Rails.logger so a forensic search
    # can answer "when and for whom" a gate-pass URL was minted. Caller
    # identity via ENV["USER"] / ENV["SSH_CONNECTION"] is BEST-EFFORT —
    # `fly ssh console` runs inside the Fly machine container, so these
    # often reflect the container's user (root) rather than the org
    # member who initiated the SSH. Real "who" forensics live in Fly's
    # audit log, not this entry. The token itself is NOT logged.
    Rails.logger.warn(
      "[agent_session_mint] env=#{Rails.env} target=#{user.email_address} " \
      "container_user=#{ENV["USER"].inspect} ssh=#{ENV["SSH_CONNECTION"].inspect} " \
      "ts=#{Time.now.utc.iso8601}"
    )

    puts Agents::Token.mint(user).raw
  end
end
