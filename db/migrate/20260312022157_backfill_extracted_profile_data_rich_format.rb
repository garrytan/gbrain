# Backfill extracted_profile_data from flat strings to rich format.
#
# Before: {"occupation" => "Engineer", "location" => "Oakland"}
# After:  {"occupation" => {"value" => "Engineer", "confidence" => "medium", "extracted_at" => "..."}, ...}
#
# Handles mixed data (some keys already rich, some still flat) gracefully.
# Safe to run multiple times — already-rich entries are left unchanged.
class BackfillExtractedProfileDataRichFormat < ActiveRecord::Migration[8.0]
  def up
    Membership.where.not(extracted_profile_data: nil).find_each do |m|
      epd = m.extracted_profile_data
      next unless epd.is_a?(Hash)

      needs_update = epd.any? { |_k, v| v.is_a?(String) }
      next unless needs_update

      updated = epd.transform_values { |v|
        if v.is_a?(String) && v.present?
          { "value" => v, "confidence" => "medium", "extracted_at" => Time.current.iso8601 }
        else
          v # already rich format, nil, or empty
        end
      }
      m.update_columns(extracted_profile_data: updated)
    end
  end

  def down
    # Reversible: unwrap rich format back to flat strings
    Membership.where.not(extracted_profile_data: nil).find_each do |m|
      epd = m.extracted_profile_data
      next unless epd.is_a?(Hash)

      needs_update = epd.any? { |_k, v| v.is_a?(Hash) && v.key?("value") }
      next unless needs_update

      updated = epd.transform_values { |v|
        v.is_a?(Hash) && v.key?("value") ? v["value"] : v
      }
      m.update_columns(extracted_profile_data: updated)
    end
  end
end
