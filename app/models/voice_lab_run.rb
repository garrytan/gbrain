# frozen_string_literal: true

# Persists every Voice Lab experiment — Quick Samples and Eval Runs.
#
# ┌─────────────────────────────────────────────────────┐
# │  VoiceLabRun types                                   │
# │                                                      │
# │  sample: Quick generation via real prompt builders.  │
# │    pending → generating → completed/failed           │
# │    Channels: post, digest, reply, welcome            │
# │                                                      │
# │  eval: Full eval suite via bin/test-lane --eval.     │
# │    pending → running → completed/failed              │
# │    Eval suites: post_generation, voice_parity        │
# │    Eval tiers: quick (~5min), lfg (~25min),          │
# │                mega (~40min)                         │
# └─────────────────────────────────────────────────────┘
class VoiceLabRun < ApplicationRecord
  # == Data Documentation ==
  # VoiceLabRun.
  #
  # == Key Columns ==
  # user_id: integer.
  # writing_voice_id: integer.
  # writing_context_id: integer (nullable).
  # content_bundle_id: integer (nullable).
  # concept: text (nullable).
  # model_tier: string.
  # output_title: string (nullable).
  # output_body: text (nullable).
  # scores: jsonb (nullable).
  # generation_time_ms: integer (nullable).
  # token_count: integer (nullable).
  # estimated_cost: decimal (nullable).
  # model_id: string (nullable).
  # status: string.
  # run_type: string.
  # channel: string.
  # target_user_id: integer (nullable).
  # eval_suite: string (nullable).
  # eval_tier: string (nullable).
  # eval_label: string (nullable).
  # generation_prompt: text (nullable).
  # generation_response: text (nullable).
  # error_message: text (nullable).
  # started_at: datetime (nullable).
  # completed_at: datetime (nullable).

  belongs_to :user
  belongs_to :writing_voice
  belongs_to :writing_context, optional: true
  belongs_to :content_bundle, optional: true
  belongs_to :target_user, class_name: "User", optional: true

  validates :model_tier, inclusion: { in: %w[fast standard full] }
  validates :run_type, inclusion: { in: %w[sample eval] }
  validates :channel, inclusion: { in: %w[post digest reply welcome] }, allow_nil: true
  validates :status, inclusion: { in: %w[pending generating running completed failed] }
  validates :eval_suite, inclusion: { in: %w[post_generation voice_parity] }, allow_nil: true
  validates :eval_tier, inclusion: { in: %w[quick lfg mega] }, allow_nil: true

  MODEL_TIERS = {
    "fast" => { model: "claude-haiku-4-5-20251001", label: "Fast", est_seconds: 5, est_cost: 0.04 },
    "standard" => { model: "claude-sonnet-4-6", label: "Standard", est_seconds: 15, est_cost: 0.10 },
    "full" => { model: "claude-opus-4-6", label: "Full", est_seconds: 45, est_cost: 0.50 }
  }.freeze

  EVAL_TIERS = {
    "quick" => { label: "Quick", est_minutes: 5, est_cost: 2.0 },
    "lfg" => { label: "LFG", est_minutes: 25, est_cost: 10.0 },
    "mega" => { label: "Mega", est_minutes: 40, est_cost: 20.0 }
  }.freeze

  scope :recent, -> { order(created_at: :desc) }
  scope :for_voice, ->(voice) { where(writing_voice: voice) }
  scope :samples, -> { where(run_type: "sample") }
  scope :evals, -> { where(run_type: "eval") }

  def tier_config
    MODEL_TIERS[model_tier]
  end

  def eval_tier_config
    EVAL_TIERS[eval_tier]
  end

  def in_progress?
    status.in?(%w[pending generating running])
  end

  def duration_seconds
    return nil unless started_at && completed_at
    (completed_at - started_at).to_i
  end
end
