# frozen_string_literal: true

# Wall in front of an outlet that any visitor with the shared code
# can pass. Submitting the matching code at the prelaunch page sets
# a *signed* `:gated` cookie via InviteCodesController, carrying the
# gate's own code as the payload; the predicate then admits any
# browser whose signed cookie still decodes to a matching code.
# Authenticated users bypass for free.
#
# Why signed-and-bound-to-the-code:
#   - signed: blocks the trivial DevTools bypass where a visitor sets
#     `gated=true` by hand. Forging requires the app's secret_key_base.
#   - bound to the code: rotating the code in source invalidates every
#     issued cookie at once (no separate revocation list needed).
#
# This is a "weak gate" by design — everyone with the code holds the
# same key. Use it for marketing curtains and "fuck off"-style soft
# walls; never rely on it as a real perimeter.
class Outlets::Gates::SharedPassword < Outlets::Gates::Base
  attr_reader :code, :headline, :subhead, :cta_label

  def initialize(code:, headline: "Members only", subhead: nil, cta_label: "Enter")
    @code = code
    @headline = headline
    @subhead = subhead
    @cta_label = cta_label
  end

  # Real requests pass an ActionDispatch cookie jar (responds to
  # `.signed`); unit tests pass a plain Hash. Treat them the same — a
  # plain Hash with the code as the value passes, which keeps unit
  # tests as a bare-hash predicate exercise without dragging in the
  # full Rails cookie machinery.
  def admits?(user:, cookies:)
    return true if user.present?
    jar = cookies.respond_to?(:signed) ? cookies.signed : cookies
    jar[Gated::COOKIE] == @code
  end
end
