class Comment < ApplicationRecord
  # Moderation state machine:
  #
  #                      User posts comment
  #                             │
  #                   user.comments_require_approval?
  #                      /                \
  #                    no                 yes
  #                    /                    \
  #              ┌──────────┐        ┌─────────────────┐
  #              │ visible  │        │ pending_approval │
  #              └────┬─────┘        └───────┬─────────┘
  #                   │                /           \
  #              admin hides     approve!(by:)  reject!(by:)
  #                   │              /               \
  #              ┌──────────┐  ┌──────────┐    ┌──────────┐
  #              │  hidden  │  │ visible  │    │  hidden  │
  #              └────┬─────┘  └──────────┘    └──────────┘
  #                   │
  #              unhide!(by:)
  #                   │
  #              ┌──────────┐
  #              │ visible  │
  #              └──────────┘

  MODERATION_STATUSES = %w[visible hidden pending_approval].freeze

  belongs_to :post
  belongs_to :user
  belongs_to :parent, class_name: "Comment", optional: true
  belongs_to :moderated_by, class_name: "User", optional: true
  has_many :replies, class_name: "Comment", foreign_key: :parent_id, dependent: :destroy

  validates :body, presence: true, length: { maximum: 5000 }
  validates :moderation_status, inclusion: { in: MODERATION_STATUSES }
  validate :user_must_be_verified

  scope :top_level, -> { where(parent_id: nil) }
  scope :recent, -> { order(created_at: :desc) }
  scope :visible, -> { where(moderation_status: "visible") }
  scope :pending_approval, -> { where(moderation_status: "pending_approval") }
  scope :hidden_by_admin, -> { where(moderation_status: "hidden") }

  # Returns comments visible to a specific user:
  # - Admins see everything
  # - Logged-in users see visible comments + their own (any status)
  # - Anonymous users see visible only
  scope :visible_to, ->(user) {
    if user&.admin?
      all
    elsif user
      where(moderation_status: "visible").or(where(user_id: user.id))
    else
      visible
    end
  }

  before_validation :set_initial_moderation_status, on: :create

  # Invalidate the parent post's show page cache when comments change
  after_commit :invalidate_post_show_cache, on: [:create, :update, :destroy]

  # Notify admins + subscribers, extract memories (only for visible comments)
  after_create_commit :process_comment

  def visible?
    moderation_status == "visible"
  end

  def hidden?
    moderation_status == "hidden"
  end

  def pending_approval?
    moderation_status == "pending_approval"
  end

  def hide!(by:)
    update!(moderation_status: "hidden", moderated_at: Time.current, moderated_by: by)
  end

  def unhide!(by:)
    update!(moderation_status: "visible", moderated_at: nil, moderated_by: nil)
  end

  def approve!(by:)
    update!(moderation_status: "visible", moderated_at: Time.current, moderated_by: by)
  end

  def reject!(by:)
    update!(moderation_status: "hidden", moderated_at: Time.current, moderated_by: by)
  end

  private

  def set_initial_moderation_status
    if user&.comments_require_approval && !user&.admin?
      self.moderation_status = "pending_approval"
    end
  end

  def process_comment
    ProcessCommentJob.perform_later(id) if visible?
  end

  def invalidate_post_show_cache
    Rails.cache.delete(Post.show_cache_key(post.slug)) if post&.slug
  rescue => e
    Rails.logger.error("Comment#invalidate_post_show_cache failed: #{e.message}")
  end

  def user_must_be_verified
    unless user&.member? || user&.admin?
      errors.add(:base, "Only verified members can comment")
    end
  end
end
