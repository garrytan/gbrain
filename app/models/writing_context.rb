# frozen_string_literal: true

# Article type context for content generation.
# Separates WHAT you write about (context/article engine) from HOW you write (voice).
#
# Global contexts ship with the platform (policy_argument, community_defense, tech_vision, etc.)
# Users can clone globals and modify for their own use.
class WritingContext < ApplicationRecord
  has_paper_trail

  belongs_to :user, optional: true  # null = global
  belongs_to :writing_voice, optional: true  # null = any voice
  belongs_to :cloned_from, class_name: "WritingContext", optional: true
  has_many :clones, class_name: "WritingContext", foreign_key: :cloned_from_id, dependent: :nullify
  has_many :voice_lab_runs, dependent: :nullify

  validates :name, presence: true
  validates :slug, presence: true, uniqueness: true

  scope :global, -> { where(is_global: true) }
  scope :for_user, ->(user) { where(user: user).or(where(is_global: true)) }
  scope :ordered, -> { order(position: :asc, name: :asc) }

  def global?
    is_global?
  end

  def personal?
    !is_global? && user_id.present?
  end

  def clone_for(user)
    dup.tap do |c|
      c.user = user
      c.cloned_from = self
      c.is_global = false
      c.slug = "#{slug}-#{user.id}-#{SecureRandom.hex(4)}"
      c.save!
    end
  end
end
