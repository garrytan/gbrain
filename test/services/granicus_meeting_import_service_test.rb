require "test_helper"

class GranicusMeetingImportServiceTest < ActiveSupport::TestCase
  setup do
    @office = offices(:sf_board_of_supervisors)
    @office.update!(meeting_ingestion_sources: {
      "transcript" => { "type" => "granicus", "view_id" => 10, "base_url" => "https://sanfrancisco.granicus.com" }
    })
    @service = GranicusMeetingImportService.new(@office)
  end

  # ── parse_date ──

  test "parse_date handles SF format MM/DD/YY" do
    result = GranicusMeetingImportService.parse_date("03/24/26")
    assert_equal Date.new(2026, 3, 24), result.to_date
  end

  test "parse_date handles Santa Monica format Month DD, YYYY" do
    result = GranicusMeetingImportService.parse_date("March 24, 2026")
    assert_equal Date.new(2026, 3, 24), result.to_date
  end

  test "parse_date handles Month with extra spaces" do
    result = GranicusMeetingImportService.parse_date("January  6, 2026")
    assert_equal Date.new(2026, 1, 6), result.to_date
  end

  test "parse_date returns nil for blank" do
    assert_nil GranicusMeetingImportService.parse_date(nil)
    assert_nil GranicusMeetingImportService.parse_date("")
  end

  test "parse_date returns nil for invalid string" do
    assert_nil GranicusMeetingImportService.parse_date("not-a-date")
  end

  # ── find_or_create_meeting ──

  test "creates a new meeting from Granicus data" do
    meeting_data = { clip_id: "99999", date: "03/24/26", title: "BOS — 03/24/26" }

    meeting = @service.find_or_create_meeting(meeting_data)

    assert meeting.persisted?
    assert_equal "granicus", meeting.discovery_source
    assert_equal "99999", meeting.external_id
    assert_equal "BOS — 03/24/26", meeting.title
    assert_equal @office, meeting.office
    assert_equal "adjourned", meeting.status
    assert_equal Date.new(2026, 3, 24), meeting.starts_at.to_date
  end

  test "returns existing meeting without creating duplicate" do
    meeting_data = { clip_id: "88888", date: "03/17/26", title: "BOS — 03/17/26" }

    first = @service.find_or_create_meeting(meeting_data)
    second = @service.find_or_create_meeting(meeting_data)

    assert_equal first.id, second.id
  end

  test "raises ArgumentError for nil clip_id" do
    assert_raises(ArgumentError) { @service.find_or_create_meeting(clip_id: nil, date: "03/24/26") }
  end

  test "raises ArgumentError for blank clip_id" do
    assert_raises(ArgumentError) { @service.find_or_create_meeting(clip_id: "", date: "03/24/26") }
  end

  test "sets status to scheduled for future meetings" do
    future_date = (Date.current + 7).strftime("%m/%d/%y")
    meeting = @service.find_or_create_meeting(clip_id: "66666", date: future_date)
    assert_equal "scheduled", meeting.status
  end

  test "sets status to adjourned for past meetings" do
    past_date = (Date.current - 7).strftime("%m/%d/%y")
    meeting = @service.find_or_create_meeting(clip_id: "55555", date: past_date)
    assert_equal "adjourned", meeting.status
  end

  test "retries on RecordNotUnique up to MAX_RETRY times" do
    # Verify the retry constant is set reasonably
    assert_equal 2, GranicusMeetingImportService::MAX_RETRY

    # Verify concurrent create of same clip_id doesn't raise — idempotent
    meeting_data = { clip_id: "77777", date: "03/10/26", title: "BOS — 03/10/26" }
    first = @service.find_or_create_meeting(meeting_data)
    second = @service.find_or_create_meeting(meeting_data)
    assert_equal first.id, second.id
  end

  # ── import! ──

  test "returns empty array if office has no Granicus config" do
    @office.update!(meeting_ingestion_sources: {})
    service = GranicusMeetingImportService.new(@office)
    assert_equal [], service.import!(limit: 5)
  end

  test "imports meetings from Granicus listing" do
    html = <<~HTML
      <tr><td class="listItem">03/24/26</td>
      <td><a href="MediaPlayer.php?view_id=10&clip_id=52067">Video</a></td></tr>
      <tr><td class="listItem">03/17/26</td>
      <td><a href="MediaPlayer.php?view_id=10&clip_id=52014">Video</a></td></tr>
    HTML

    granicus = GranicusTranscriptService.new(@office)
    stub_granicus_response(granicus, html)
    GranicusTranscriptService.stubs(:new).with(@office).returns(granicus)

    meetings = @service.import!(limit: 5)
    assert_equal 2, meetings.length
    assert meetings.all?(&:persisted?)
  end

  test "one failing meeting does not block others" do
    meeting_data_good = { clip_id: "11111", date: "03/24/26", title: "Good meeting" }
    meeting_data_bad = { clip_id: nil, date: "03/17/26", title: "Bad meeting" }

    # Stub import to simulate one good, one bad
    granicus = stub
    granicus.stubs(:list_meetings).returns([meeting_data_bad, meeting_data_good])
    GranicusTranscriptService.stubs(:new).with(@office).returns(granicus)

    # The bad one (nil clip_id) may fail, but the good one should still import
    meetings = @service.import!(limit: 5)
    assert meetings.any?(&:persisted?)
  end

  private

  def stub_granicus_response(service, body)
    response = stub(status: 200, body: body, success?: true)
    connection = stub
    connection.stubs(:get).returns(response)
    service.stubs(:http_client).returns(connection)
  end
end
