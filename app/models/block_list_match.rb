class BlockListMatch < ApplicationRecord
  # == Data Documentation ==
  # Match between a GL member and a BlockedAccount from X block/mute lists.
  #
  # == Key Columns ==
  # user_id: integer.
  # blocked_account_id: integer.
  # confidence: string.
  # match_type: string.
  # scanned_at: datetime.

  belongs_to :user
  belongs_to :blocked_account

  validates :confidence, presence: true, inclusion: { in: %w[high medium] }
  validates :match_type, presence: true, inclusion: { in: %w[x_handle name] }
  validates :scanned_at, presence: true
  validates :user_id, uniqueness: { scope: :blocked_account_id }
end
