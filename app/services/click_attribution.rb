# Compact, tamper-proof attribution tokens for short link click tracking.
#
# Encodes (user_id, user_email_id) into a 16-char base64url string with
# a 4-byte HMAC for integrity. Used as the ?c= query param on gli.st URLs.
#
#   token = ClickAttribution.encode(123, 456)   # => "AAAAewAAAchX1k2L"
#   ClickAttribution.decode(token)               # => { user_id: 123, user_email_id: 456 }
#   ClickAttribution.decode("tampered")          # => nil
#
class ClickAttribution
  SECRET = -> { Rails.application.secret_key_base }

  def self.encode(user_id, user_email_id)
    data = [user_id.to_i, user_email_id.to_i].pack("NN")
    mac = OpenSSL::HMAC.digest("SHA256", SECRET.call, data)[0..3]
    Base64.urlsafe_encode64(data + mac, padding: false)
  end

  def self.decode(token)
    return nil if token.blank?

    raw = Base64.urlsafe_decode64(token)
    return nil unless raw.bytesize == 12

    data = raw[0..7]
    mac = raw[8..11]
    expected = OpenSSL::HMAC.digest("SHA256", SECRET.call, data)[0..3]
    return nil unless ActiveSupport::SecurityUtils.secure_compare(mac, expected)

    user_id, user_email_id = data.unpack("NN")
    { user_id: user_id, user_email_id: user_email_id }
  rescue ArgumentError # invalid base64
    nil
  end
end
