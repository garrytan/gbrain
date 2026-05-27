class SeedCivicImpactAwards2026 < ActiveRecord::Migration[8.0]
  CATEGORY_PREFIX_MAP = {
    "voice" => "voice-of-year",
    "org" => "organizer-of-year",
    "ad" => "best-political-ad",
    "creator" => "best-creator",
    "tech" => "best-civic-tech",
    "cnl" => "best-community-newsletter",
    "pnl" => "best-political-newsletter",
    "x" => "best-x-account",
    "yt" => "best-youtube",
    "inv" => "best-investigative"
  }.freeze

  def up
    seed_dir = Rails.root.join("db/seed_data")
    categories_data = JSON.parse(File.read(seed_dir.join("civic_impact_awards_2026_categories.json")))
    nominees_data = JSON.parse(File.read(seed_dir.join("civic_impact_awards_2026_nominees.json")))

    award = Award.find_or_create_by!(year: 2026) do |a|
      a.name = "Garry's List Civic Impact Awards 2026"
      a.tagline = "California's most impactful civic voices, organizers, creators, and journalists."
      a.opens_at = Time.zone.parse("2026-05-26 00:00:00")
      a.closes_at = Time.zone.parse("2026-12-31 23:59:59")
    end

    categories_by_slug = {}
    categories_data.each_with_index do |row, idx|
      cat = AwardCategory.find_or_initialize_by(award: award, slug: row["id"])
      cat.name = row["name"]
      cat.description = row["description"]
      cat.position = idx
      cat.save!
      categories_by_slug[row["id"]] = cat
    end

    # Group nominees by category for stable per-category positions
    by_category = nominees_data.group_by do |n|
      prefix = n["id"].split("-").first
      CATEGORY_PREFIX_MAP.fetch(prefix)
    end

    by_category.each do |cat_slug, nominees|
      cat = categories_by_slug.fetch(cat_slug)
      nominees.each_with_index do |row, idx|
        nominee = AwardNominee.find_or_initialize_by(award_category: cat, slug: row["id"])
        nominee.name = row["name"]
        nominee.tagline = row["tagline"]
        nominee.expanded_bio = row["expanded"]
        nominee.link_url = row["link"]
        nominee.photo_source_url = row["photo"]
        nominee.photo_scale = row["photoScale"]
        nominee.photo_position = row["photoPosition"]
        nominee.video_id = row["videoId"]
        nominee.position = idx
        nominee.save!
      end
    end
  end

  def down
    Award.where(year: 2026).destroy_all
  end
end
