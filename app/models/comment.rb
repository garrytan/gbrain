# Comment moderation states:
#
#                      User posts comment
#                             |
#                   user.comments_require_approval?
#                      /                \
#                    no                 yes
#                    /                    \
#              +----------+        +-----------------+
#              | visible  |        | pending_approval|
#              +----+-----+        +-------+---------+
#                   |                /           \
#              admin hides     approve!(by:)  reject!(by:)
#                   |              /               \
#              +----------+  +----------+    +----------+
#              |  hidden  |  | visible  |    |  hidden  |
#              +----+-----+  +----------+    +----------+
#                   |
#              unhide!(by:)
#                   |
#              +----------+
#              | visible  |
#              +----------+
#
# Auto-hold: ProcessCommentJob moves visible -> pending_approval if AI score < 20
#
class Comment < ApplicationRecord
  # == Data Documentation ==
  # User comment on a published post. Active members only.
  #
  # == Key Columns ==
  # body: text.
  # parent_id: integer (nullable).
  # post_id: integer.
  # user_id: integer.
  # moderation_status: string.
  # moderated_at: datetime (nullable).
  # moderated_by_id: integer (nullable).
  # moderation_score: integer (nullable).
  # moderation_reasoning: text (nullable).

  MODERATION_STATUSES = %w[visible hidden pending_approval].freeze
  AUTO_HOLD_THRESHOLD = 20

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
  scope :from_moderated_users, -> {
    joins(:user).where(users: { comments_require_approval: true }, moderation_status: "visible")
  }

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

  after_commit :invalidate_post_show_cache, on: [:create, :update, :destroy]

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

  # Extracted subscriber notification logic — called from ProcessCommentJob
  # and Admin::CommentsController#approve (DRY)
  def self.notify_subscribers(comment)
    return unless comment.visible?

    CommentSubscription
      .for_post(comment.post)
      .excluding_user(comment.user)
      .includes(:user)
      .find_each do |subscription|
        next if EmailEvent.bounced?(subscription.user.email_address)
        CommentMailer.subscriber_notification(comment, subscription.user).deliver_later
      end
  end

  private

  def set_initial_moderation_status
    if user&.comments_require_approval && !user&.admin?
      self.moderation_status = "pending_approval"
    end
  end

  def process_comment
    ProcessCommentJob.perform_later(id)
  end

  def invalidate_post_show_cache
    Outlets::PageCache.invalidate_post_show(post&.slug, post&.newsroom&.outlet_module)
  rescue => e
    Rails.logger.error("Comment#invalidate_post_show_cache failed: #{e.message}")
  end

  def user_must_be_verified
    unless user&.member? || user&.admin?
      errors.add(:base, "Only verified members can comment")
    end
  end
end
