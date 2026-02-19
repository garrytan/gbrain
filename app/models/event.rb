class Event < ApplicationRecord
  has_many :event_invitations, dependent: :destroy
  has_many :users, through: :event_invitations

  validates :name, presence: true, uniqueness: true

  def confirmed_count
    event_invitations.confirmed.count
  end

  def at_capacity?
    capacity.present? && confirmed_count >= capacity
  end
end
