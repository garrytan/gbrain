class MockupsController < ApplicationController
  allow_unauthenticated_access
  skip_before_action :require_invite_or_login

  layout "minimal"

  # GET /mockups/event_tickets — RSVP page for a ticketed event
  def event_tickets
    @event_name = "Fireside Chat with SF Mayor Daniel Lurie & Garry Tan"
    @event_date = "Sunday, April 27, 2026 at 6:00 PM"
    @event_description = "Join us for an intimate fireside chat with Mayor Daniel Lurie and Garry Tan (Y Combinator) about the future of San Francisco."
  end

  # POST /mockups/event_tickets/purchase — simulates clicking "Get Tickets"
  def purchase_ticket
    tier_name = params[:tier_name] || "General Admission (Seat)"
    amount = params[:amount] || "$100"

    MockupTicketMailer.ticket_confirmation(
      email: "mockup@example.com",
      name: "Test User",
      event_name: "Fireside Chat with SF Mayor Daniel Lurie & Garry Tan",
      event_date: "Sunday, April 27, 2026 at 6:00 PM",
      venue: "580 20th St, San Francisco, CA",
      tier_name: tier_name,
      amount: amount
    ).deliver_later

    redirect_to mockup_event_tickets_path, notice: "Confirmation email sent! Check your local mail (letter_opener)."
  end

  # GET /mockups/event_tickets_admin — admin ticket stats
  def event_tickets_admin
    @event_name = "Fireside Chat with SF Mayor Daniel Lurie & Garry Tan"
    @event_date = "Sunday, April 27, 2026 at 6:00 PM"
    @tiers = [
      { name: "VIP", price: "$500", sold: 8, capacity: 20 },
      { name: "Seat", price: "$100", sold: 45, capacity: 100 },
      { name: "Standing", price: "$50", sold: 62, capacity: nil },
      { name: "Virtual", price: "$25", sold: 134, capacity: nil }
    ]
    @total_attendees = @tiers.sum { |t| t[:sold] }

    render layout: "application"
  end
end
