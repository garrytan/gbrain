class PostNote < ApplicationRecord
  belongs_to :post
  belongs_to :author, class_name: "User"
  belongs_to :resolved_by, class_name: "User", optional: true
  belongs_to :bookmark_folder, optional: true

  validates :priority, inclusion: { in: 1..5 }, allow_nil: true
  validates :body, length: { maximum: 5000 }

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
end
