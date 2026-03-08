# X Accounts Seed Data
# Run with: rails runner db/seeds/x_accounts.rb
#
# These are the X accounts we sync for content signals.
# is_garry: true marks Garry's account as the reference point for alignment.

puts "Creating/updating X accounts..."

x_accounts = [
  # Garry Tan - the reference point (always +100 affinity)
  {
    username: "garrytan",
    display_name: "Garry Tan",
    is_garry: true,
    active: true,
    organization_slug: nil  # Garry's personal account; org posting uses SocialConnection on Organization
  },

  # Strong allies
  {
    username: "GrowSF",
    display_name: "GrowSF",
    organization_slug: "growsf"
  },
  {
    username: "cayimby",
    display_name: "CA YIMBY",
    organization_slug: "ca-yimby"
  },
  {
    username: "SFBlueprint_",
    display_name: "Blueprint for a Better SF",
    organization_slug: "blueprint-sf"
  },
  {
    username: "StopCrimeSFnews",
    display_name: "Stop Crime SF",
    organization_slug: "stop-crime-sf"
  },
  {
    username: "HACdotorg",
    display_name: "Housing Action Coalition",
    organization_slug: "housing-action-coalition"
  },
  {
    username: "FamiliesForSF",
    display_name: "Families for San Francisco",
    organization_slug: "families-sf"
  },
  {
    username: "SFParents",
    display_name: "SF Parent Action",
    organization_slug: "sf-parent-action"
  },
  {
    username: "abundantsf",
    display_name: "Abundant SF",
    organization_slug: "abundant-sf"
  }
]

x_accounts.each do |account_data|
  org = if account_data[:organization_slug]
    Organization.find_by(slug: account_data[:organization_slug])
  end

  account = XAccount.find_or_initialize_by(username: account_data[:username].downcase)
  account.assign_attributes(
    display_name: account_data[:display_name],
    is_garry: account_data[:is_garry] || false,
    active: account_data[:active].nil? ? true : account_data[:active],
    organization: org
  )

  if account.save
    affinity = account.affinity_score
    garry_tag = account.is_garry? ? " ⭐ (REFERENCE)" : ""
    org_tag = org ? " [#{org.name}]" : ""
    puts "  ✓ @#{account.username} (affinity: #{affinity})#{garry_tag}#{org_tag}"
  else
    puts "  ✗ @#{account_data[:username]}: #{account.errors.full_messages.join(', ')}"
  end
end

puts "\nDone! #{XAccount.count} X accounts in database."
puts "  - #{XAccount.active.count} active"
puts "  - #{XAccount.garry.count} Garry account(s)"
