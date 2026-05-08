# frozen_string_literal: true

# A newsroom owns content (posts) and maps 1:1 to an Outlet module.
#
# ┌────────────────────────────────┐          ┌─────────────────────┐
# │ Newsroom (DB)                  │          │ Outlet (Ruby module) │
# │ outlet_module: "GarrysList"    │──────────│ Outlets::GarrysList  │
# │ has_many :posts                │          │ host, features, etc. │
# └────────────────────────────────┘          └─────────────────────┘
class Newsroom < ApplicationRecord
  # == Data Documentation ==
  # Multi-tenant newsroom. Maps to an Outlet module for branding/features.
  #
  # == Key Columns ==
  # name: string.
  # slug: string.
  # outlet_module: string.
  # default_author_id: integer (nullable). FK to users — drives PostPromptBuilder voice resolution when no per-post author override is set.
  # editorial_focus: jsonb. Per-newsroom editorial rubric consumed by PostPromptBuilder + PostWorthinessEvaluator.
  #   Schema: {audience_description, include_topics[], exclude_topics[], tone_notes, worthiness_threshold}.

  has_many :newsroom_memberships, dependent: :destroy
  has_many :newsroom_invitations, dependent: :destroy
  has_many :members, through: :newsroom_memberships, source: :user
  has_many :posts
  has_many :channels
  has_many :content_bundles
  has_many :content_sources
  has_many :stories
  has_many :newsroom_x_accounts, dependent: :destroy
  has_many :x_accounts, through: :newsroom_x_accounts

  # The default author for posts generated in this newsroom. Voice resolution
  # in PostPromptBuilder falls back to this user's primary WritingVoice when
  # no per-post author override is set. Optional — when null, the existing
  # User::GARRY_TAN_EMAIL fallback in VoicePromptConcern fires.
  belongs_to :default_author, class_name: "User", optional: true

  validates :name, presence: true
  validates :slug, presence: true, uniqueness: true
  validates :outlet_module, presence: true, uniqueness: true

  # The default newsroom used when no Current.newsroom is set
  # (background jobs, tests, console). Single-tenant transitional.
  def self.default
    find_by(slug: "garrys-list")
  end

  # URL param uses slug for friendly URLs like /newsroom/garrys-list/posts
  def to_param
    slug
  end

  def outlet
    Outlets::Hosted.for_outlet(outlet_module)
  end

  def theme
    Newsroom::Theme.new(outlet)
  end

  # The visual style for AI-generated featured images (delegated to the outlet
  # module so brand/visual decisions stay co-located with the rest of an
  # outlet's identity). See ImageStyles for the resolver and per-style files.
  def image_style = outlet.image_style
end
