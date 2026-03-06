class DraftComment < ApplicationRecord
  belongs_to :post
  belongs_to :user

  validates :body, presence: true, length: { maximum: 2000 }
  validates :highlighted_text, presence: true, length: { maximum: 1000 }
  validates :text_context, length: { maximum: 2000 }
  validate :within_per_user_post_limit, on: :create

  scope :oldest_first, -> { order(created_at: :asc) }

  # Public-facing author display — never exposes email
  def public_author_name
    user.name.presence || "Anonymous"
  end

  private

  def within_per_user_post_limit
    return unless post && user
    if DraftComment.where(post: post, user: user).count >= 50
      errors.add(:base, "Comment limit reached for this post")
    end
  end
end
