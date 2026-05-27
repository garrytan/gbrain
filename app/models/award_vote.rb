class AwardVote < ApplicationRecord
  # == Data Documentation ==
  # A single approved member's vote in one AwardCategory. Uniqueness is
  # enforced both at the model level and via DB unique index on
  # [user_id, award_category_id] — one vote per category per user.

  belongs_to :user
  belongs_to :award_category
  belongs_to :award_nominee

  validates :user_id, uniqueness: { scope: :award_category_id }
  validate :nominee_belongs_to_category
  validate :user_is_approved_member

  private

  def nominee_belongs_to_category
    return if award_nominee.blank? || award_category.blank?
    return if award_nominee.award_category_id == award_category_id
    errors.add(:award_nominee, "must belong to the chosen category")
  end

  def user_is_approved_member
    return if user.blank?
    # Mirror the BallotsController#require_member gate, which admits admins as
    # well as approved members. Without this, an admin who is not a member
    # passes the controller gate but fails this validation, so vote.save!
    # raises RecordInvalid -> HTTP 422.
    return if user.member? || user.admin?
    errors.add(:user, "must be an approved Garry's List member to vote")
  end
end
