# frozen_string_literal: true

# A short-lived bearer credential that lets a headless agent (Playwright,
# gstack, /browse, curl) bypass the outlet gate on staging. Wraps Rails'
# `generates_token_for` primitive — no DB row, the token is self-contained
# and verifies via `secret_key_base`.
#
# What this token DOES NOT do: log anyone in. The redeem at
# `/agents/login` only sets a signed `agent_pass` cookie that satisfies
# `Gated#enforce_gate`. The browser remains anonymous to the rest of
# the app — admin/member pages still require their normal sign-in
# (Google, magic-link, password). If you want to test admin pages on
# staging, sign in as an admin the regular way; the agent flow is
# only for "let me reach the staging site at all."
#
# Two constructors map to the two real call sites:
#
#   Agents::Token.mint(user)   # have a User → make a fresh token
#   Agents::Token.find(raw)    # have a token string → resolve to a User
#
# The user binding is metadata for audit log forensics — "who minted
# this gate-pass URL?" — not authorization. There's no admin/blocked
# check here because the token doesn't grant any user-level capability;
# the rake task that mints it is gated by Fly shell access, which is
# the actual trust root.
#
# Sibling: `Agents::Session` owns the single-use cache claim that turns
# a Token into a gate pass.
class Agents::Token
  include ActiveModel::Model
  include ActiveModel::Attributes

  EXPIRES_IN = User::AGENT_SESSION_TOKEN_EXPIRES_IN

  attribute :user
  attribute :raw, :string

  validates :user, presence: true

  def self.mint(user)
    new(user: user).tap(&:validate!)
  end

  def self.find(raw)
    return new(raw: nil) if raw.blank?
    new(raw: raw, user: User.find_by_token_for(:agent_session, raw))
  end

  # On the mint side (`Agents::Token.new(user: …)`) the raw token is
  # generated lazily on first access and memoized. On the find side
  # (`Agents::Token.new(raw: …)`) `super` returns whatever was passed in.
  def raw
    super.presence || (@generated_raw ||= user&.generate_token_for(:agent_session))
  end

  def url(host:, return_to: nil)
    qs = { token: raw, return_to: return_to }.compact
    "https://#{host}/agents/login?#{qs.to_query}"
  end

  # Stable hash for cache bookkeeping. We never store the raw token in
  # cache — a leaked cache row would otherwise be a usable credential.
  def fingerprint
    Digest::SHA256.hexdigest(raw)
  end
end
