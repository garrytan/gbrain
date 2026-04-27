class SeedNewsroomDefaultAuthorsAndEditorialFocus < ActiveRecord::Migration[8.0]
  # Schema E seed: populate default_author_id and editorial_focus for both
  # newsrooms.
  #
  # GL: default_author = Garry; editorial_focus ported from the existing
  # PostWorthinessEvaluator prompt (`app/services/post_worthiness_evaluator.rb`).
  # The eval is unchanged in this commit (Code F handles the eval refactor) —
  # this seed is the data side of that refactor.
  #
  # RA: default_author = null (will be set when RA's editor is decided).
  # When null, voice resolution falls back to User.garry_tan via
  # VoicePromptConcern. editorial_focus is a minimal placeholder.

  def up
    gl = Newsroom.find_by(slug: "garrys-list")
    if gl
      garry = User.find_by(email_address: User::GARRY_TAN_EMAIL)
      gl.update!(
        default_author_id: garry&.id,
        editorial_focus: {
          "audience_description" => "Bay Area civic engagement readers; political, policy, and techno-optimism community",
          "include_topics" => [
            "Politics (local, state, national, international)",
            "Policy (taxes, housing, crime, regulation, trade)",
            "Capitalism, economics, markets",
            "History, political history, American history",
            "Political philosophy, justice, liberty",
            "Biographies/commentary on political and historical figures",
            "Media criticism",
            "Civic engagement, calls to action",
            "Techno-optimism, technological progress, innovation",
            "Abundance mindset, exponential improvement, civilizational progress",
            "AI progress, energy abundance, space exploration, nuclear power"
          ],
          "exclude_topics" => [
            "Personal/lifestyle content (food, travel, family photos)",
            "Mundane startup/VC content (fundraising, job posts, product launches with no broader angle)",
            "Simple retweets without meaningful commentary",
            "Minor replies or acknowledgments",
            "Pure jokes or memes without substance"
          ],
          "tone_notes" => "frustrated-but-constructive operator energy; civic engagement framing",
          "worthiness_threshold" => "BE PERMISSIVE. When in doubt, include it. Human editors filter later."
        }
      )
    end

    ra = Newsroom.find_by(slug: "root-access")
    if ra
      ra.update!(
        # default_author intentionally left null — RA editorial author TBD.
        editorial_focus: {
          "audience_description" => "Founders, early-stage operators, and YC alumni",
          "include_topics" => [
            "Startup operations and craft",
            "Venture capital and fundraising mechanics with broader angle",
            "Tech industry analysis and platform shifts",
            "Founder advice and lessons learned",
            "Engineering culture, hiring, and team-building",
            "AI, infra, and developer tooling"
          ],
          "exclude_topics" => [
            "Local civic or political content (that is GL territory)",
            "Personal/lifestyle content"
          ],
          "tone_notes" => "founder-direct; specific examples; respect the reader's time",
          "worthiness_threshold" => "would a YC founder forward this to their cofounder"
        }
      )
    end
  end

  def down
    Newsroom.find_by(slug: "garrys-list")&.update!(default_author_id: nil, editorial_focus: {})
    Newsroom.find_by(slug: "root-access")&.update!(default_author_id: nil, editorial_focus: {})
  end
end
