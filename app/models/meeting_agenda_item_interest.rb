class MeetingAgendaItemInterest < ApplicationRecord
  # == Data Documentation ==
  # MeetingAgendaItemInterest.
  #
  # == Key Columns ==
  # meeting_agenda_item_id: integer.
  # user_id: integer.

  belongs_to :meeting_agenda_item
  belongs_to :user

  validates :user_id, uniqueness: { scope: :meeting_agenda_item_id }
end
