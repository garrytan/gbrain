# frozen_string_literal: true

# Merges duplicate publications created by conflicting seed files.
#
# Two seed files created publications with different slug formats:
#   - publications.rb: unhyphenated slugs (sfexaminer) — has org + scraper config
#   - news_publications.rb: hyphenated slugs (sf-examiner) — has articles
#
# This migration keeps the unhyphenated pubs (they have org associations and
# scraper configuration) and moves all content from hyphenated duplicates.
#
# Also fixes affinity scores and creates Voice of San Diego org.
class MergeDuplicatePublications < ActiveRecord::Migration[8.0]
  def up
    # ─── Merge duplicate publication pairs ───
    #
    # Each pair: old (hyphenated, has articles) → new (unhyphenated, has org/config)
    merge_pairs = [
      { old_slug: "sf-examiner",  new_slug: "sfexaminer" },
      { old_slug: "mission-local", new_slug: "missionlocal" },
      { old_slug: "sf-standard",  new_slug: "sfstandard" },
      { old_slug: "48-hills",     new_slug: "48hills" }
    ]

    merge_pairs.each do |pair|
      old_pub = Publication.find_by(slug: pair[:old_slug])
      new_pub = Publication.find_by(slug: pair[:new_slug])

      # Idempotent: skip if either pub doesn't exist (clean DB or already merged)
      next unless old_pub && new_pub

      old_article_count = ContentSource.where(publication_id: old_pub.id).count
      old_crawl_count = CrawlRun.where(publication_id: old_pub.id).count
      say "Merging #{pair[:old_slug]} (#{old_article_count} articles, #{old_crawl_count} crawl runs) → #{pair[:new_slug]}"

      # Move content sources
      ContentSource.where(publication_id: old_pub.id).update_all(publication_id: new_pub.id)

      # Move crawl runs
      CrawlRun.where(publication_id: old_pub.id).update_all(publication_id: new_pub.id)

      # Delete the duplicate
      old_pub.destroy!

      # Update article count on the surviving pub
      new_count = ContentSource.where(publication_id: new_pub.id).count
      new_pub.update_column(:article_count, new_count)

      say "  → #{new_pub.name} now has #{new_count} articles"
    end

    # ─── Fix affinity scores ───
    fix_affinity("missionlocal", -50, "Mission Local")
    fix_affinity("48hills", -99, "48 Hills")

    # ─── Create Voice of San Diego org ───
    unless Organization.exists?(slug: "voice-of-san-diego")
      Organization.create!(
        name: "Voice of San Diego",
        slug: "voice-of-san-diego",
        gl_affinity_score: 15
      )
      say "Created Voice of San Diego org (affinity: 15)"
    end

    # Link Voice of San Diego pub to org if both exist
    vosd_pub = Publication.find_by(slug: "voice-of-san-diego")
    vosd_org = Organization.find_by(slug: "voice-of-san-diego")
    if vosd_pub && vosd_org && vosd_pub.organization_id.nil?
      vosd_pub.update_column(:organization_id, vosd_org.id)
      say "Linked Voice of San Diego publication to org"
    end
  end

  def down
    # This migration merges data — reversal would require knowing original state.
    # The duplicate publications can be recreated by running the old seed file.
    raise ActiveRecord::IrreversibleMigration
  end

  private

  def fix_affinity(org_slug, new_score, name)
    org = Organization.find_by(slug: org_slug)
    if org && org.gl_affinity_score != new_score
      old_score = org.gl_affinity_score
      org.update_column(:gl_affinity_score, new_score)
      say "Fixed #{name} affinity: #{old_score} → #{new_score}"
    end
  end
end
