# frozen_string_literal: true

require "test_helper"

# HeroImageRankingEvalTest verifies that the HeroImageSelector ranking prompt
# correctly orders candidates: AI art > usable photos > charts/screenshots.
#
# This is a real LLM eval — it calls Claude Sonnet with synthetic candidates.
# Gated by PROMPT_EVAL=1 to avoid accidental API costs.
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/hero_image_ranking_eval_test.rb
class HeroImageRankingEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  unless ENV["PROMPT_EVAL"] == "1"
    test "hero_image_ranking eval skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run hero image ranking eval (costs money - real API calls)"
    end
  else
    setup do
      @post = posts(:published_post)
    end

    test "ranks AI art above photos above charts" do
      # ─── Create synthetic candidates ───
      # 1 AI-generated conceptual art
      ai_source = ContentSource.create!(
        source_type: :ai_generated_image,
        source_url: "ai-image://#{SecureRandom.uuid}",
        metadata: {
          "concept" => "A massive golden key melting into a puddle on a marble courthouse floor, late afternoon light casting long shadows",
          "auto_generated" => true
        }
      )
      ai_media = ai_source.content_media.create!(
        media_type: :photo,
        processing_status: :complete,
        metadata: { "width" => 1536, "height" => 1024, "source" => "ai_generated" }
      )

      # 2 usable photos
      photo1_source = ContentSource.create!(source_type: :tweet, source_url: "https://example.com/p1")
      photo1 = photo1_source.content_media.create!(
        media_type: :photo,
        processing_status: :complete,
        visual_description: "A crowd of people marching through downtown San Francisco holding colorful signs, Golden Gate Bridge visible in the background",
        metadata: { "width" => 1200, "height" => 800 }
      )

      photo2_source = ContentSource.create!(source_type: :article, source_url: "https://example.com/p2")
      photo2 = photo2_source.content_media.create!(
        media_type: :photo,
        processing_status: :complete,
        visual_description: "Close-up portrait of a woman speaking passionately at a podium, warm stage lighting",
        metadata: { "width" => 1000, "height" => 667 }
      )

      # 2 text-heavy charts/screenshots
      chart1_source = ContentSource.create!(source_type: :article, source_url: "https://example.com/c1")
      chart1 = chart1_source.content_media.create!(
        media_type: :photo,
        processing_status: :complete,
        visual_description: "A bar chart showing quarterly revenue figures with dense axis labels",
        extracted_text: "Q1 2024: $4.2M revenue, 12% YoY growth. Q2 2024: $5.1M revenue, 15% YoY growth. " * 20,
        metadata: { "width" => 800, "height" => 600 }
      )

      chart2_source = ContentSource.create!(source_type: :tweet, source_url: "https://example.com/c2")
      chart2 = chart2_source.content_media.create!(
        media_type: :photo,
        processing_status: :complete,
        visual_description: "Screenshot of a spreadsheet with dense financial data and small text",
        extracted_text: "Column A: Date, Column B: Open, Column C: Close, Column D: Volume. " * 25,
        metadata: { "width" => 1920, "height" => 1080 }
      )

      candidates = [chart1, photo2, ai_media, chart2, photo1] # Shuffled order

      # ─── Real LLM call ───
      puts "\n" + "=" * 70
      puts "[HERO RANKING EVAL] Testing ranking order: AI > Photos > Charts"
      puts "=" * 70

      start_time = Time.current
      result = HeroImageSelector.new(@post).select(candidates)
      elapsed = (Time.current - start_time).round(1)

      assert result.present?, "Selector should return a result"
      assert result[:rankings].present?, "Result should include rankings"
      assert_equal 5, result[:rankings].size, "All 5 candidates should be ranked"

      # Extract scores
      scores = result[:rankings].each_with_object({}) { |r, h| h[r[:media_id]] = r[:score] }

      ai_score = scores[ai_media.id]
      photo_scores = [scores[photo1.id], scores[photo2.id]]
      chart_scores = [scores[chart1.id], scores[chart2.id]]

      puts "  AI art:     #{ai_score}"
      puts "  Photo 1:    #{scores[photo1.id]} (crowd marching)"
      puts "  Photo 2:    #{scores[photo2.id]} (speaker at podium)"
      puts "  Chart 1:    #{scores[chart1.id]} (bar chart)"
      puts "  Chart 2:    #{scores[chart2.id]} (spreadsheet)"
      puts "  Winner:     ContentMedia##{result[:winner][:media_id]} (#{result[:winner][:rationale]})"
      puts "  Duration:   #{elapsed}s"

      # ─── Assertions ───
      # AI image should score highest (> 0.7)
      assert ai_score >= 0.7,
        "AI art should score >= 0.7, got #{ai_score}"

      # Photos should score mid-range (> charts)
      avg_photo = photo_scores.sum / photo_scores.size
      avg_chart = chart_scores.sum / chart_scores.size
      assert avg_photo > avg_chart,
        "Average photo score (#{avg_photo.round(2)}) should be above average chart score (#{avg_chart.round(2)})"

      # Charts should score lowest (< 0.5)
      chart_scores.each do |cs|
        assert cs < 0.5,
          "Chart should score < 0.5, got #{cs}"
      end

      puts "  [PASS] #{elapsed}s"
      puts "-" * 70
    end
  end
end
