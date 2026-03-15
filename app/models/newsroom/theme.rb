# frozen_string_literal: true

# Presentation interface for a newsroom's visual identity.
# Produces CSS custom properties for admin theming via `to_admin_css`.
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
  def admin_css_vars
    {
      "admin-sidebar-bg"     => @outlet.sidebar_bg,
      "admin-content-bg"     => @outlet.content_bg,
      "admin-card-bg"        => @outlet.card_bg,
      "admin-border"         => @outlet.border_color,
      "admin-border-subtle"  => @outlet.border_subtle,
      "admin-neutral-bg"     => @outlet.neutral_bg,
      "admin-accent"         => @outlet.accent_color,
      "admin-accent-subtle"  => "color-mix(in srgb, #{@outlet.accent_color} 15%, transparent)",
      "admin-text-primary"   => @outlet.text_primary,
      "admin-text-secondary" => @outlet.text_secondary,
      "admin-text-muted"     => @outlet.text_muted,
    }
  end

  def to_admin_css
    vars = admin_css_vars.map { |k, v| "--#{k}: #{v}" }.join("; ")
    ":root { #{vars} }"
  end
end
