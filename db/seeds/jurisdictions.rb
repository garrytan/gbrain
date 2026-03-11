# Seed jurisdictions required by districts:import_all
puts "Seeding jurisdictions..."

us = Jurisdiction.find_or_create_by!(code: "us") do |j|
  j.name = "United States"
  j.jurisdiction_type = "federal"
end
puts "  ✓ #{us.name} (#{us.code})"

ca = Jurisdiction.find_or_create_by!(code: "ca") do |j|
  j.name = "California"
  j.jurisdiction_type = "state"
  j.parent = us
end
puts "  ✓ #{ca.name} (#{ca.code})"

sf = Jurisdiction.find_or_create_by!(code: "ca_sf") do |j|
  j.name = "City and County of San Francisco"
  j.jurisdiction_type = "municipal"
  j.is_consolidated_city_county = true
  j.parent = ca
end
puts "  ✓ #{sf.name} (#{sf.code})"

puts "Jurisdictions seeded: #{Jurisdiction.count}"
