# frozen_string_literal: true

# Presentation interface for a newsroom's visual identity.
# Wraps the outlet module. Views use newsroom.theme.logo, etc.
#
# Later this can add DB-backed overrides or admin-specific
# presentation without changing the view interface.
class Newsroom::Theme
  def initialize(outlet_module)
    @outlet = outlet_module
  end

  def logo         = @outlet.logo
  def logo_dark    = @outlet.logo_dark
  def site_name    = @outlet.site_name
  def accent_color = @outlet.accent_color
end
