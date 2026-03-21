class MeetingsController < ApplicationController
  before_action :require_authentication
  before_action :require_member
  before_action :set_meeting, except: :index

  layout "city_chat", except: :index

  def index
    @live_meetings = Meeting.with_live_broadcast.order(starts_at: :desc)
    @upcoming_meetings = Meeting.upcoming.includes(:meeting_agenda_items)
    @past_meetings = Meeting.adjourned.order(starts_at: :desc).limit(20)
  end

  def show
    @tab = "chat"
    @broadcast = @meeting.broadcast
    @feed = @meeting.chat_feed_items
    @interest_counts = MeetingAgendaItemInterest
      .where(meeting_agenda_item_id: @meeting.meeting_agenda_item_ids)
      .group(:meeting_agenda_item_id)
      .count
  end

  def minutes_tab
    @tab = "minutes"
    @broadcast = @meeting.broadcast
    @feed = @meeting.minutes_feed_items
  end

  def create_message
    @broadcast = @meeting.broadcast

    @message = MeetingChatMessage.new(
      meeting: @meeting,
      meeting_broadcast: @broadcast,
      body: params[:body],
      user: current_user,
      username: current_user.name.presence || current_user.email_address.split("@").first,
      occurred_at: Time.current
    )

    if @message.save
      render turbo_stream: []
    else
      render turbo_stream: turbo_stream.update(
        "city-chat-error",
        html: @message.errors.full_messages.first
      ), status: :unprocessable_entity
    end
  end

  def messages
    since_id = params[:since].to_i
    chat_messages = @meeting.broadcast&.meeting_chat_messages || MeetingChatMessage.none

    @new_messages = if since_id > 0
      chat_messages.where("id > ?", since_id).order(:occurred_at)
    else
      chat_messages.recent.reverse
    end

    render partial: "city_chat/messages_poll", locals: { messages: @new_messages }
  end

  private

  def set_meeting
    @meeting = Meeting.find(params[:id])
  end
end
