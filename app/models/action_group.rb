class ActionGroup < ApplicationRecord
  has_many :action_group_memberships, dependent: :destroy
  has_many :users, through: :action_group_memberships

  validates :name, presence: true, uniqueness: true

  scope :active, -> { where(is_active: true) }
  scope :ordered, -> { order(position: :asc, name: :asc) }
end
