# Configure named sitepress sites
Rails.application.config.to_prepare do
  Sitepress.mount :admin,
    root_path: Rails.root.join("app/content"),
    mount_path: "/admin/docs"
end
