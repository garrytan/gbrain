class BlockListMatch < ApplicationRecord
  belongs_to :user
  belongs_to :blocked_account

  validates :confidence, presence: true, inclusion: { in: %w[high medium] }
  validates :match_type, presence: true, inclusion: { in: %w[x_handle name] }
  validates :scanned_at, presence: true
  validates :user_id, uniqueness: { scope: :blocked_account_id }
end
