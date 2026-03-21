require "test_helper"

class MeetingAgendaItemInterestTest < ActiveSupport::TestCase
  test "validates uniqueness of user per agenda item" do
    item = meeting_agenda_items(:housing_item)
    user = users(:verified_user)

    MeetingAgendaItemInterest.create!(meeting_agenda_item: item, user: user)

    duplicate = MeetingAgendaItemInterest.new(meeting_agenda_item: item, user: user)
    assert_not duplicate.valid?
    assert_includes duplicate.errors[:user_id], "has already been taken"
  end

  test "allows same user to be interested in different items" do
    user = users(:verified_user)

    MeetingAgendaItemInterest.create!(meeting_agenda_item: meeting_agenda_items(:housing_item), user: user)
    interest = MeetingAgendaItemInterest.new(meeting_agenda_item: meeting_agenda_items(:procedural_item), user: user)
    assert interest.valid?
  end

  test "destroys interests when agenda item is destroyed" do
    item = meeting_agenda_items(:housing_item)
    user = users(:verified_user)
    MeetingAgendaItemInterest.create!(meeting_agenda_item: item, user: user)

    assert_difference "MeetingAgendaItemInterest.count", -1 do
      item.destroy!
    end
  end
end
