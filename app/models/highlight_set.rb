# Stores non-destructive highlight data for an image.
# The original ContentMedia is NEVER modified — highlights are stored
# as structured JSON regions, and the composited image is attached here.
#
# ┌──────────────────────────────────────────────────────┐
# │           HighlightSet Lifecycle (1:1)                │
# ├──────────────────────────────────────────────────────┤
# │                                                      │
# │  ContentMedia ──1:1──► HighlightSet                  │
# │                         │                            │
# │  OCR (Vision)  ┌───────┴───────┐   analyze (Claude)  │
# │  ────────────>│   ocr_data    │ ──────────>          │
# │               │   (cached)    │         ┌──────┐     │
# │               └───────────────┘         │ opts │     │
# │                                         └──┬───┘     │
# │                                  pick opt  │         │
# │                                            ▼         │
# │                                    ┌────────────┐    │
# │       manual edit ────────────────>│  active_   │    │
# │       switch option ──────────────>│  regions   │    │
# │                                    └─────┬──────┘    │
# │                                          │           │
# │                               composite  │           │
# │                                          ▼           │
# │                              composited_file         │
# │                              (ActiveStorage)         │
# │                                                      │
# │  ContentMedia#display_image_url                      │
# │    ├── composited_file attached? → CDN URL           │
# │    └── otherwise → original image                    │
# └──────────────────────────────────────────────────────┘
#
# One HighlightSet per ContentMedia (unique index enforced).
# active_regions is the single source of truth for what's highlighted.
# composited_file is the baked PNG — replaces previous on re-composite.
# analyze can be re-run anytime — replaces options, user picks again.
#
class HighlightSet < ApplicationRecord
  # == Data Documentation ==
  # HighlightSet.
  #
  # == Key Columns ==
  # content_media_id: integer.
  # user_id: integer.
  # intent: string (nullable).
  # instructions: text (nullable).
  # post_context: text (nullable).
  # ocr_data: jsonb (nullable).
  # options: jsonb (nullable).
  # active_option_index: integer (nullable).
  # active_regions: jsonb (nullable).

  belongs_to :content_media
  belongs_to :user

  # Test env uses :test (Disk); prod uses :amazon. See ContentMedia.
  has_one_attached :composited_file, service: (Rails.env.test? ? :test : :amazon)

  validates :content_media, presence: true
  validates :user, presence: true
end
