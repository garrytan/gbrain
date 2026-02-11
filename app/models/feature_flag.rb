class FeatureFlag < ApplicationRecord
  validates :key, presence: true, uniqueness: true

  def self.enabled?(key)
    find_by(key: key.to_s)&.enabled? || false
  end
end
