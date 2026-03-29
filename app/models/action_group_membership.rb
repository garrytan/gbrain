class ActionGroupMembership < ApplicationRecord
  # == Data Documentation ==
  # ActionGroupMembership.
  #
  # == Key Columns ==
  # action_group_id: integer.
  # user_id: integer.
  # reason: text (nullable).
  # status: string.

  belongs_to :action_group
  belongs_to :user

  validates :user_id, uniqueness: { scope: :action_group_id }

  # Reason is only writable on new records
  def reason=(value)
    super if new_record?
  end
end
