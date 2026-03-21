class MeetingItemsController < ApplicationController
  before_action :require_authentication
  before_action :require_member
  before_action :set_meeting
  before_action :set_item

  layout "city_chat"

  def show
    @broadcast = @meeting.broadcast
    @tab = "minutes"
    @feed = @meeting.minutes_feed_items
    @interest_count = @item.meeting_agenda_item_interests.count
    @user_interested = @item.meeting_agenda_item_interests.exists?(user: current_user)
  end

  def toggle_interest
    interest = @item.meeting_agenda_item_interests.find_by(user: current_user)

    if interest
      interest.destroy
    else
      @item.meeting_agenda_item_interests.create!(user: current_user)
    end

    redirect_back fallback_location: meeting_item_path(@meeting, @item)
  end

  private

  def set_meeting
    @meeting = Meeting.find(params[:meeting_id])
  end

  def set_item
    @item = @meeting.meeting_agenda_items.find(params[:id])
  end
end
