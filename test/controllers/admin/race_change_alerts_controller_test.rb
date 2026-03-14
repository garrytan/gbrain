require "test_helper"

class Admin::RaceChangeAlertsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as @admin
    @election = elections(:november_2026)
    @race = races(:sf_mayor_2026)
  end

  # ── Approve withdrawal ──

  test "approve withdrawal marks candidacy as withdrew" do
    candidacy = candidacies(:lurie_mayor_2026)
    alert = RaceChangeAlert.create!(
      election: @election, race: @race,
      change_type: "withdrawal",
      person_name: candidacy.person.name,
      candidacy: candidacy,
      person: candidacy.person,
      status: "pending",
      confidence: "high",
      detected_at: Time.current
    )

    post approve_admin_election_race_change_alert_path(@election, alert)

    assert candidacy.reload.withdrew
    assert_equal "approved", alert.reload.status
    assert_not_nil alert.resolved_at
    assert_redirected_to admin_election_path(@election)
    assert_match candidacy.person.name, flash[:notice]
  ensure
    # Restore candidacy state
    candidacy&.update_columns(withdrew: false, withdrew_date: nil)
    alert&.destroy
  end

  # ── Approve new entry ──

  test "approve new_entry creates candidacy via import service" do
    alert = RaceChangeAlert.create!(
      election: @election, race: @race,
      change_type: "new_entry",
      person_name: "Brand New Candidate",
      status: "pending",
      confidence: "high",
      source_urls: ["https://news.example.com/new-candidate"],
      detected_at: Time.current
    )

    ElectionImportService.expects(:import_candidacy).once.with(
      election: @election,
      race: @race,
      name: "Brand New Candidate",
      data_sources: has_key("exa_news")
    )

    post approve_admin_election_race_change_alert_path(@election, alert)

    assert_equal "approved", alert.reload.status
    assert_not_nil alert.resolved_at
    assert_redirected_to admin_election_path(@election)
  ensure
    alert&.destroy
  end

  test "approve redirects with descriptive flash" do
    alert = RaceChangeAlert.create!(
      election: @election, race: @race,
      change_type: "withdrawal",
      person_name: "Test Person",
      status: "pending",
      detected_at: Time.current
    )

    post approve_admin_election_race_change_alert_path(@election, alert)

    assert_match "Test Person", flash[:notice]
    assert_match "withdrawal", flash[:notice].downcase
  ensure
    alert&.destroy
  end

  # ── Dismiss ──

  test "dismiss sets status to dismissed with resolved_at" do
    alert = RaceChangeAlert.create!(
      election: @election, race: @race,
      change_type: "new_entry",
      person_name: "Dismissed Person",
      status: "pending",
      detected_at: Time.current
    )

    post dismiss_admin_election_race_change_alert_path(@election, alert)

    alert.reload
    assert_equal "dismissed", alert.status
    assert_not_nil alert.resolved_at
    assert_redirected_to admin_election_path(@election)
  ensure
    alert&.destroy
  end

  test "dismiss redirects with flash" do
    alert = RaceChangeAlert.create!(
      election: @election, race: @race,
      change_type: "withdrawal",
      person_name: "Flash Person",
      status: "pending",
      detected_at: Time.current
    )

    post dismiss_admin_election_race_change_alert_path(@election, alert)

    assert_match "Flash Person", flash[:notice]
  ensure
    alert&.destroy
  end
end
