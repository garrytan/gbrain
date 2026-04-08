class AddOcdIdToOfficesAndDistricts < ActiveRecord::Migration[8.0]
  disable_ddl_transaction!

  def up
    add_column :offices, :ocd_id, :string unless column_exists?(:offices, :ocd_id)
    add_index :offices, :ocd_id, algorithm: :concurrently, if_not_exists: true
    add_index :offices, [:ocd_id, :title], unique: true, where: "ocd_id IS NOT NULL",
      name: "index_offices_on_ocd_id_and_title", algorithm: :concurrently, if_not_exists: true

    add_column :districts, :ocd_id, :string unless column_exists?(:districts, :ocd_id)
    add_index :districts, :ocd_id, algorithm: :concurrently, if_not_exists: true
    add_index :districts, [:ocd_id, :district_type, :code], unique: true, where: "ocd_id IS NOT NULL",
      name: "index_districts_on_ocd_id_and_district_type_and_code", algorithm: :concurrently, if_not_exists: true

    # Backfill Offices from existing Jurisdiction FK (SQL for us/ca)
    execute <<~SQL
      UPDATE offices
      SET ocd_id = CASE
        WHEN j.code = 'us' THEN 'ocd-division/country:us'
        WHEN j.code = 'ca' THEN 'ocd-division/country:us/state:ca'
        ELSE NULL
      END
      FROM jurisdictions j
      WHERE offices.jurisdiction_id = j.id
        AND j.code IN ('us', 'ca')
        AND offices.ocd_id IS NULL
    SQL

    # Ruby backfill for CA municipal jurisdictions (slug expansion + place/county lookup)
    Office.reset_column_information
    Office.includes(:jurisdiction).where(ocd_id: nil).find_each do |o|
      next unless o.jurisdiction
      base = OcdIdBuilder.jurisdiction_base(o.jurisdiction.code)
      o.update_column(:ocd_id, base) if base
    end

    # Backfill Districts
    District.reset_column_information
    District.includes(:jurisdiction).find_each do |d|
      next unless d.jurisdiction
      base = OcdIdBuilder.jurisdiction_base(d.jurisdiction.code)
      d.update_column(:ocd_id, base) if base
    end

    # Backfill BallotMeasures that have jurisdiction_id but no ocd_id
    BallotMeasure.where(ocd_id: [nil, ""]).where.not(jurisdiction_id: nil).includes(:jurisdiction).find_each do |bm|
      next unless bm.jurisdiction
      base = OcdIdBuilder.jurisdiction_base(bm.jurisdiction.code)
      bm.update_column(:ocd_id, base) if base
    end

    # Backfill Races that have no ocd_id but have an office with a jurisdiction
    Race.where(ocd_id: [nil, ""]).where.not(office_id: nil).includes(office: :jurisdiction).find_each do |r|
      next unless r.office&.jurisdiction
      ocd_id = OcdIdBuilder.for_race(
        jurisdiction_code: r.office.jurisdiction.code,
        district_type: r.district_type,
        district_number: r.district_number
      )
      r.update_column(:ocd_id, ocd_id) if ocd_id
    end
  end

  def down
    remove_index :offices, name: "index_offices_on_ocd_id_and_title", if_exists: true
    remove_index :offices, :ocd_id, if_exists: true
    remove_column :offices, :ocd_id

    remove_index :districts, name: "index_districts_on_ocd_id_and_district_type_and_code", if_exists: true
    remove_index :districts, :ocd_id, if_exists: true
    remove_column :districts, :ocd_id
  end
end
