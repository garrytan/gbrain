class EventMailerPreview < ActionMailer::Preview
  # Free event (RSVP button) — the baseline.
  def ai_event_email_free_invite
    EventMailer.ai_event_email(build_user_email(ticketed: false))
  end

  # Ticketed event (raw ActBlue link at bottom, no button) — the new behavior.
  def ai_event_email_ticketed_invite
    EventMailer.ai_event_email(build_user_email(ticketed: true))
  end

  def ai_event_email_ticketed_follow_up
    EventMailer.ai_event_email(build_user_email(ticketed: true, email_type: "event_follow_up"))
  end

  def ai_event_email_ticketed_save_the_date
    EventMailer.ai_event_email(build_user_email(ticketed: true, email_type: "event_save_the_date"))
  end

  private

  def build_user_email(ticketed:, email_type: "event_initial_invite")
    event = Event.new(
      id: 999_001,
      name: "Fireside Chat with Mayor Lurie",
      description: "An evening conversation with Mayor Daniel Lurie.",
      event_date: Time.zone.parse("2026-04-27 18:30"),
      location: "The Pearl, 601 19th St, SF",
      location_confirmed: true,
      time_tbd: false,
      ticketing_mode: ticketed ? "actblue" : "free",
      actblue_form_url: ticketed ? "https://secure.actblue.com/donate/lurie-fireside-chat" : nil
    )

    user = User.new(id: 999_002, name: "Jane Doe", email_address: "jane@example.com")

    run = EventEmailRun.new(id: 999_003, event: event, email_type: "initial_invite")

    UserEmail.new(
      id: 999_004,
      user: user,
      event_email_run: run,
      email_type: email_type,
      generated_subject: ticketed ? "Fireside chat with Mayor Lurie" : "Come to our launch party",
      generated_body: <<~BODY
        Hi Jane,

        I'd love for you to come to this. It's going to be a great conversation
        and I think you'll enjoy the room.

        -Garry
        Founder, garryslist.org
      BODY
    )
  end
end
