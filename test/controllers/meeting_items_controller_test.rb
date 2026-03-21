require "test_helper"

class MeetingItemsControllerTest < ActionDispatch::IntegrationTest
  setup do
    sign_in_as(users(:verified_user))
    @meeting = meetings(:scheduled_meeting)
    @item = meeting_agenda_items(:housing_item)
  end

  test "show renders agenda item deep-link" do
    get meeting_item_path(@meeting, @item)
    assert_response :success
    assert_select "p", text: /Housing/
  end

  test "toggle_interest creates interest" do
    assert_difference "MeetingAgendaItemInterest.count", 1 do
      post toggle_interest_meeting_item_path(@meeting, @item)
    end
    assert_response :redirect
  end

  test "toggle_interest removes existing interest" do
    MeetingAgendaItemInterest.create!(meeting_agenda_item: @item, user: users(:verified_user))

    assert_difference "MeetingAgendaItemInterest.count", -1 do
      post toggle_interest_meeting_item_path(@meeting, @item)
    end
    assert_response :redirect
  end

  test "requires authentication" do
    sign_out
    get meeting_item_path(@meeting, @item)
    assert_response :redirect
  end
end
