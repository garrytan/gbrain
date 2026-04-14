class MockupTicketMailer < ApplicationMailer
  default from: "Garry Tan <garry@garryslist.org>"

  def ticket_confirmation(email:, name:, event_name:, event_date:, venue:, tier_name:, amount:)
    @name = name
    @first_name = name&.split&.first || "there"
    @event_name = event_name
    @event_date = event_date
    @venue = venue
    @tier_name = tier_name
    @amount = amount

    mail(to: email, subject: "You're confirmed: #{event_name}")
  end
end
