# frozen_string_literal: true

# Presentation interface for a newsroom's visual identity.
# Wraps the outlet module. Views use newsroom.theme for branding.
#
# Produces CSS custom properties for admin theming via `to_admin_css`.
# The admin layout injects these as :root overrides so all admin CSS
# references --admin-* variables instead of hardcoded colors.
class Newsroom::Theme
  def initialize(outlet_module)
    @outlet = outlet_module
  end

  # Branding
  def logo         = @outlet.logo
  def logo_dark    = @outlet.logo_dark
  def site_name    = @outlet.site_name
  def accent_color = @outlet.accent_color

  # Admin CSS custom properties
  # The admin layout injects these as :root { --admin-*: ... }
  def admin_css_vars
    {
      "admin-sidebar-bg"    => @outlet.sidebar_bg,
      "admin-content-bg"    => @outlet.content_bg,
      "admin-accent"        => @outlet.accent_color,
      "admin-accent-subtle" => "color-mix(in srgb, #{@outlet.accent_color} 15%, transparent)",
    }
  end

  def to_admin_css
    vars = admin_css_vars.map { |k, v| "--#{k}: #{v}" }.join("; ")
    ":root { #{vars} }"
  end
end
