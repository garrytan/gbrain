class CreateGarrysListOrganization < ActiveRecord::Migration[8.0]
  def up
    org = Organization.find_or_create_by!(slug: "garrys-list") do |o|
      o.name = "Garry's List"
      o.description = "Bay Area civic engagement platform. We help members stay informed and take action on local politics."
      o.mission_statement = "Empower citizens to build a better Bay Area through informed civic engagement."
      o.website_url = "https://garryslist.org"
      o.region = "sf"
      o.group_type = "nonprofit"
      o.gl_affinity_score = 100
      o.active = true
      o.core_issues = %w[housing public_safety education fiscal_responsibility]
    end
  end

  def down
    Organization.where(slug: "garrys-list").destroy_all
  end
end
