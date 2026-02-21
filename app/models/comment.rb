class Comment < ApplicationRecord
  belongs_to :post
  belongs_to :user
  belongs_to :parent, class_name: "Comment", optional: true
  has_many :replies, class_name: "Comment", foreign_key: :parent_id, dependent: :destroy

  validates :body, presence: true, length: { maximum: 5000 }
  validate :user_must_be_verified

  scope :top_level, -> { where(parent_id: nil) }
  scope :recent, -> { order(created_at: :desc) }

  # Invalidate the parent post's show page cache when comments change
  after_commit :invalidate_post_show_cache, on: [:create, :update, :destroy]

  # Notify admins + subscribers, extract memories
  after_create_commit :process_comment

  private

  def process_comment
    ProcessCommentJob.perform_later(id)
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
