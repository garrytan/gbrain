# Register the admin documentation site for multi-site Sitepress.
Sitepress.sites << Sitepress::Site.new(
  root_path: Rails.root.join("app/content/admin")
)
