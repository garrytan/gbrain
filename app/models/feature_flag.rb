class FeatureFlag < ApplicationRecord
  # == Data Documentation ==
  # Boolean feature flag. Controls feature rollout. Code depends on these existing in DB.
  #
  # == Key Columns ==
  # key: string.
  # enabled: boolean.
  # description: string (nullable).

  validates :key, presence: true, uniqueness: true

  def self.enabled?(key)
    find_by(key: key.to_s)&.enabled? || false
  end
end
