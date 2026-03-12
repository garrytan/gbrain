# Redis-only hit counter for device blocks — no PostgreSQL table.
#
# ═══ Storage layout (Redis) ═══
#
#   device_block_hits:{YYYY-MM-DD}:{HH}        HASH  { block_id → count }
#   device_block_hits_did:{YYYY-MM-DD}:{HH}    HASH  { "block_id:device_id" → count }
#   device_block_hits_meta:{YYYY-MM-DD}:{HH}   HASH  { block_id → JSON sample }
#
#   All keys: 48h TTL, auto-expire.
#
# ═══ Flow ═══
#
#   Rack::Attack blocklist match
#       │
#       ▼
#   HitCounter.increment(block_id, device_id:, user_agent:, path:)
#       │
#       ▼
#   Redis HINCRBY (per-block count + per-device count + sample metadata)
#       │
#       ▼  (read by admin index)
#   HitCounter.counts_for(block_ids, hours:)   → { block_id => count }
#   HitCounter.top_devices(block_id, hours:)   → [{ device_id:, count: }]
#
class DeviceBlock
  module HitCounter
    TTL = 48.hours.to_i

    module_function

    # Record a hit against a device block rule. Non-critical — failures are logged, not raised.
    def increment(block_id, device_id:, user_agent: nil, path: nil)
      now = Time.current
      hour_key = now.strftime("%Y-%m-%d:%H")

      REDIS_POOL.with do |r|
        # Per-block count
        count_key = "device_block_hits:#{hour_key}"
        r.hincrby(count_key, block_id.to_s, 1)
        r.expire(count_key, TTL)

        # Per-device count (for top_devices reporting)
        did_key = "device_block_hits_did:#{hour_key}"
        r.hincrby(did_key, "#{block_id}:#{device_id}", 1)
        r.expire(did_key, TTL)

        # Sample metadata (first UA + path seen per hour, don't overwrite)
        meta_key = "device_block_hits_meta:#{hour_key}"
        unless r.hexists(meta_key, block_id.to_s)
          r.hset(meta_key, block_id.to_s, { user_agent: user_agent.to_s[0, 200], path: path.to_s[0, 200] }.to_json)
          r.expire(meta_key, TTL)
        end
      end
    rescue => e
      Rails.logger.error("[DeviceBlock::HitCounter] increment failed: #{e.class}: #{e.message}")
    end

    # Sum hit counts for given block IDs over the last N hours.
    # Returns { block_id => count }.
    def counts_for(block_ids, hours: 24)
      return {} if block_ids.blank?

      result = block_ids.index_with { 0 }

      REDIS_POOL.with do |r|
        hour_keys(hours).each do |hour_key|
          counts = r.hmget("device_block_hits:#{hour_key}", *block_ids.map(&:to_s))
          block_ids.each_with_index do |id, i|
            result[id] += counts[i].to_i
          end
        end
      end

      result
    rescue => e
      Rails.logger.error("[DeviceBlock::HitCounter] counts_for failed: #{e.class}: #{e.message}")
      block_ids.index_with { 0 }
    end

    # Top devices hitting a specific block rule over the last N hours.
    # Returns [{ device_id: "uuid", count: 42 }, ...] sorted by count desc.
    def top_devices(block_id, hours: 24)
      device_counts = Hash.new(0)

      REDIS_POOL.with do |r|
        hour_keys(hours).each do |hour_key|
          all_pairs = r.hgetall("device_block_hits_did:#{hour_key}")
          prefix = "#{block_id}:"
          all_pairs.each do |key, count|
            next unless key.start_with?(prefix)
            did = key.delete_prefix(prefix)
            device_counts[did] += count.to_i
          end
        end
      end

      device_counts.map { |did, count| { device_id: did, count: count } }
                   .sort_by { |h| -h[:count] }
    rescue => e
      Rails.logger.error("[DeviceBlock::HitCounter] top_devices failed: #{e.class}: #{e.message}")
      []
    end

    # Sample metadata (user_agent, path) for a block over the last N hours.
    def sample_metadata(block_id, hours: 24)
      REDIS_POOL.with do |r|
        hour_keys(hours).each do |hour_key|
          raw = r.hget("device_block_hits_meta:#{hour_key}", block_id.to_s)
          return JSON.parse(raw, symbolize_names: true) if raw.present?
        end
      end
      nil
    rescue => e
      Rails.logger.error("[DeviceBlock::HitCounter] sample_metadata failed: #{e.class}: #{e.message}")
      nil
    end

    def hour_keys(hours)
      now = Time.current
      hours.times.map { |i| (now - i.hours).strftime("%Y-%m-%d:%H") }
    end
    private_class_method :hour_keys
  end
end
