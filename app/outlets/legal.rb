# frozen_string_literal: true

# Per-outlet legal page config. Outlets always have legal info, but
# they don't all host it themselves: GL renders local /terms and
# /privacy pages; RA points to YC's central legal page.
#
# Construction:
#   Outlets::Legal.new(terms_url: nil, privacy_url: nil)
#     → outlet hosts terms + privacy locally; footer links use
#       terms_path / privacy_path; the controller actions render.
#
#   Outlets::Legal.new(terms_url: "https://...#tou", privacy_url: ...)
#     → footer links go straight to the external URLs; the local
#       /terms and /privacy routes 404 for that outlet.
#
# Outlets that return `nil` from `#legal` opt out entirely (no footer
# links, local routes 404). Useful for raw-data outlets without a
# legal page.
class Outlets::Legal
  attr_reader :terms_url, :privacy_url

  def initialize(terms_url: nil, privacy_url: nil)
    @terms_url = terms_url
    @privacy_url = privacy_url
  end

  def terms_local?   = terms_url.nil?
  def privacy_local? = privacy_url.nil?
end
