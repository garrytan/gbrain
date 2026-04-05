class Admin::DocsController < Admin::BaseController
  include Sitepress::SitePages

  skip_before_action :set_nav_counts

  private

  def mounted_site
    Sitepress.site(:admin)
  end

  def site
    mounted_site.site
  end
end
