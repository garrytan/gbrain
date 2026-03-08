# frozen_string_literal: true

# Persists every Voice Lab generation as a quality dataset.
# The lab IS the eval — every generation auto-scores via VoiceJudge.
class VoiceLabRun < ApplicationRecord
  belongs_to :user
  belongs_to :writing_voice
  belongs_to :writing_context, optional: true
  belongs_to :content_bundle, optional: true

  validates :model_tier, inclusion: { in: %w[fast standard full] }

  MODEL_TIERS = {
    "fast" => { model: "claude-haiku-4-5-20251001", label: "Fast", est_seconds: 5, est_cost: 0.04 },
    "standard" => { model: "claude-sonnet-4-6", label: "Standard", est_seconds: 15, est_cost: 0.10 },
    "full" => { model: "claude-opus-4-6", label: "Full", est_seconds: 45, est_cost: 0.50 }
  }.freeze

  scope :recent, -> { order(created_at: :desc) }
  scope :for_voice, ->(voice) { where(writing_voice: voice) }

  def tier_config
    MODEL_TIERS[model_tier]
  end
end
