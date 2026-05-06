# Signed token for handing off a Garry's List user's address to the voter guide
# without putting PII in the URL.
#
#   ?u=<signed_token>
#
# The token is signed (not encrypted) — contains only `{user_id: id}`. Verifier
# rejects expired or tampered tokens; ElectionsController treats failure as
# "no handoff" and renders the anonymous flow.
#
# TTL is short by design — the token is for the click-through, not bookmarking.
class VoterGuideHandoff
  TTL = 10.minutes
  PURPOSE = :voter_guide_handoff

  class << self
    def encode(user)
      return nil unless user&.id
      verifier.generate({ user_id: user.id }, expires_in: TTL, purpose: PURPOSE)
    end

    def decode(token)
      return nil if token.blank?
      payload = verifier.verified(token, purpose: PURPOSE)
      return nil unless payload.is_a?(Hash) && payload["user_id"].present?
      User.find_by(id: payload["user_id"])
    end

    private

    def verifier
      Rails.application.message_verifier(:voter_guide_handoff)
    end
  end
end
