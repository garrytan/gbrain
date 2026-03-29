class PostNote < ApplicationRecord
  # == Data Documentation ==
  # PostNote.
  #
  # == Key Columns ==
  # post_id: integer.
  # author_id: integer.
  # body: text (nullable).
  # priority: integer (nullable).
  # resolved_at: datetime (nullable).
  # resolved_by_id: integer (nullable).
  # bookmark_folder_id: integer (nullable).

  belongs_to :post
  belongs_to :author, class_name: "User"
  belongs_to :resolved_by, class_name: "User", optional: true
  belongs_to :bookmark_folder, optional: true

  validates :priority, inclusion: { in: 1..5 }, allow_nil: true
  validates :body, length: { maximum: 5000 }
  validate :bookmark_folder_exists, if: -> { bookmark_folder_id.present? }

  before_validation { self.body = body&.strip.presence }

  scope :unresolved, -> { where(resolved_at: nil) }
  scope :resolved, -> { where.not(resolved_at: nil) }
  scope :newest_first, -> { order(created_at: :desc) }

  def resolved?
    resolved_at.present?
  end

  def resolve!(by:)
    update!(resolved_at: Time.current, resolved_by: by)
  end

  def unresolve!
    update!(resolved_at: nil, resolved_by: nil)
  end

  # Send folder-assignment emails if the bookmark_folder changed on last save.
  # Uses ActiveRecord dirty tracking — call immediately after save!.
  def notify_folder_change!
    return unless saved_change_to_bookmark_folder_id?
    return unless bookmark_folder&.notifiers&.any?

    bookmark_folder.notifiers.where.not(id: author_id).each do |notifier|
      AdminMailer.bookmark_folder_assigned(self, notifier).deliver_later
    end
  end

  private

  def bookmark_folder_exists
    errors.add(:bookmark_folder_id, "is invalid") unless BookmarkFolder.exists?(bookmark_folder_id)
  end
end
