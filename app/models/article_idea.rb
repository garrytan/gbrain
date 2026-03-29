# User-submitted article ideas that appear in the admin inbox.
#
# State machine (single status column):
#
#   pending ──→ enriching ──→ enriched ──→ generating ──→ generated
#     │              │                     │   │
#     │              ▼                     │   ▼
#     │           failed                   │ failed
#     │                                    │
#     │                                    └──→ skipped (post rejected)
#     └──→ skipped (admin skip)
#               │
#               └──→ pending (admin unskip)
#
class ArticleIdea < ApplicationRecord
  # == Data Documentation ==
  # ArticleIdea.
  #
  # == Status Lifecycle ==
  # pending | enriching | enriched | generating | generated | skipped | failed
  #
  # == Key Columns ==
  # user_id: integer.
  # body: text.
  # status: string.
  # enrichment_data: jsonb.
  # post_id: integer (nullable).
  # admin_read_at: datetime (nullable).

  belongs_to :user
  belongs_to :post, optional: true

  validates :body, presence: true

  enum :status, {
    pending: "pending",
    enriching: "enriching",
    enriched: "enriched",
    generating: "generating",
    generated: "generated",
    skipped: "skipped",
    failed: "failed"
  }

  scope :needs_review, -> { where(status: "enriched").where(admin_read_at: nil) }
  scope :for_inbox, -> { where.not(status: %w[generating generated skipped]) }
end
