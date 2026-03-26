class ActionGroupMembership < ApplicationRecord
  belongs_to :action_group
  belongs_to :user

  validates :user_id, uniqueness: { scope: :action_group_id }

  # Reason is only writable on new records
  def reason=(value)
    super if new_record?
  end
end
