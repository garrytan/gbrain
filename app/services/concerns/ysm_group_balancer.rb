# frozen_string_literal: true

# Shared group-balancing logic for YouShouldMeet clustering.
# Used by both YouShouldMeetService (production) and YouShouldMeetEvalRunner (evals).
#
# After cosine-similarity assigns attendees to theme groups, this concern
# enforces size constraints with a deterministic absorb-then-split pipeline:
#
#   ┌────────────────────────────────────────────────┐
#   │ 1. ABSORB STRAGGLERS                          │
#   │    Groups with ≤ absorb_threshold members:     │
#   │    dissolve, move each member to nearest        │
#   │    non-empty group with room.                  │
#   │    Distances[] still valid here.               │
#   ├────────────────────────────────────────────────┤
#   │ 2. SPLIT OVERSIZED                            │
#   │    Groups with > max_size members:             │
#   │    split into ceil(size/target) sub-groups.    │
#   │    Round-robin by distance to theme centroid.  │
#   │    "(1 of N)" naming. Same theme inherited.    │
#   ├────────────────────────────────────────────────┤
#   │ 3. DROP EMPTY GROUPS                          │
#   │    Remove groups with 0 members.               │
#   └────────────────────────────────────────────────┘
#
# Data structures:
#   assignments - Array of { user_id:, group_idx:, distances: [...] }
#     group_idx = index into groups_data
#     distances = cosine distances to each ORIGINAL theme (not sub-groups)
#   groups_data - Array of group hashes with "user_ids" key (mutated in place)
#
module YsmGroupBalancer
  extend ActiveSupport::Concern

  private

  # Override in includer for logging. No-op by default.
  def balance_log(msg); end

  # ── Main entry point ──

  def split_and_absorb!(assignments, groups_data, min_size:, max_size:, target_size:, absorb_threshold: 3)
    # Step 1: Absorb stragglers while distances[] indices are still valid
    absorb_stragglers!(assignments, groups_data, absorb_threshold: absorb_threshold, max_size: max_size)

    # Step 2: Split oversized groups (may have grown from absorption)
    split_oversized!(assignments, groups_data, target_size: target_size, max_size: max_size)

    # Step 3: Drop empty groups
    before = groups_data.size
    groups_data.reject! { |gd| gd["user_ids"].empty? }
    dropped = before - groups_data.size
    balance_log "Dropped #{dropped} empty groups" if dropped > 0
  end

  # ── Absorb stragglers ──
  #
  # Dissolve groups with ≤ absorb_threshold members.
  # Move each member to the nearest non-empty group (by cosine distance) that has room.
  # Empty groups (0 members) are excluded as targets — nobody was naturally assigned to
  # their theme, so they shouldn't catch strays from other groups.
  # If no eligible group has room, leave the straggler group intact and log a warning.

  def absorb_stragglers!(assignments, groups_data, absorb_threshold:, max_size:)
    absorbed_total = 0

    groups_data.each_with_index do |gd, gidx|
      user_ids = gd["user_ids"]
      next if user_ids.empty?
      next if user_ids.size > absorb_threshold

      # Try to move each member to nearest group with room
      members_to_move = user_ids.dup
      all_moved = true

      members_to_move.each do |uid|
        assignment = assignments.find { |a| a[:user_id] == uid }
        next unless assignment

        # Find nearest group with room (by cosine distance)
        target_idx = groups_data.each_index
          .reject { |i| i == gidx }
          .select { |i| groups_data[i]["user_ids"].size > 0 && groups_data[i]["user_ids"].size < max_size }
          .min_by { |i| assignment[:distances][i] || Float::INFINITY }

        if target_idx
          move_member!(assignments, groups_data, uid, gidx, target_idx)
          absorbed_total += 1
        else
          balance_log "WARNING: No room to absorb user #{uid} from '#{gd['name']}' — all groups at max_size"
          all_moved = false
        end
      end

      balance_log "Absorbed #{members_to_move.size} stragglers from '#{gd['name']}'" if all_moved && members_to_move.size > 0
    end

    balance_log "Absorb: #{absorbed_total} members redistributed" if absorbed_total > 0
  end

  # ── Split oversized groups ──
  #
  # Groups with > max_size members get split into ceil(size / target_size) sub-groups.
  # Members sorted by distance to theme centroid (best fit first), then round-robin
  # distributed to keep sub-groups balanced.
  #
  # First sub-group keeps the original name; others get "(1 of N)", "(2 of N)" etc.
  # All sub-groups inherit connection_theme and description_for_matching.
  #
  # New sub-groups are collected and appended AFTER iteration to avoid mutate-while-iterate.

  def split_oversized!(assignments, groups_data, target_size:, max_size:)
    new_sub_groups = []
    original_count = groups_data.size

    (0...original_count).each do |gidx|
      gd = groups_data[gidx]
      user_ids = gd["user_ids"]
      next if user_ids.size <= max_size

      num_splits = (user_ids.size.to_f / target_size).ceil
      num_splits = [num_splits, 2].max # at least 2 sub-groups

      # Sort members by distance to this group's theme (best fit first)
      group_members = assignments.select { |a| a[:group_idx] == gidx }
        .sort_by { |a| a[:distances][gidx] || 0 }

      # Round-robin distribute into sub-groups
      buckets = Array.new(num_splits) { [] }
      group_members.each_with_index do |member, i|
        buckets[i % num_splits] << member[:user_id]
      end

      # First bucket stays in the original group (keeps name)
      gd["user_ids"] = buckets[0]
      buckets[0].each do |uid|
        a = assignments.find { |a| a[:user_id] == uid }
        a[:group_idx] = gidx if a
      end

      # Remaining buckets become new sub-groups
      buckets[1..].each_with_index do |bucket, i|
        new_idx = groups_data.size + new_sub_groups.size
        sub_group = {
          "name" => "#{gd['name']} (#{i + 1} of #{num_splits})",
          "connection_theme" => gd["connection_theme"],
          "description_for_matching" => gd["description_for_matching"],
          "user_ids" => bucket
        }
        new_sub_groups << sub_group

        # Update assignments for members in this sub-group
        bucket.each do |uid|
          a = assignments.find { |a| a[:user_id] == uid }
          a[:group_idx] = new_idx if a
        end
      end

      balance_log "Split '#{gd['name']}' (#{user_ids.size} members) into #{num_splits} sub-groups"
    end

    groups_data.concat(new_sub_groups) if new_sub_groups.any?
  end

  # ── Atomic move helper ──
  #
  # Moves a member between groups, updating both groups_data["user_ids"]
  # and assignments[:group_idx] atomically.

  def move_member!(assignments, groups_data, user_id, from_idx, to_idx)
    return unless groups_data[from_idx]["user_ids"].include?(user_id)

    groups_data[from_idx]["user_ids"].delete(user_id)
    groups_data[to_idx]["user_ids"] << user_id

    assignment = assignments.find { |a| a[:user_id] == user_id }
    assignment[:group_idx] = to_idx if assignment
  end

  # ── Cosine distance ──
  #
  # Returns 0 for identical vectors, 2 for opposite. Vectors must be same length.

  def cosine_distance(a, b)
    dot = 0.0
    norm_a = 0.0
    norm_b = 0.0
    a.each_with_index do |val, i|
      dot += val * b[i]
      norm_a += val * val
      norm_b += b[i] * b[i]
    end
    denom = Math.sqrt(norm_a) * Math.sqrt(norm_b)
    return 1.0 if denom.zero?
    1.0 - (dot / denom)
  end
end
