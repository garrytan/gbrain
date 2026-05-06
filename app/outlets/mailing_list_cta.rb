# frozen_string_literal: true

# Per-outlet config for the slide-up "join the mailing list" footer
# popup. Outlets opt in by defining a `mailing_list_cta` method that
# returns an `Outlets::MailingListCta`; nil means no popup is shown
# and the signup endpoint refuses POSTs from that outlet.
#
# All copy and the form target live here so the partial is one
# rendered template across outlets — no per-outlet template branching.
class Outlets::MailingListCta
  attr_reader :greeting, :pitch, :subtitle, :cta_label, :endpoint_path

  def initialize(greeting:, pitch:, subtitle:, cta_label:, endpoint_path:)
    @greeting = greeting
    @pitch = pitch
    @subtitle = subtitle
    @cta_label = cta_label
    @endpoint_path = endpoint_path
  end
end
