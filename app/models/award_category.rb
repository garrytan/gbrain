class AwardCategory < ApplicationRecord
  # == Data Documentation ==
  # A single award category (e.g. "Voice of the Year") on a yearly Award
  # ballot. Each category has 2-4 nominees; members pick one.

  belongs_to :award
  has_many :award_nominees, -> { order(:position) }, dependent: :destroy
  has_many :award_votes, dependent: :destroy

  validates :slug, presence: true, uniqueness: { scope: :award_id }
  validates :name, presence: true
  validates :position, presence: true, numericality: { only_integer: true }

  scope :ordered, -> { order(:position) }

  def tally
    award_votes.group(:award_nominee_id).count
  end
end
