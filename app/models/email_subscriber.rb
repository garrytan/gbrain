class EmailSubscriber < ApplicationRecord
  EMAIL_REGEX = /\A[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\z/

  validates :email, presence: true,
                    uniqueness: { case_sensitive: false, message: "is already subscribed" },
                    format: { with: EMAIL_REGEX, message: "doesn't look like a valid email address" }

  before_validation :normalize_email

  scope :recent, -> { order(created_at: :desc) }
  scope :from_posts, -> { where.not(source_url: nil) }

  # Extract UTM params from a URL
  def self.extract_utm_params(url)
    return {} if url.blank?

    uri = URI.parse(url)
    params = Rack::Utils.parse_query(uri.query || "")

    params.slice("utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content")
  rescue URI::InvalidURIError
    {}
  end

  private

  def normalize_email
    self.email = email&.strip&.downcase
  end
end
