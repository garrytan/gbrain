class Comment < ApplicationRecord
  belongs_to :post
  belongs_to :user
  belongs_to :parent, class_name: "Comment", optional: true
  has_many :replies, class_name: "Comment", foreign_key: :parent_id, dependent: :destroy

  validates :body, presence: true, length: { maximum: 5000 }
  validate :user_must_be_verified

  scope :top_level, -> { where(parent_id: nil) }
  scope :recent, -> { order(created_at: :desc) }

  private

  def user_must_be_verified
    unless user&.verified? || user&.admin?
      errors.add(:base, "Only verified members can comment")
    end
  end
end
