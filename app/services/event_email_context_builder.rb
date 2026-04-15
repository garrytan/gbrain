class EventEmailContextBuilder
  include VerboseLogging
  include UserProfileConcern

  # Build user context for event email personalization.
  # Returns a hash or nil if user should be skipped.
  def self.build(user, event, email_type, meeting_group: nil)
    new(user, event, email_type, meeting_group: meeting_group).build
  end

  def initialize(user, event, email_type, meeting_group: nil)
    @user = user
    @event = event
    @email_type = email_type
    @meeting_group = meeting_group
  end

  def build
    return nil unless eligible?

    context = build_user_profile(@user)
    context.merge!(event_context)
    context.merge!(meeting_group_context) if @email_type == "you_should_meet" && @meeting_group
    context.reject { |_k, v| v.nil? || (v.respond_to?(:empty?) && v.empty?) }
  end

  private

  def eligible?
    return false if @user.email_address.blank?
    return false if EmailEvent.bounced?(@user.email_address)
    true
  end

  def event_context
    invitation = @event.event_invitations.find_by(user: @user)
    {
      event_name: @event.name,
      event_date: @event.formatted_date,
      event_location: @event.location,
      event_description: @event.description,
      rsvp_status: invitation&.status || "not_invited",
      email_type: @email_type,
      is_member: @user.member?,
      membership_status: @user.membership&.status,
      ticketed: @event.ticketed?
    }
  end

  def meeting_group_context
    return {} unless @meeting_group

    other_members = @meeting_group.other_members(@user.id)
    {
      meeting_group_name: @meeting_group.name,
      connection_theme: @meeting_group.connection_theme,
      meeting_group_members: other_members&.map { |m|
        { name: m["name"], bio: m["bio"] || m["summary"] }
      },
      talking_points: @meeting_group.talking_points,
      meeting_area: @meeting_group.try(:meeting_area)
    }
  end
end
