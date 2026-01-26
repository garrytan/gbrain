class ContentBundleItem < ApplicationRecord
  belongs_to :content_bundle
  belongs_to :content_source

  enum :role, {
    root: "root",
    quoted: "quoted",
    reposted: "reposted",
    thread_item: "thread_item",
    thread_context: "thread_context",  # Thread items added for context (when reposted tweet is mid-thread)
    linked_article: "linked_article"
  }

  validates :position, presence: true
  validates :content_source_id, uniqueness: { scope: :content_bundle_id }

  default_scope { order(position: :asc) }
end
