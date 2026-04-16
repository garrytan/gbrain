class NewsroomXAccount < ApplicationRecord
  # == Data Documentation ==
  # Join table: which newsrooms track which X accounts. One XAccount per real
  # handle (deduped API cost); a handle is fetched iff at least one newsroom
  # has an active join row pointing at it.
  #
  # == Key Columns ==
  # newsroom_id: integer.
  # x_account_id: integer.
  # active: boolean (default true).
  # posts_count: integer. Hand-maintained counter (no direct FK from Post).
  #   Refreshed via Post after_commit and #recalculate_posts_count!.

  belongs_to :newsroom
  belongs_to :x_account

  validates :newsroom_id, uniqueness: { scope: :x_account_id }

  scope :active, -> { where(active: true) }

  def posts
    newsroom.posts.from_x_account(x_account_id)
  end

  def recalculate_posts_count!
    update_column(:posts_count, posts.distinct.count)
  end

  def activate!
    update!(active: true) unless active?
    self
  end
end
