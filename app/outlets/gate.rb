# frozen_string_literal: true

# Wall in front of an outlet. Outlets opt in by defining a `gate`
# method that returns a Gate; absent (nil) means no wall.
#
# A gate with a `code` shows a textbox; submitting the matching code
# sets the `:gated` cookie and unlocks the outlet for that browser.
# A gate without a code is a hard wall — nothing gets through.
#
# Gate is a config object only. Cookie management and rendering live
# in the Gated controller concern.
class Outlets::Gate
  attr_reader :code, :headline, :subhead, :cta_label

  def initialize(code: nil, headline: "Members only", subhead: nil, cta_label: "Enter")
    @code = code
    @headline = headline
    @subhead = subhead
    @cta_label = cta_label
  end

  def codeless? = code.nil?
end
