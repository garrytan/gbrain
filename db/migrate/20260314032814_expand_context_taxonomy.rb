# frozen_string_literal: true

# Expand article type taxonomy from 4 → 8 types.
# - Renames tech_showcase → tech_vision (slug + name)
# - Backfills Post outline JSONB for the rename
# - Seeds 4 new WritingContext records
# - Enriches ALL 8 contexts with 1500+ char context_instructions (audience + structure + closing inline)
# - Populates context_profile JSONB on all 8 contexts
#
# Idempotent: uses find_or_initialize_by(slug:) + save! so re-running is safe.
# Context definitions live in db/seeds/writing_contexts.yml.
class ExpandContextTaxonomy < ActiveRecord::Migration[8.0]
  def up
    # ── Step 1: Rename tech_showcase → tech_vision ──────────────────────────
    tech = WritingContext.find_by(slug: "tech_showcase")
    if tech
      tech.update!(slug: "tech_vision", name: "Tech Vision")
      Rails.logger.info "[ExpandContextTaxonomy] Renamed tech_showcase → tech_vision"
    end

    # ── Step 2: Backfill Post outline JSONB (single SQL UPDATE) ───────────
    execute <<~SQL
      UPDATE posts SET outline = jsonb_set(outline, '{article_type}', '"tech_vision"')
      WHERE outline IS NOT NULL AND outline->>'article_type' = 'tech_showcase'
    SQL
    Rails.logger.info "[ExpandContextTaxonomy] Backfilled Post outlines: tech_showcase → tech_vision"

    # ── Step 3: Seed/update all 8 contexts from YAML ─────────────────────
    editorial_stance = AppConstants.editorial_stance
    yaml_path = Rails.root.join("db/seeds/writing_contexts.yml")
    contexts = YAML.load_file(yaml_path)

    contexts.each do |slug, attrs|
      instructions = attrs["context_instructions"].strip
      instructions = instructions.gsub("{{editorial_stance}}", editorial_stance)

      ctx = WritingContext.find_or_initialize_by(slug: slug, is_global: true)
      ctx.assign_attributes(
        name: attrs["name"],
        position: attrs["position"],
        description: attrs["description"],
        context_instructions: instructions,
        context_profile: attrs["context_profile"]&.deep_symbolize_keys
      )
      ctx.save!
      Rails.logger.info "[ExpandContextTaxonomy] Seeded/updated context: #{slug} (#{ctx.previously_new_record? ? 'created' : 'updated'})"
    end
  end

  def down
    # Reverse the rename
    tech = WritingContext.find_by(slug: "tech_vision")
    tech&.update!(slug: "tech_showcase", name: "Tech Showcase")

    # Reverse Post JSONB backfill
    execute <<~SQL
      UPDATE posts SET outline = jsonb_set(outline, '{article_type}', '"tech_showcase"')
      WHERE outline IS NOT NULL AND outline->>'article_type' = 'tech_vision'
    SQL

    # Remove the 4 new contexts (keep original 4)
    %w[expose_accountability character_study data_demolition satire_creative].each do |slug|
      WritingContext.find_by(slug: slug, is_global: true)&.destroy
    end
  end
end
