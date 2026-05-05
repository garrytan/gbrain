# frozen_string_literal: true

# A one-time redemption of an Agents::Token. Owns the atomic single-use
# claim against Rails.cache and yields the admitted User on success.
#
# Usage:
#
#   session = Agents::Session.redeem(params[:token])
#   if session.user
#     # set cookie, redirect
#   else
#     # 401
#   end
#
# Sibling: `Agents::Token` is the bearer credential (sign / verify /
# validate the user). Token is the credential, Session is the redemption.
#
# The single-use contract is enforced via `Rails.cache.write(unless_exist:
# true)` — SETNX semantics on Redis, unique-key on SolidCache. Only the
# first writer succeeds; concurrent redeems can't both pass. We hash the
# raw token rather than store it in cache, so a leaked cache row never
# reveals a usable bearer credential.
#
# If the post-claim user check fails (token decoded to no user — bad
# signature, expired sig, or the user record was deleted), we delete
# the cache slot so a fresh mint with a different token isn't locked
# out by a fingerprint coincidence.
class Agents::Session
  include ActiveModel::Model
  include ActiveModel::Attributes

  attribute :token
  attribute :cache, default: -> { Rails.cache }

  attr_reader :user

  # Find the token, claim it atomically, validate the user. Returns the
  # session — caller checks `#user` for nil to decide admit vs reject.
  def self.redeem(raw, cache: Rails.cache)
    new(token: Agents::Token.find(raw), cache: cache).tap(&:redeem!)
  end

  # Order matters: claim BEFORE validating the user. Validating first
  # would re-introduce the TOCTOU race we already closed (two concurrent
  # redeems both passing `valid?` before either claimed the slot).
  def redeem!
    return false if token.raw.blank?
    return false unless cache.write(cache_key, true, expires_in: Agents::Token::EXPIRES_IN, unless_exist: true)

    if token.valid?
      @user = token.user
    else
      cache.delete(cache_key)
      false
    end
  end

  private

  def cache_key
    "agent_session:redeemed:#{token.fingerprint}"
  end
end
