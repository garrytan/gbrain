require "csv"

namespace :districts do
  desc "Import SF supervisor districts from CSV with PostGIS boundaries"
  task import_sf_supervisors: :environment do
    sf = Jurisdiction.find_by!(code: "ca_sf")

    csv_path = Rails.root.join("db/data/sf_supervisor_districts.csv")

    unless File.exist?(csv_path)
      puts "Error: CSV file not found at #{csv_path}"
      exit 1
    end

    puts "Importing SF Supervisor districts..."

    CSV.foreach(csv_path, headers: true) do |row|
      district_num = row["sup_dist_num"].to_i
      next if district_num == 0

      district = District.find_or_initialize_by(
        jurisdiction: sf,
        district_type: "supervisor",
        code: "D#{district_num}"
      )

      district.number = district_num
      district.name = row["sup_dist_name"]

      # Parse WKT geometry
      wkt = row["multipolygon"]
      if wkt.present?
        # Use PostGIS to parse the WKT
        district.boundary = RGeo::Geographic.spherical_factory(srid: 4326).parse_wkt(wkt)
      end

      district.metadata = {
        "supervisor" => row["sup_name"],
        "data_as_of" => row["data_as_of"]
      }

      district.save!
      puts "  District #{district_num}: #{row['sup_name']}"
    end

    puts "Imported #{District.supervisor.count} supervisor districts"
  end

  desc "Import CA Assembly districts for SF area"
  task import_assembly: :environment do
    ca = Jurisdiction.find_by!(code: "ca")

    # SF area Assembly districts (2022 redistricting)
    # District 17: Matt Haney (eastern SF)
    # District 19: Phil Ting (western SF)

    assembly_districts = [
      { number: 17, name: "Assembly District 17", code: "AD17" },
      { number: 19, name: "Assembly District 19", code: "AD19" },
    ]

    puts "Creating CA Assembly districts..."
    assembly_districts.each do |data|
      District.find_or_create_by!(
        jurisdiction: ca,
        district_type: "assembly",
        code: data[:code]
      ) do |d|
        d.number = data[:number]
        d.name = data[:name]
      end
      puts "  #{data[:name]}"
    end

    puts "Created #{District.assembly.count} assembly districts"
  end

  desc "Import CA Senate districts for SF area"
  task import_senate: :environment do
    ca = Jurisdiction.find_by!(code: "ca")

    # SF area Senate districts (2022 redistricting)
    # District 11: Scott Wiener (entire SF)

    senate_districts = [
      { number: 11, name: "State Senate District 11", code: "SD11" },
    ]

    puts "Creating CA Senate districts..."
    senate_districts.each do |data|
      District.find_or_create_by!(
        jurisdiction: ca,
        district_type: "senate",
        code: data[:code]
      ) do |d|
        d.number = data[:number]
        d.name = data[:name]
      end
      puts "  #{data[:name]}"
    end

    puts "Created #{District.senate.count} senate districts"
  end

  desc "Import Congressional districts for SF area"
  task import_congressional: :environment do
    us = Jurisdiction.find_by!(code: "us")

    # SF Congressional districts (2022 redistricting)
    # CA-11: Nancy Pelosi (most of SF)
    # CA-15: Kevin Mullin (southern SF, San Mateo)

    congressional_districts = [
      { number: 11, name: "California's 11th Congressional District", code: "CA-11" },
      { number: 15, name: "California's 15th Congressional District", code: "CA-15" },
    ]

    puts "Creating Congressional districts..."
    congressional_districts.each do |data|
      District.find_or_create_by!(
        jurisdiction: us,
        district_type: "congressional",
        code: data[:code]
      ) do |d|
        d.number = data[:number]
        d.name = data[:name]
      end
      puts "  #{data[:name]}"
    end

    puts "Created #{District.congressional.count} congressional districts"
  end

  desc "Import BART board districts for SF"
  task import_bart: :environment do
    sf = Jurisdiction.find_by!(code: "ca_sf")

    # BART districts that include SF
    bart_districts = [
      { number: 7, name: "BART District 7", code: "BART-7" },
      { number: 8, name: "BART District 8", code: "BART-8" },
      { number: 9, name: "BART District 9", code: "BART-9" },
    ]

    puts "Creating BART districts..."
    bart_districts.each do |data|
      District.find_or_create_by!(
        jurisdiction: sf,
        district_type: "bart",
        code: data[:code]
      ) do |d|
        d.number = data[:number]
        d.name = data[:name]
      end
      puts "  #{data[:name]}"
    end

    puts "Created #{District.by_type('bart').count} BART districts"
  end

  desc "Import all districts"
  task import_all: :environment do
    Rake::Task["districts:import_sf_supervisors"].invoke
    Rake::Task["districts:import_assembly"].invoke
    Rake::Task["districts:import_senate"].invoke
    Rake::Task["districts:import_congressional"].invoke
    Rake::Task["districts:import_bart"].invoke

    puts "\nTotal districts created: #{District.count}"
  end

  desc "Clear all district data"
  task clear: :environment do
    District.destroy_all
    puts "All districts cleared"
  end
end
