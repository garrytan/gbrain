class FeatureFlag < ApplicationRecord
  # == Data Documentation ==
  # Boolean feature flag. Controls feature rollout. Code depends on these existing in DB.
  #
  # == Key Columns ==
  # key: string.
  # enabled: boolean.
  # description: string (nullable).

  validates :key, presence: true, uniqueness: true

  # Flags that should default to enabled when the row is missing from the DB
  # (e.g., during rolling deploys before migration runs). All other flags
  # default to disabled when absent.
  ENABLED_BY_DEFAULT = %w[email_images email_link_shortening].freeze

  def self.enabled?(key)
    flag = find_by(key: key.to_s)
    return ENABLED_BY_DEFAULT.include?(key.to_s) if flag.nil?
    flag.enabled?
  end
end
