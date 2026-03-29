# frozen_string_literal: true

# Database-backed voice profile for content generation.
# Replaces hardcoded GarryVoiceConcern with per-user, versioned voice DNA.
#
# ┌──────────────────────────────────────────────────────┐
# │  WritingVoice lifecycle                               │
# │                                                       │
# │  draft ──► extracting ──► synthesizing ──► draft      │
# │    │           │               │             │        │
# │    │           ▼               ▼             ▼        │
# │    └─────► archived ◄───── archived       active      │
# │                                                       │
# │  Only ONE voice per user can be is_primary=true       │
# │  (enforced by partial unique index)                   │
# │                                                       │
# │  Note: vocabulary_rules stores a bare string in the   │
# │  JSONB column (not a hash/array). This is intentional │
# │  — it's prose guidance, not structured data.           │
# └──────────────────────────────────────────────────────┘
class WritingVoice < ApplicationRecord
  # == Data Documentation ==
  # LLM writing voice profile. Extracted from writing samples.
  #
  # == Key Columns ==
  # user_id: integer.
  # name: string.
  # is_primary: boolean.
  # status: string.
  # voice_dna: jsonb (nullable).
  # channel_voices: jsonb (nullable).
  # banned_phrases: jsonb (nullable).
  # banned_vocabulary: jsonb (nullable).
  # vocabulary_rules: jsonb (nullable).
  # voice_trait_schema: jsonb (nullable).
  # edge_case_guidance: text (nullable).
  # extraction_bundle_id: integer (nullable).
  # writer_name: string (nullable).
  # writer_aliases: jsonb (nullable).
  # writer_x_username: string (nullable).
  # synthesis_instructions: text (nullable).
  # discovery_status: string (nullable).
  # discovery_results: jsonb (nullable).

  has_paper_trail

  belongs_to :user
  belongs_to :extraction_bundle, class_name: "ContentBundle", optional: true
  has_many :writing_contexts, dependent: :nullify
  has_many :voice_lab_runs, dependent: :destroy

  validates :name, presence: true
  validates :status, inclusion: { in: %w[draft extracting synthesizing active archived] }
  validate :voice_dna_schema, if: -> { active? }
  validate :primary_uniqueness, if: :is_primary?

  scope :active, -> { where(status: "active") }
  scope :primary, -> { where(is_primary: true) }

  # Find the primary active voice for a user. Returns nil if none exists.
  def self.primary_for(user)
    return nil unless user
    active.primary.find_by(user: user)
  end

  def active?
    status == "active"
  end

  def draft?
    status == "draft"
  end

  def archived?
    status == "archived"
  end

  def extracting?
    status == "extracting"
  end

  def synthesizing?
    status == "synthesizing"
  end

  def activate!
    update!(status: "active")
  end

  def archive!
    update!(status: "archived", is_primary: false)
  end

  private

  # Active voices must have core voice DNA keys
  def voice_dna_schema
    required_keys = %w[core_energy tonal_signature rhythm]
    missing = required_keys - (voice_dna || {}).keys.map(&:to_s)
    if missing.any?
      errors.add(:voice_dna, "missing required keys for active voice: #{missing.join(', ')}")
    end
  end

  def primary_uniqueness
    existing = self.class.where(user_id: user_id, is_primary: true)
    existing = existing.where.not(id: id) if persisted?
    if existing.exists?
      errors.add(:is_primary, "another primary voice already exists for this user")
    end
  end
end
