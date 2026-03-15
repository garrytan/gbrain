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

  # Admin sidebar tint — subtle background wash
  def sidebar_bg      = @outlet.accent_color
  def sidebar_bg_tint = "color-mix(in srgb, #{@outlet.accent_color} 8%, #2F2C27)"
  def nav_active_bg   = "color-mix(in srgb, #{@outlet.accent_color} 15%, transparent)"
end
