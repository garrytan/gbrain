class PostClassification < ApplicationRecord
  # == Data Documentation ==
  # PostClassification.
  #
  # == Key Columns ==
  # channel_id: integer.
  # confidence: float.
  # inherited: boolean (nullable).
  # post_id: integer.

  belongs_to :post
  belongs_to :channel

  validates :post_id, uniqueness: { scope: :channel_id }
  validates :confidence, numericality: { in: 0.0..1.0 }

  scope :auto_inherited, -> { where(inherited: true) }
  scope :manually_assigned, -> { where(inherited: false) }
end
