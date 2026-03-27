require "test_helper"

# Lightweight eval for BlockListClassifierService.
# Validates that the classifier produces valid structured output (tags in taxonomy, reasoning non-empty)
# from real Haiku calls against fixture accounts with varied profiles.
#
# Run: EVAL_VERBOSE=1 bin/test-lane --eval test/evals/block_list_classifier_eval_test.rb
class BlockListClassifierEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  parallelize(workers: 1, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  FIXTURE_ACCOUNTS = [
    { username: "maga_patriot_2024", display_name: "MAGA Mike", bio: "Trump 2024! Stop the steal! America First!", followers: 5200 },
    { username: "sf_troll_acct", display_name: "SF Sucks", bio: "Everything wrong with San Francisco. Garry is a fraud.", followers: 300 },
    { username: "crypto_airdrop_bot", display_name: "FREE CRYPTO", bio: "DM for free airdrops! 100x guaranteed! Click link in bio!", followers: 50000 },
    { username: "local_reporter_sf", display_name: "Jane Reporter", bio: "Investigative journalist covering SF politics. Previously SFChronicle. Views are my own.", followers: 25000 },
    { username: "angry_resident_99", display_name: "Fed Up In SF", bio: "Garry Tan is destroying SF. Block him. Recall him. He's a menace.", followers: 800 },
    { username: "policy_wonk_dc", display_name: "DC Policy Institute", bio: "Progressive policy analysis. Housing, healthcare, labor. Opposing tech-bro politics since 2020.", followers: 15000 },
    { username: "random_egg_account", display_name: "", bio: "", followers: 2 },
    { username: "union_organizer_ca", display_name: "Workers United CA", bio: "Fighting for workers' rights in California. Anti-corporate, pro-union.", followers: 8000 },
    { username: "media_watchdog_x", display_name: "Media Watch SF", bio: "Calling out bias in SF media coverage. Tech billionaires don't speak for us.", followers: 3500 },
    { username: "spam_follow_bot", display_name: "Follow 4 Follow", bio: "Follow me I follow back! DM for promos!", followers: 100000 },
    { username: "harass_burner_1", display_name: "Truth Teller", bio: "Telling the truth about @garrytan and his grifter friends. They will pay.", followers: 150 },
    { username: "progressive_council", display_name: "SF Progressive Dems", bio: "Official SF Progressive Democrats. Fighting for affordable housing and tenant protections.", followers: 12000 },
    { username: "right_wing_media", display_name: "Daily Conservative Post", bio: "Conservative news and commentary. Exposing liberal hypocrisy in California.", followers: 45000 },
    { username: "yimby_hater_2025", display_name: "Anti-YIMBY Coalition", bio: "YIMBYs are destroying neighborhood character. Stop luxury development.", followers: 4200 },
    { username: "genuine_person_acct", display_name: "Sam Chen", bio: "Software engineer. Cat dad. Opinions on urbanist politics. Sometimes disagreeable.", followers: 950 },
    { username: "hostile_journo", display_name: "Mike Investigates", bio: "Covering the dark side of SF tech money in politics. DMs open for tips.", followers: 18000 },
    { username: "bot_network_node", display_name: "USA News Daily", bio: "Breaking news 24/7. Follow for updates.", followers: 75000 },
    { username: "personal_grudge", display_name: "Ex Employee", bio: "Former YC. Garry ruined my career. Ask me anything about what really happens there.", followers: 600 },
    { username: "political_commentator", display_name: "Bay Area Watch", bio: "Tracking money in Bay Area politics. Who funds what. Following the receipts.", followers: 9500 },
    { username: "shitposter_supreme", display_name: "Clown", bio: "Professional ratio artist. Your fave is problematic.", followers: 2100 },
  ].freeze

  unless ENV["PROMPT_EVAL"] == "1"
    test "block_list_classifier eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run block list classifier evaluation tests (costs money - real Haiku calls)"
    end
  else
    setup do
      # Unstub AnthropicAdapter for real LLM calls
      AnthropicAdapter.any_instance.unstub(:chat)
    end

    test "classifier produces valid structured output for all fixture accounts" do
      # Create fixture accounts in DB
      accounts = FIXTURE_ACCOUNTS.map.with_index do |fixture, i|
        BlockedAccount.create!(
          x_user_id: "eval_#{i}_#{SecureRandom.hex(4)}",
          username: fixture[:username],
          display_name: fixture[:display_name],
          bio: fixture[:bio],
          public_metrics: { "followers_count" => fixture[:followers] },
          hydration_status: "hydrated",
          blocked_by_garrytan: true,
          hydrated_at: Time.current
        )
      end

      service = BlockListClassifierService.new(verbose: ENV["EVAL_VERBOSE"] == "1")
      result = service.classify_pending

      if ENV["EVAL_VERBOSE"] == "1"
        puts "\n[BLOCK LIST CLASSIFIER EVAL] Results:"
        puts "  Classified: #{result[:classified]}/#{result[:total]}"
        puts "  Skipped: #{result[:skipped]}"
        puts "  Errors: #{result[:errors]}"
      end

      # Verify all accounts got classified
      classified_accounts = accounts.map(&:reload).select { |a| a.classified_at.present? }

      if ENV["EVAL_VERBOSE"] == "1"
        puts "\n  Classifications:"
        classified_accounts.each do |a|
          puts "    @#{a.username}: #{a.tags.join(', ')} — #{a.classification_reasoning}"
        end
      end

      # At least 80% should be classified (allows for some LLM parse misses)
      classification_rate = classified_accounts.size.to_f / accounts.size
      assert classification_rate >= 0.8, "Expected >= 80% classification rate, got #{(classification_rate * 100).round(1)}% (#{classified_accounts.size}/#{accounts.size})"

      # All classified accounts should have valid tags
      classified_accounts.each do |account|
        assert account.tags.present?, "Account @#{account.username} has empty tags"
        account.tags.each do |tag|
          assert_includes BlockedAccount::TAGS, tag, "Account @#{account.username} has invalid tag: #{tag}"
        end
        assert account.classification_reasoning.present?, "Account @#{account.username} has empty reasoning"
        assert_equal "llm", account.tag_source, "Account @#{account.username} should have tag_source=llm"
      end

      # Verify no errors
      assert_equal 0, result[:errors], "Expected no errors, got #{result[:errors]}"
    ensure
      # Clean up eval accounts
      BlockedAccount.where("x_user_id LIKE 'eval_%'").delete_all
    end
  end
end
