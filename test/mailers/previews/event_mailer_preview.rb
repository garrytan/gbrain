class EventMailerPreview < ActionMailer::Preview
  def drip_1
    EventMailer.drip_1(preview_invitation)
  end

  def drip_2
    EventMailer.drip_2(preview_invitation)
  end

  def drip_3
    EventMailer.drip_3(preview_invitation)
  end

  private

  def preview_invitation
    event = Event.first || Event.new(
      name: "Garry's List Launch Party",
      description: "Join us to celebrate the launch of Garry's List — an evening of great conversation with fellow civic-minded Californians.",
      event_date: 2.weeks.from_now,
      capacity: 888
    )

    user = User.where.not(name: nil).first || User.new(
      name: "Jane Doe",
      email_address: "jane@example.com"
    )

    invitation = EventInvitation.find_by(event: event, user: user) || EventInvitation.new(
      event: event,
      user: user,
      status: "awaiting_reply",
      drip_step: 1,
      invited_at: Time.current
    )

    invitation
  end
end
