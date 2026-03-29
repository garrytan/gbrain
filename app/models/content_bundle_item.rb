class ContentBundleItem < ApplicationRecord
  # == Data Documentation ==
  # Links a ContentSource to a ContentBundle with a role (root, quoted, thread_item, linked_article, thread_context).
  #
  # == Key Columns ==
  # content_bundle_id: integer.
  # content_source_id: integer.
  # position: integer.
  # role: string (nullable).
  # included: boolean.

  belongs_to :content_bundle
  belongs_to :content_source

  enum :role, {
    root: "root",
    quoted: "quoted",
    reposted: "reposted",
    thread_item: "thread_item",
    thread_context: "thread_context",  # Thread items added for context (when reposted tweet is mid-thread)
    linked_article: "linked_article",
    uploaded_image: "uploaded_image",   # Manually uploaded images
    rag_discovered: "rag_discovered",  # Sources found via RAG search during research
    ai_generated_image: "ai_generated_image", # AI-generated images (DALL-E 3)
    writing_sample: "writing_sample" # Writing samples for voice extraction
  }

  validates :position, presence: true
  validates :content_source_id, uniqueness: { scope: :content_bundle_id }

  default_scope { order(position: :asc) }

  # Propagate worthiness from bundle root when item is added
  after_commit :propagate_worthiness_from_root, on: :create

  private

  def propagate_worthiness_from_root
    return if content_source.garrylist_worthy?  # Already worthy
    return unless content_bundle.root_content_source&.x_post&.garrylist_worthy?

    content_source.update!(garrylist_worthy: true)
  end
end
