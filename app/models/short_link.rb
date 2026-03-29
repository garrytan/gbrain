# URL registry for gli.st short links.
#
# Each row is a unique destination URL. Codes are 6-8 char alphanumeric (a-z, 0-9).
# Per-email attribution is NOT stored here — it lives in the ?c= query param
# (see ClickAttribution) and is recorded in LinkClick.
#
#   ShortLink.for_url("https://garryslist.org/posts/foo?utm_source=digest")
#   # => #<ShortLink code: "abc12345", original_url: "https://garryslist.org/...">
#
class ShortLink < ApplicationRecord
  # == Data Documentation ==
  # gli.st URL shortener entry. Tracks clicks via LinkClick.
  #
  # == Key Columns ==
  # code: string.
  # original_url: text.
  # source: string (nullable).
  # click_count: integer.

  has_many :link_clicks, dependent: :destroy

  validates :code, presence: true, uniqueness: true,
            format: { with: /\A[a-z0-9]{6,8}\z/, message: "must be 6-8 lowercase alphanumeric characters" }
  validates :original_url, presence: true, uniqueness: true,
            format: { with: /\Ahttps:\/\/(garryslist\.org|garryslist\.dev|garryslist-staging\.fly\.dev|localhost)/, message: "must be a garryslist URL" }
  validates :source, inclusion: { in: %w[email x_post manual], allow_nil: true }

  # Find or create a short link for a URL (deduped by original_url).
  # Race-safe: retries on unique constraint violation.
  def self.for_url(url, source: "email")
    find_or_create_by!(original_url: url) do |sl|
      sl.code = generate_code(length: 8)
      sl.source = source
    end
  rescue ActiveRecord::RecordNotUnique
    find_by!(original_url: url)
  end

  def self.generate_code(length: 8)
    loop do
      code = SecureRandom.alphanumeric(length).downcase
      break code unless exists?(code: code)
    end
  end

  def short_url
    "https://#{AppConstants.short_url_host}/#{code}"
  end

  def short_url_with_attribution(user_id:, user_email_id:)
    token = ClickAttribution.encode(user_id, user_email_id)
    "#{short_url}?c=#{token}"
  end
end
