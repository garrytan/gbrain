class Admin::DocsController < Admin::BaseController
  include Sitepress::SitePages

  self.site = Sitepress.sites.fetch(Rails.root.join("app/content/admin"))

  skip_before_action :set_nav_counts
end
