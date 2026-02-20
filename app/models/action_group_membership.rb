class ActionGroupMembership < ApplicationRecord
  belongs_to :action_group
  belongs_to :user

  validates :user_id, uniqueness: { scope: :action_group_id }
end
